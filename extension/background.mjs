/**
 * ChatGPT DOM Proxy — Background Service Worker (ES Module)
 *
 * Key fixes:
 * - Keepalive mechanism via chrome.alarms to prevent SW termination
 * - Robust port management with reconnection support
 * - Guard against duplicate content script injection
 */

/** @type {chrome.runtime.Port|null} */
let bridgePort = null
let stats = { requests: 0, errors: 0 }

// ---------------------------------------------------------------------------
// Keepalive — prevent service worker from being terminated
// ---------------------------------------------------------------------------

const KEEPALIVE_ALARM = 'keepalive'

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 }) // every 24 seconds

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    // Just touching the alarm keeps the SW alive
    console.debug('[bg] keepalive ping')
  }
})

// ---------------------------------------------------------------------------
// Tab management
// ---------------------------------------------------------------------------

async function findChatGptTab() {
  const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' })
  return tabs.find((t) => t.status === 'complete') || tabs[0] || null
}

async function ensureChatGptTab() {
  let tab = await findChatGptTab()
  if (tab) return tab

  tab = await chrome.tabs.create({ url: 'https://chatgpt.com/', active: false })

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Tab load timeout')), 30_000)
    function listener(tabId, info) {
      if (tabId === tab.id && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(listener)
        clearTimeout(timeout)
        setTimeout(resolve, 3000)
      }
    }
    chrome.tabs.onUpdated.addListener(listener)
  })

  return await chrome.tabs.get(tab.id)
}

// ---------------------------------------------------------------------------
// Content script injection (with guard against duplicates)
// ---------------------------------------------------------------------------

async function ensureContentScript(tabId) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => !!window.__chatgptDomProxyReady,
    })
    if (result?.result) {
      console.debug('[bg] Content script already injected in tab', tabId)
      return
    }
  } catch {
    // Tab might not be accessible yet
  }

  console.debug('[bg] Injecting content script into tab', tabId)
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  })
  await new Promise((r) => setTimeout(r, 800))
}

// ---------------------------------------------------------------------------
// Request routing
// ---------------------------------------------------------------------------

async function handleBridgeRequest(data) {
  const { id, question, model, stream } = data
  stats.requests++

  console.debug('[bg] Handling request:', id?.slice(0, 8), 'model:', model)

  try {
    const tab = await ensureChatGptTab()
    await ensureContentScript(tab.id)

    // Send request to content script
    let ack
    try {
      ack = await chrome.tabs.sendMessage(tab.id, {
        type: 'DOM_REQUEST',
        requestId: id,
        question,
        timeoutMs: 300_000,
      })
    } catch (sendErr) {
      // If sendMessage fails, try re-injecting content script once
      console.debug('[bg] sendMessage failed, re-injecting:', sendErr.message)
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js'],
      })
      await new Promise((r) => setTimeout(r, 1000))
      ack = await chrome.tabs.sendMessage(tab.id, {
        type: 'DOM_REQUEST',
        requestId: id,
        question,
        timeoutMs: 300_000,
      })
    }

    if (!ack?.ack) {
      throw new Error('Content script did not acknowledge the request')
    }

    console.debug('[bg] Request acknowledged by content script')
  } catch (err) {
    console.error('[bg] Request routing failed:', err)
    stats.errors++
    sendToBridge({ type: 'error', id, error: err.message || 'Request routing failed' })
  }
}

// ---------------------------------------------------------------------------
// Port handling
// ---------------------------------------------------------------------------

chrome.runtime.onConnect.addListener((port) => {
  // Bridge port
  if (port.name === 'bridge') {
    console.debug('[bg] Bridge connected')
    bridgePort = port

    port.onMessage.addListener((msg) => {
      if (msg.type === 'request') {
        handleBridgeRequest(msg).catch((err) =>
          console.error('[bg] Unhandled bridge request error:', err),
        )
      } else if (msg.type === 'keepalive') {
        // Bridge keepalive — just acknowledge to keep SW alive
        try { port.postMessage({ type: 'keepalive_ack' }) } catch { /* ignore */ }
      }
    })

    port.onDisconnect.addListener(() => {
      console.debug('[bg] Bridge disconnected')
      if (bridgePort === port) bridgePort = null
    })
    return
  }

  // Response port from content script
  if (port.name.startsWith('dom-response:')) {
    const requestId = port.name.slice('dom-response:'.length)
    console.debug('[bg] Response port for:', requestId?.slice(0, 8))

    port.onMessage.addListener((msg) => {
      if (msg.error) {
        stats.errors++
        sendToBridge({ type: 'error', id: requestId, error: msg.error })
        return
      }
      if (msg.chunk !== undefined) {
        sendToBridge({
          type: msg.done ? 'done' : 'chunk',
          id: requestId,
          answer: msg.chunk,
        })
      }
    })

    port.onDisconnect.addListener(() => {
      console.debug('[bg] Response port closed:', requestId?.slice(0, 8))
    })
  }
})

// ---------------------------------------------------------------------------
// Bridge communication
// ---------------------------------------------------------------------------

function sendToBridge(data) {
  if (!bridgePort) {
    console.warn('[bg] No bridge connected, dropping message')
    return
  }
  try {
    bridgePort.postMessage(data)
  } catch (err) {
    console.warn('[bg] Failed to send to bridge:', err.message)
    bridgePort = null
  }
}

// ---------------------------------------------------------------------------
// Message handler (popup status)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'GET_STATUS') {
    findChatGptTab().then((tab) => {
      sendResponse({
        bridgeConnected: !!bridgePort,
        chatgptTabFound: !!tab,
        chatgptTabId: tab?.id || null,
        stats: { ...stats },
      })
    })
    return true
  }
  return false
})

console.debug('[bg] Background service worker started')
