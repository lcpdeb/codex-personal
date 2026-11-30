# 回复润色工具

为 Windows 桌面应用自动润色最终回复。你可以照常在同一个窗口提问、使用工具和查看进度。

## 工作方式

```text
桌面窗口 ←→ 本机转发程序 ←→ 桌面应用后台
                  └─ 最终回复 → 润色网关
```

转发程序在一轮对话结束时把最终回复发给润色网关，再把收到的润色稿发给桌面窗口。调用失败或超时时，窗口显示原稿和失败提示。

桌面应用后台保存对话历史。重新打开历史时，桌面窗口会读取后台保存的版本。

## 安装

需要 Windows 版 ChatGPT 桌面应用及其后台、PowerShell 7、Node.js 和 npm，以及支持所选模型且兼容 OpenAI Chat Completions 接口的网关。

在工具目录中安装依赖。

```powershell
npm.cmd ci --ignore-scripts
```

## 配置

在工具目录编辑 `config.json`。转发程序每次开始润色前读取最新的模型和网关配置。端口、启动模式和历史目录在重新启动润色工具后生效。

```json
{
  "relayPort": 45141,
  "backendPort": 0,
  "relayOnly": false,
  "historyDirectory": "../../reply-polish-history",
  "gemini": {
    "endpoint": "http://localhost:4141/v1/chat/completions",
    "model": "填写网关支持的模型名",
    "timeoutSeconds": 30,
    "instructionParagraphs": [
      "用自然、易懂的中文润色 draft，保留事实、结论、代码和 Markdown 格式。",
      "使用 context 理解前文，只输出润色后的 draft。"
    ],
    "apiKey": "填入网关的 API Key"
  }
}
```

`relayPort` 是桌面窗口连接的端口。`backendPort` 是应用后台的端口，填 `0` 时自动分配。`relayOnly` 为 `true` 时只启动转发程序和应用后台。`historyDirectory` 的相对路径以工具目录为起点。已有润色记录时，沿用当前的记录目录就能续接会话。

润色配置中的 `timeoutSeconds` 控制从发出网关请求到读完回复的等待时间。`instructionParagraphs` 中的每项对应一段润色指令。

`apiKey` 保存网关的原始 API Key。转发程序从配置读取该值，并用它向网关验证身份。

## 启动

启动润色网关，退出已打开的桌面应用，然后在工具目录运行。

```powershell
pwsh.exe -NoProfile -File .\start-with-polish.ps1
```

脚本会启动应用后台和本机转发程序，再打开桌面窗口。终端显示 `Reply relay listening at ws://127.0.0.1:45141` 后，可以在桌面窗口继续对话。

`-RelayPort` 和 `-RelayOnly` 可以覆盖本次启动的对应配置。只启动转发程序和应用后台时，需要用桌面应用指定的 `CODEX_APP_SERVER_WS_URL` 环境变量，将单独启动的桌面应用连接到终端显示的地址。

## 终端输出

每次润色成功后，启动脚本所在的终端会显示完成时间和两份完整正文。`Z` 表示 UTC。

```text
[2026-01-01T12:00:00.000Z]
--- 润色前 ---
原稿正文
--- 润色后 ---
润色网关返回的正文
```

失败时，终端显示 `[Reply polish] failed | timestamp=...` 和失败原因。

## 文件

| 文件 | 用途 |
|---|---|
| `config.json` | 保存端口、启动方式、历史目录和润色配置。 |
| `start-with-polish.ps1` | 读取本机配置并启动转发程序和桌面应用。 |
| `reply-polish-relay.cjs` | 转发桌面消息，在显示最终回复前请求润色。 |
| `package.json`、`package-lock.json` | 声明和锁定 Node.js 依赖。 |
