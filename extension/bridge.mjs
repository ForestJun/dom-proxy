/**
 * Bridge page logic — connects to api-server via WebSocket
 * and forwards requests/responses through the background service worker.
 *
 * Key improvements:
 * - Keepalive pings to prevent background SW termination
 * - Auto-reconnect on background disconnect
 * - Request deduplication
 */

const $ = (sel) => document.querySelector(sel)
const connectBtn = $('#connectBtn')
const disconnectBtn = $('#disconnectBtn')
const portInput = $('#portInput')
const statusDot = $('#statusDot')
const statusText = $('#statusText')
const logContainer = $('#logContainer')
const statRequests = $('#statRequests')
const statErrors = $('#statErrors')
const statUptime = $('#statUptime')

let ws = null
let bgPort = null
let startTime = null
let uptimeTimer = null
let keepaliveTimer = null
let requestCount = 0
let errorCount = 0
let autoReconnect = false
const activeRequestIds = new Set()

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
function addLog(text, level = 'info') {
  const time = new Date().toLocaleTimeString()
  const div = document.createElement('div')
  div.className = `log-entry log-${level}`
  div.textContent = `[${time}] ${text}`
  logContainer.appendChild(div)
  logContainer.scrollTop = logContainer.scrollHeight
  while (logContainer.children.length > 200) logContainer.firstChild.remove()
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
function setStatus(status) {
  statusDot.className = `status-dot ${status}`
  const labels = { connected: '已连接', disconnected: '未连接', connecting: '连接中…' }
  statusText.textContent = labels[status] || status
  connectBtn.disabled = status === 'connected' || status === 'connecting'
  disconnectBtn.disabled = status !== 'connected'
  portInput.disabled = status === 'connected' || status === 'connecting'
}

function updateUptime() {
  if (!startTime) { statUptime.textContent = '-'; return }
  const sec = Math.floor((Date.now() - startTime) / 1000)
  statUptime.textContent = `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m ${sec % 60}s`
}

// ---------------------------------------------------------------------------
// Background port management
// ---------------------------------------------------------------------------
function connectBgPort() {
  if (bgPort) {
    try { bgPort.disconnect() } catch { /* ignore */ }
  }

  bgPort = chrome.runtime.connect({ name: 'bridge' })

  bgPort.onMessage.addListener((msg) => {
    if (msg.type === 'keepalive_ack') return // ignore keepalive acks
    // Forward response from background → WebSocket → api-server
    sendWs(msg)
  })

  bgPort.onDisconnect.addListener(() => {
    console.debug('[bridge] Background port disconnected')
    bgPort = null

    // Auto-reconnect background port if WS is still open
    if (ws && ws.readyState === WebSocket.OPEN) {
      addLog('Background 连接断开，自动重连…', 'warn')
      setTimeout(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            connectBgPort()
            addLog('Background 重连成功')
          } catch (err) {
            addLog('Background 重连失败: ' + err.message, 'error')
          }
        }
      }, 500)
    }
  })

  // Keepalive: ping the background every 20 seconds to prevent SW termination
  if (keepaliveTimer) clearInterval(keepaliveTimer)
  keepaliveTimer = setInterval(() => {
    if (bgPort) {
      try {
        bgPort.postMessage({ type: 'keepalive' })
      } catch {
        // Port died, will be handled by onDisconnect
      }
    }
  }, 20_000)
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
function sendWs(data) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return
  try { ws.send(JSON.stringify(data)) } catch { /* ignore */ }
}

function connect() {
  const port = parseInt(portInput.value, 10) || 18080
  const url = `ws://127.0.0.1:${port}/bridge`

  setStatus('connecting')
  autoReconnect = true
  addLog(`连接到 ${url}…`)

  // Connect background port first
  try {
    connectBgPort()
  } catch (err) {
    addLog('无法连接到 Background: ' + err.message, 'error')
    setStatus('disconnected')
    return
  }

  // Connect WebSocket to api-server
  ws = new WebSocket(url)

  ws.onopen = () => {
    setStatus('connected')
    startTime = Date.now()
    if (uptimeTimer) clearInterval(uptimeTimer)
    uptimeTimer = setInterval(updateUptime, 1000)
    addLog('✅ Bridge 已连接')
  }

  ws.onmessage = (event) => {
    let data
    try { data = JSON.parse(event.data) } catch { return }

    if (data.type === 'request') {
      // Deduplicate: ignore if we're already processing this request
      if (activeRequestIds.has(data.id)) {
        addLog(`重复请求 ${data.id?.slice(0, 8)}… 已忽略`, 'warn')
        return
      }
      activeRequestIds.add(data.id)
      // Clean up after 10 minutes
      setTimeout(() => activeRequestIds.delete(data.id), 600_000)

      requestCount++
      statRequests.textContent = requestCount
      addLog(`📨 请求 ${data.id?.slice(0, 8)}… model=${data.model}`)

      const question = formatMessages(data.messages || [])

      // Ensure background port is alive before forwarding
      if (!bgPort) {
        try {
          connectBgPort()
        } catch (err) {
          addLog('Background 不可用: ' + err.message, 'error')
          sendWs({ type: 'error', id: data.id, error: 'Background service worker not available' })
          return
        }
      }

      bgPort.postMessage({
        type: 'request',
        id: data.id,
        question,
        model: data.model,
        stream: data.stream,
      })
    }
  }

  ws.onerror = () => {
    addLog('WebSocket 连接错误 — API 服务器是否在运行？', 'error')
  }

  ws.onclose = () => {
    setStatus('disconnected')
    addLog('WebSocket 已断开')
    ws = null

    if (autoReconnect) {
      addLog('5 秒后自动重连…', 'warn')
      setTimeout(() => {
        if (autoReconnect) connect()
      }, 5000)
    } else {
      cleanup()
    }
  }
}

function disconnect() {
  autoReconnect = false
  if (ws) { try { ws.close() } catch {} }
  ws = null
  if (bgPort) { try { bgPort.disconnect() } catch {} }
  bgPort = null
  cleanup()
  setStatus('disconnected')
  addLog('已断开连接')
}

function cleanup() {
  if (uptimeTimer) { clearInterval(uptimeTimer); uptimeTimer = null }
  if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null }
  startTime = null
  updateUptime()
}

// ---------------------------------------------------------------------------
// Message formatting
// ---------------------------------------------------------------------------
function formatMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return ''
  if (messages.length === 1) return extractContent(messages[0])
  return messages.map((m) => {
    const role = m.role || 'user'
    const content = extractContent(m)
    if (role === 'system') return `[System]\n${content}`
    if (role === 'assistant') return `[Assistant]\n${content}`
    return content
  }).join('\n\n')
}

function extractContent(msg) {
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p === 'string' ? p : p.text || '')).join('')
  }
  return String(msg.content || '')
}

// ---------------------------------------------------------------------------
// Event listeners
// ---------------------------------------------------------------------------
connectBtn.addEventListener('click', connect)
disconnectBtn.addEventListener('click', disconnect)

setStatus('disconnected')
addLog('Bridge 页面已加载，点击"连接"开始')
