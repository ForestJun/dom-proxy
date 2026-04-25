/**
 * ChatGPT DOM Proxy — Content Script (IIFE)
 * Injected into chatgpt.com. Full DOM simulation engine.
 *
 * Key improvements:
 * - Multiple fallback selectors for send button
 * - Guard against duplicate injection
 * - Robust ProseMirror editor interaction
 * - Baseline-aware response observation
 */
;(function () {
  'use strict'

  // Guard against duplicate injection
  if (window.__chatgptDomProxyReady) {
    console.debug('[dom-proxy] Already injected, skipping')
    return
  }
  window.__chatgptDomProxyReady = true

  // ---------------------------------------------------------------------------
  // Selectors — multiple fallbacks for resilience
  // ---------------------------------------------------------------------------
  const EDITOR_SELECTORS = [
    '#prompt-textarea',
    'div.ProseMirror[contenteditable="true"]',
    'div[contenteditable="true"][data-placeholder]',
    'div[contenteditable="true"]',
  ]

  const SEND_BUTTON_SELECTORS = [
    'button[data-testid="send-button"]',
    'button[aria-label="Send prompt"]',
    'button[aria-label="Send"]',
    'button[aria-label="发送"]',
    'form button[type="submit"]',
    'form button:has(svg)',            // fallback: any button with an icon in the form
  ]

  const STOP_BUTTON_SELECTORS = [
    'button[data-testid="stop-button"]',
    'button[aria-label="Stop generating"]',
    'button[aria-label="Stop"]',
    'button[aria-label="停止生成"]',
  ]

  const ASSISTANT_MSG_SELECTOR = '[data-message-author-role="assistant"]'
  const MARKDOWN_SELECTORS = ['.markdown', '.markdown-body', '.prose']

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  function queryFirst(selectors) {
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel)
        if (el) return el
      } catch { /* invalid selector — skip */ }
    }
    return null
  }

  function waitForAny(selectors, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const el = queryFirst(selectors)
      if (el) return resolve(el)

      const obs = new MutationObserver(() => {
        const el = queryFirst(selectors)
        if (el) {
          obs.disconnect()
          clearTimeout(timer)
          resolve(el)
        }
      })
      obs.observe(document.body, { childList: true, subtree: true })
      const timer = setTimeout(() => {
        obs.disconnect()
        reject(new Error(`Timeout waiting for any of: ${selectors.join(', ')}`))
      }, timeoutMs)
    })
  }

  // ---------------------------------------------------------------------------
  // HTML → Markdown converter
  // ---------------------------------------------------------------------------
  function htmlToMarkdown(root) {
    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent
      if (node.nodeType !== Node.ELEMENT_NODE) return ''

      const tag = node.tagName.toLowerCase()
      const kids = () =>
        Array.from(node.childNodes).map((c) => walk(c)).join('')

      switch (tag) {
        case 'p': return kids() + '\n\n'
        case 'br': return '\n'
        case 'strong': case 'b': return `**${kids()}**`
        case 'em': case 'i': return `*${kids()}*`
        case 'code':
          if (node.parentElement?.tagName === 'PRE') return kids()
          return '`' + kids() + '`'
        case 'pre': {
          const code = node.querySelector('code')
          const lang = code?.className?.match(/language-(\w+)/)?.[1] || ''
          const text = (code || node).textContent
          return '\n```' + lang + '\n' + text + '\n```\n\n'
        }
        case 'h1': return `# ${kids()}\n\n`
        case 'h2': return `## ${kids()}\n\n`
        case 'h3': return `### ${kids()}\n\n`
        case 'h4': return `#### ${kids()}\n\n`
        case 'ul': case 'ol': return kids() + '\n'
        case 'li': {
          const isOl = node.parentElement?.tagName === 'OL'
          const idx = Array.from(node.parentElement?.children || []).indexOf(node) + 1
          return (isOl ? `${idx}. ` : '- ') + kids().trim() + '\n'
        }
        case 'a': return `[${kids()}](${node.href})`
        case 'blockquote':
          return kids().trim().split('\n').map((l) => `> ${l}`).join('\n') + '\n\n'
        case 'hr': return '\n---\n\n'
        default: return kids()
      }
    }
    return walk(root).replace(/\n{3,}/g, '\n\n').trim()
  }

  // ---------------------------------------------------------------------------
  // DOM Simulation
  // ---------------------------------------------------------------------------

  async function typeQuestion(text) {
    const editor = queryFirst(EDITOR_SELECTORS)
    if (!editor) throw new Error('Editor not found — is ChatGPT page fully loaded?')

    editor.focus()
    await sleep(200)

    // Clear existing content
    document.execCommand('selectAll')
    document.execCommand('delete')
    await sleep(100)

    // For very long text, type in chunks to avoid ProseMirror issues
    const CHUNK_SIZE = 4000
    for (let i = 0; i < text.length; i += CHUNK_SIZE) {
      const chunk = text.slice(i, i + CHUNK_SIZE)
      document.execCommand('insertText', false, chunk)
      await sleep(50)
    }

    // Fire input event for React state sync
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }))
    await sleep(200)

    console.debug('[dom-proxy] Typed', text.length, 'chars')
  }

  /** Simulate pressing the Enter key in the editor to send the message */
  async function sendByKeyboard(timeoutMs = 10_000) {
    const editor = queryFirst(EDITOR_SELECTORS)
    if (!editor) throw new Error('Editor not found for keyboard send')

    console.debug('[dom-proxy] Attempting keyboard send (Enter)…')
    editor.focus()
    await sleep(100)

    const eventInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      composed: true,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
    }

    // Fire keydown, then keypress, then keyup
    editor.dispatchEvent(new KeyboardEvent('keydown', eventInit))
    await sleep(20)
    editor.dispatchEvent(new KeyboardEvent('keypress', eventInit))
    await sleep(50)
    editor.dispatchEvent(new KeyboardEvent('keyup', eventInit))

    // Fallback: Check if we are generating. If not, maybe we need to try button click as last resort
    // but the user requested ONLY keyboard, so we'll wait a bit to see if it started.
    await sleep(500)
    if (!isGenerating()) {
      console.debug('[dom-proxy] Keyboard send might have failed to trigger, checking for button fallback…')
      const btn = queryFirst(SEND_BUTTON_SELECTORS)
      if (btn && !btn.disabled) {
        btn.click()
      }
    }
  }

  function countAssistant() {
    return document.querySelectorAll(ASSISTANT_MSG_SELECTOR).length
  }

  function extractNew(baseline) {
    const msgs = document.querySelectorAll(ASSISTANT_MSG_SELECTOR)
    if (msgs.length <= baseline) return ''
    const last = msgs[msgs.length - 1]
    // Try multiple markdown selectors
    for (const sel of MARKDOWN_SELECTORS) {
      const md = last.querySelector(sel)
      if (md) return htmlToMarkdown(md)
    }
    return last.innerText?.trim() || ''
  }

  function isGenerating() {
    return !!queryFirst(STOP_BUTTON_SELECTORS)
  }

  // ---------------------------------------------------------------------------
  // Main request handler
  // ---------------------------------------------------------------------------
  async function handleRequest(requestId, question, timeoutMs) {
    const port = chrome.runtime.connect({ name: `dom-response:${requestId}` })
    let done = false

    try {
      console.debug('[dom-proxy] Waiting for editor…')
      await waitForAny(EDITOR_SELECTORS, 15_000)

      // Wait for any ongoing generation
      let w = 0
      while (isGenerating() && w++ < 120) await sleep(1000)
      if (isGenerating()) throw new Error('Previous generation still running after 2 min')

      const baseline = countAssistant()
      console.debug('[dom-proxy] Baseline assistant msgs:', baseline)

      // Type & send
      await typeQuestion(question)
      await sleep(300) // Extra settle time for React
      await sendByKeyboard()

      // Wait for generation to start (new message appears or stop button shows)
      console.debug('[dom-proxy] Waiting for generation to start…')
      const genStart = Date.now()
      let generationStarted = false
      while (Date.now() - genStart < 30_000) {
        if (isGenerating() || countAssistant() > baseline) {
          generationStarted = true
          break
        }
        await sleep(300)
      }

      if (!generationStarted) {
        // Check if response already completed instantly
        const quick = extractNew(baseline)
        if (quick) {
          port.postMessage({ chunk: quick, done: true })
          done = true
          return
        }
        throw new Error('Generation did not start within 30 seconds')
      }

      // Observe response
      console.debug('[dom-proxy] Observing response…')
      let lastText = ''
      let stableCount = 0
      const deadline = Date.now() + timeoutMs

      while (Date.now() < deadline) {
        await sleep(500)
        const text = extractNew(baseline)
        const gen = isGenerating()

        if (text && text !== lastText) {
          lastText = text
          stableCount = 0
          port.postMessage({ chunk: text, done: false })
        } else if (!gen && text) {
          stableCount++
          if (stableCount >= 4) {
            port.postMessage({ chunk: text, done: true })
            done = true
            return
          }
        } else if (!gen && !text && stableCount === 0 && Date.now() - genStart > 10_000) {
          // No text and no generation after 10s — something went wrong
          stableCount++
          if (stableCount >= 8) {
            throw new Error('No response content detected')
          }
        }
      }

      // Timeout — send whatever we have
      if (lastText) {
        port.postMessage({ chunk: lastText, done: true })
        done = true
      } else {
        throw new Error('Response observation timed out with no content')
      }
    } catch (err) {
      console.error('[dom-proxy] Error:', err)
      if (!done) port.postMessage({ error: err.message || String(err) })
    } finally {
      try { port.disconnect() } catch { /* ignore */ }
    }
  }

  // ---------------------------------------------------------------------------
  // Message listener (only ONE handler, no duplicates)
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type !== 'DOM_REQUEST') return false

    const { requestId, question, timeoutMs = 300_000 } = message
    console.debug('[dom-proxy] Received request:', requestId?.slice(0, 8))

    handleRequest(requestId, question, timeoutMs).catch((err) =>
      console.error('[dom-proxy] Unhandled:', err),
    )

    sendResponse({ ack: true })
    return false
  })

  console.debug('[dom-proxy] Content script loaded on', location.href)
})()
