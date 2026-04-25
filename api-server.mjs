/**
 * ChatGPT DOM Proxy — OpenAI-compatible API Server
 *
 * Provides:
 *   POST /v1/chat/completions  (streaming + non-streaming)
 *   GET  /v1/models
 *   GET  /health
 *
 * Bridges to the Chrome extension via WebSocket at /bridge
 */

import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { WebSocketServer } from 'ws'

const PORT = parseInt(process.env.PORT || '18080', 10)
const HOST = process.env.HOST || '127.0.0.1'
const REQUEST_TIMEOUT_MS = 300_000
const HEARTBEAT_MS = 15_000

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let bridgeWs = null
const pendingRequests = new Map()
const stats = { totalRequests: 0, totalErrors: 0, startedAt: Date.now() }

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString()))
    req.on('error', reject)
  })
}

function jsonResponse(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  })
  res.end(JSON.stringify(data))
}

function corsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
}

// ---------------------------------------------------------------------------
// OpenAI-format helpers
// ---------------------------------------------------------------------------

function makeCompletionId() {
  return 'chatcmpl-' + randomUUID().replace(/-/g, '').slice(0, 24)
}

function makeStreamChunk(id, model, delta, finishReason) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

// ---------------------------------------------------------------------------
// Chat completions handler
// ---------------------------------------------------------------------------

async function handleChatCompletions(req, res) {
  let body
  try {
    body = JSON.parse(await readBody(req))
  } catch {
    return jsonResponse(res, 400, { error: { message: 'Invalid JSON' } })
  }

  const { model = 'gpt-4o', messages = [], stream = false } = body

  if (!Array.isArray(messages) || messages.length === 0) {
    return jsonResponse(res, 400, { error: { message: 'messages must be a non-empty array' } })
  }

  if (!bridgeWs || bridgeWs.readyState !== 1) {
    return jsonResponse(res, 503, {
      error: {
        message: 'Extension bridge not connected. Open the Bridge page in the extension.',
      },
    })
  }

  stats.totalRequests++
  const completionId = makeCompletionId()
  const requestId = randomUUID()

  log(`Request ${completionId}: model=${model} msgs=${messages.length} stream=${stream}`)

  if (stream) {
    return handleStreamRequest(res, requestId, completionId, model, messages)
  } else {
    return handleBlockingRequest(res, requestId, completionId, model, messages)
  }
}

function handleStreamRequest(res, requestId, completionId, model, messages) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no',
  })
  res.flushHeaders?.()

  // Initial empty chunk
  res.write(`data: ${JSON.stringify(makeStreamChunk(completionId, model, { role: 'assistant', content: '' }, null))}\n\n`)

  let previousAnswer = ''
  let settled = false

  function cleanup() {
    settled = true
    clearTimeout(timeout)
    clearInterval(heartbeat)
    pendingRequests.delete(requestId)
  }

  function safeWrite(data) {
    if (res.destroyed || res.writableEnded) return
    try { res.write(data) } catch { /* ignore */ }
  }

  function safeEnd() {
    if (res.destroyed || res.writableEnded) return
    try { res.end() } catch { /* ignore */ }
  }

  const heartbeat = setInterval(() => {
    if (!settled) safeWrite(': keep-alive\n\n')
  }, HEARTBEAT_MS)

  res.on('close', () => {
    if (!settled) {
      cleanup()
      log(`Request ${completionId}: client disconnected`)
    }
  })

  const timeout = setTimeout(() => {
    if (!settled) {
      cleanup()
      stats.totalErrors++
      safeWrite(`data: ${JSON.stringify({ error: { message: 'Request timed out' } })}\n\n`)
      safeWrite('data: [DONE]\n\n')
      safeEnd()
    }
  }, REQUEST_TIMEOUT_MS)

  pendingRequests.set(requestId, {
    onChunk(answer) {
      if (settled) return
      const delta = answer.slice(previousAnswer.length)
      previousAnswer = answer
      if (delta) {
        safeWrite(`data: ${JSON.stringify(makeStreamChunk(completionId, model, { content: delta }, null))}\n\n`)
      }
    },
    resolve() {
      if (settled) return
      cleanup()
      safeWrite(`data: ${JSON.stringify(makeStreamChunk(completionId, model, {}, 'stop'))}\n\n`)
      safeWrite('data: [DONE]\n\n')
      safeEnd()
      log(`Request ${completionId}: completed (streamed)`)
    },
    reject(err) {
      if (settled) return
      cleanup()
      stats.totalErrors++
      safeWrite(`data: ${JSON.stringify({ error: { message: err } })}\n\n`)
      safeWrite('data: [DONE]\n\n')
      safeEnd()
      log(`Request ${completionId}: error — ${err}`)
    },
  })

  sendToBridge({ type: 'request', id: requestId, model, messages, stream: true })
}

function handleBlockingRequest(res, requestId, completionId, model, messages) {
  return new Promise((resolvePromise) => {
    let answer = ''
    let settled = false

    function cleanup() {
      settled = true
      clearTimeout(timeout)
      pendingRequests.delete(requestId)
    }

    res.on('close', () => {
      if (!settled) {
        cleanup()
        log(`Request ${completionId}: client disconnected`)
        resolvePromise()
      }
    })

    const timeout = setTimeout(() => {
      if (!settled) {
        cleanup()
        stats.totalErrors++
        jsonResponse(res, 504, { error: { message: 'Request timed out' } })
        resolvePromise()
      }
    }, REQUEST_TIMEOUT_MS)

    pendingRequests.set(requestId, {
      onChunk(a) { answer = a },
      resolve() {
        if (settled) return
        cleanup()
        jsonResponse(res, 200, {
          id: completionId,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        })
        log(`Request ${completionId}: completed`)
        resolvePromise()
      },
      reject(err) {
        if (settled) return
        cleanup()
        stats.totalErrors++
        jsonResponse(res, 500, { error: { message: err } })
        log(`Request ${completionId}: error — ${err}`)
        resolvePromise()
      },
    })

    sendToBridge({ type: 'request', id: requestId, model, messages, stream: false })
  })
}

// ---------------------------------------------------------------------------
// Bridge WebSocket
// ---------------------------------------------------------------------------

function sendToBridge(data) {
  if (!bridgeWs || bridgeWs.readyState !== 1) return
  try {
    bridgeWs.send(JSON.stringify(data))
  } catch { /* ignore */ }
}

function handleBridgeMessage(raw) {
  let msg
  try {
    msg = JSON.parse(raw)
  } catch {
    return
  }

  const { type, id, answer, error } = msg
  const pending = pendingRequests.get(id)
  if (!pending) return

  if (type === 'chunk' && answer !== undefined) {
    pending.onChunk(answer)
  } else if (type === 'done') {
    if (answer !== undefined) pending.onChunk(answer)
    pending.resolve()
  } else if (type === 'error') {
    pending.reject(error || 'Unknown error')
  }
}

// ---------------------------------------------------------------------------
// HTTP Server + WebSocket
// ---------------------------------------------------------------------------

const server = createServer(async (req, res) => {
  corsHeaders(res)

  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    return res.end()
  }

  const url = new URL(req.url, `http://${HOST}:${PORT}`)

  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    await handleChatCompletions(req, res)
  } else if (url.pathname === '/v1/models' && req.method === 'GET') {
    jsonResponse(res, 200, {
      object: 'list',
      data: ['gpt-4o', 'gpt-4o-mini', 'o3', 'o4-mini', 'gpt-4.1'].map((id) => ({
        id,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'chatgpt-dom-proxy',
      })),
    })
  } else if (url.pathname === '/health' && req.method === 'GET') {
    const uptime = Math.floor((Date.now() - stats.startedAt) / 1000)
    jsonResponse(res, 200, {
      status: 'healthy',
      bridge: bridgeWs?.readyState === 1 ? 'connected' : 'disconnected',
      uptime: `${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m`,
      stats,
    })
  } else {
    jsonResponse(res, 404, { error: { message: `Not found: ${url.pathname}` } })
  }
})

const wss = new WebSocketServer({ server, path: '/bridge' })

wss.on('connection', (ws) => {
  log('Extension bridge connected')
  bridgeWs = ws

  ws.on('message', (data) => handleBridgeMessage(data.toString()))

  ws.on('close', () => {
    log('Extension bridge disconnected')
    if (bridgeWs === ws) bridgeWs = null
  })

  ws.on('error', (err) => {
    log(`Bridge error: ${err.message}`)
  })
})

server.listen(PORT, HOST, () => {
  log(`ChatGPT DOM Proxy API listening on http://${HOST}:${PORT}`)
  log('')
  log('Endpoints:')
  log(`  POST http://${HOST}:${PORT}/v1/chat/completions`)
  log(`  GET  http://${HOST}:${PORT}/v1/models`)
  log(`  GET  http://${HOST}:${PORT}/health`)
  log('')
  log('Next: Load the extension, open the Bridge page, and click Connect.')
})

function log(msg) {
  const ts = new Date().toISOString()
  console.log(`[${ts}] ${msg}`)
}
