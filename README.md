# ChatGPT DOM Proxy

纯 DOM 模拟的 ChatGPT 代理插件。零 API 调用，100% 通过键盘输入和点击按钮与 ChatGPT 交互。

## 架构

```
HTTP Client → api-server.mjs → WebSocket → bridge.html → background.mjs → content.js → ChatGPT DOM
```

## 快速开始

### 1. 安装依赖
```bash
cd chatgpt-dom-proxy
npm install
```

### 2. 加载插件
1. 打开 `chrome://extensions/`
2. 启用"开发者模式"
3. 点击"加载已解压的扩展程序"
4. 选择 `extension/` 目录

### 3. 准备 ChatGPT
1. 打开 `https://chatgpt.com/` 并登录
2. 保持页面打开

### 4. 启动 API 服务器
```bash
node api-server.mjs
```

### 5. 连接 Bridge
1. 点击插件图标 → "打开 Bridge"
2. 点击"连接"

### 6. 发送请求
```bash
curl http://127.0.0.1:18080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o",
    "messages": [{"role": "user", "content": "你好"}],
    "stream": true
  }'
```

## 文件说明

| 文件 | 说明 |
|------|------|
| `extension/content.js` | DOM 模拟引擎 (打字、点击、观察响应) |
| `extension/background.mjs` | Service Worker 路由 |
| `extension/bridge.html/mjs` | WebSocket 桥接页 |
| `extension/popup.html/mjs` | 状态弹窗 |
| `api-server.mjs` | OpenAI 兼容 API 服务器 |

## 工作原理

1. API 服务器收到请求后，通过 WebSocket 发送给 Bridge 页面
2. Bridge 页面通过 `chrome.runtime` 端口转发给 Background Service Worker
3. Background 找到 ChatGPT 标签页，发送消息给 Content Script
4. Content Script 执行 DOM 模拟：
   - 在 ProseMirror 编辑器中输入问题
   - 点击发送按钮
   - 通过 MutationObserver + 轮询观察助手回复
5. 回复通过端口链路返回到 API 服务器
