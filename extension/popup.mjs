const $ = (s) => document.querySelector(s)

async function refresh() {
  try {
    const status = await chrome.runtime.sendMessage({ type: 'GET_STATUS' })
    $('#bridgeDot').className = `dot ${status.bridgeConnected ? 'on' : 'off'}`
    $('#bridgeStatus').textContent = status.bridgeConnected ? 'Bridge 已连接' : 'Bridge 未连接'
    $('#tabDot').className = `dot ${status.chatgptTabFound ? 'on' : 'off'}`
    $('#tabStatus').textContent = status.chatgptTabFound
      ? `ChatGPT 标签 (ID: ${status.chatgptTabId})`
      : 'ChatGPT 标签未找到'
    $('#statsText').textContent = `请求: ${status.stats.requests} | 错误: ${status.stats.errors}`
  } catch {
    $('#bridgeStatus').textContent = 'Service Worker 未响应'
    $('#tabStatus').textContent = '-'
  }
}

$('#openBridge').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('bridge.html') })
  window.close()
})

refresh()
setInterval(refresh, 2000)
