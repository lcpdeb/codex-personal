# Codex Gemini 润色

为 Windows 上的 ChatGPT 桌面应用自动润色 Codex 的最终回答。你可以照常在同一个窗口提问、使用工具和查看进度。

## 工作方式

```text
ChatGPT 桌面窗口 ←→ 本机转发程序 ←→ 官方 Codex App Server
                         └─ 最终回答 → Gemini 网关
```

转发程序在一轮对话结束时取得完整的最终回答，并调用一次 Gemini。收到润色稿后再把它发给桌面窗口。调用失败或超时时，窗口显示 Codex 原稿和失败提示。

转发程序处理的是本次发给桌面窗口的回答。对话历史由官方 Codex App Server 保存，重新打开历史时会读取其中保存的版本。

## 安装

需要 Windows 版 ChatGPT 桌面应用及其 Codex 后台、PowerShell 7、Node.js 和 npm，以及一个能调用 Gemini 的 OpenAI 兼容网关。

在工具目录中安装依赖。

```powershell
npm.cmd ci --ignore-scripts
```

## 配置 Gemini

润色脚本默认请求 `http://localhost:4141/v1/chat/completions`。使用其他网关时，在 `gemini-polish.ps1` 中设置 `$gatewayEndpoint`，并准备该网关的 API Key 和模型名。

在运行工具的 Windows 用户下执行下面的命令，生成受 Windows DPAPI 保护的配置。

```powershell
& {
    $apiKey = Read-Host 'Gemini API Key' -AsSecureString
    $settings = @{
        apiKey = [PSCredential]::new('Gemini polish', $apiKey).GetNetworkCredential().Password
        model = (Read-Host 'Gemini 模型名')
    } | ConvertTo-Json -Compress
    ConvertFrom-SecureString -SecureString (ConvertTo-SecureString -String $settings -AsPlainText -Force)
}
```

把命令输出填入 `start-codex-with-polish.ps1` 中 `ConvertTo-SecureString -String '...'` 的单引号内。启动脚本在运行时解密配置，为润色子进程提供 API Key 和模型名。更换 Windows 用户或机器时，在目标环境重新生成配置。

## 启动

启动 Gemini 网关，退出已打开的 ChatGPT，然后在工具目录运行。

```powershell
pwsh.exe -NoProfile -File .\start-codex-with-polish.ps1
```

脚本会启动官方 Codex App Server 和本机转发程序，再打开 ChatGPT。终端显示 `Codex relay listening at ws://127.0.0.1:45141` 后，可以在桌面窗口中使用 Codex。

默认转发端口为 `45141`，可用 `-RelayPort` 修改。`-RelayOnly` 只启动转发程序和官方 Codex 后台，单独启动的 ChatGPT 进程需要通过 `CODEX_APP_SERVER_WS_URL` 指向终端显示的地址。

## 终端输出

每次润色成功后，启动脚本所在的终端会显示完成时间和两份完整正文。`Z` 表示 UTC。

```text
[2026-01-01T12:00:00.000Z]
--- 润色前 ---
原稿正文
--- 润色后 ---
Gemini 返回的正文
```

失败时，终端显示 `[Gemini polish] failed | timestamp=...`。若桌面仍能收到原稿，可以先核对 Gemini 网关地址、API Key 和模型名。

## 文件

| 文件 | 用途 |
|---|---|
| `start-codex-with-polish.ps1` | 加载 Gemini 配置并启动转发程序和桌面应用。 |
| `codex-polish-relay.cjs` | 转发桌面消息，在最终回答显示前调用润色脚本。 |
| `gemini-polish.ps1` | 向 Gemini 网关发送原稿并返回润色稿。 |
| `package.json`、`package-lock.json` | 声明和锁定 Node.js 依赖。 |
