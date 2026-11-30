# 回复润色工具

为 Windows 桌面应用自动润色最终回复。你可以照常在同一个窗口提问、使用工具和查看进度。

## 工作方式

```text
桌面窗口 ←→ 本机转发程序 ←→ 桌面应用后台
                  └─ 最终回复 → 润色网关
```

桌面窗口先逐步显示原稿。对话回合结束后，转发程序将标记为 `final_answer` 的最终回复发给润色网关，再用同一个回复 ID 把检查并回填后的正文发给桌面窗口。桌面窗口会用润色稿更新原来的回复。润色失败时，窗口显示原稿和失败提示。

桌面应用后台保存对话历史。重新打开历史时，桌面窗口会读取后台保存的版本。

### 占位符示例

转发程序在发送当轮草稿之前，用占位符替换代码块、回复注释、链接目标和行号。正文和链接的显示文字留给模型润色。本例使用固定的占位符前缀，实际请求会生成随机前缀。

#### 1. 原稿

````markdown
:codex-annotation{index="1" id="01234567-89ab-cdef-0123-456789abcdef"}
这个提示词是在[润色配置 (line 14)](C:/tools/reply-polish/config.json:14)这里写的，程序发请求时会用到它。

```js
content: instructionParagraphs.join(EOL + EOL)
```
````

#### 2. 发给模型的草稿

```text
REPLY-POLISH-0123456789abcdef-1-END
这个提示词是在[润色配置 REPLY-POLISH-0123456789abcdef-2-END](REPLY-POLISH-0123456789abcdef-3-END)这里写的，程序发请求时会用到它。

REPLY-POLISH-0123456789abcdef-4-END
```

| 占位符编号 | 转发程序保存在本地的原文 |
|---|---|
| 1 | 整条首行注释 |
| 2 | 链接显示文字里的 `(line 14)` |
| 3 | 链接目标里的文件路径和 `:14` |
| 4 | 整个代码块，包括围栏和换行 |

#### 3. 模型返回的润色稿

```text
REPLY-POLISH-0123456789abcdef-1-END
转发程序发送请求时，会读取[润色指令 REPLY-POLISH-0123456789abcdef-2-END](REPLY-POLISH-0123456789abcdef-3-END)，并将它作为系统提示词发送。

REPLY-POLISH-0123456789abcdef-4-END
```

#### 4. 回填后发给桌面的文本

````markdown
:codex-annotation{index="1" id="01234567-89ab-cdef-0123-456789abcdef"}
转发程序发送请求时，会读取[润色指令 (line 14)](C:/tools/reply-polish/config.json:14)，并将它作为系统提示词发送。

```js
content: instructionParagraphs.join(EOL + EOL)
```
````

正文经过润色，链接显示文字从「润色配置」改成了「润色指令」，点击仍跳到同一个文件的第 14 行。转发程序检查每个占位符是否恰好出现一次、顺序是否正确，并确认它仍在规定的位置。检查失败时，桌面显示原稿和失败原因。

## 安装

需要 Windows 版 ChatGPT 桌面应用及其后台、PowerShell 7、Node.js 和 npm，以及支持所选模型且兼容 OpenAI Chat Completions 接口的网关。

在工具目录中安装依赖。

```powershell
npm.cmd ci --ignore-scripts
```

## 配置

在工具目录编辑 `config.json`。转发程序每次开始润色前读取最新的模型和网关配置。端口和历史目录在重新启动润色工具后生效。

```json
{
  "relayPort": 45141,
  "backendPort": 45142,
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

`relayPort` 是桌面窗口连接的端口。`backendPort` 是应用后台使用的固定端口，必须与转发端口不同。`historyDirectory` 的相对路径以工具目录为起点。已有润色记录时，沿用当前的记录目录就能续接会话。

润色配置中的 `timeoutSeconds` 控制从发出网关请求到读完回复的等待时间。`instructionParagraphs` 中的每项对应一段润色指令。

`apiKey` 保存网关的原始 API Key。转发程序从配置读取该值，并用它向网关验证身份。

## 启动

启动润色网关，退出已打开的桌面应用，然后在工具目录运行。

```powershell
pwsh.exe -NoProfile -File .\start-with-polish.ps1
```

脚本会启动应用后台和本机转发程序，再打开桌面窗口。终端显示 `Reply relay listening at ws://127.0.0.1:45141` 后，可以在桌面窗口继续对话。

`-RelayPort` 可以覆盖本次启动的转发端口。

## 终端输出

每次润色成功后，启动脚本所在的终端会显示完成时间和两份完整正文。`Z` 表示 UTC。

```text
[2026-01-01T12:00:00.000Z]
--- 润色前 ---
原稿正文
--- 润色后 ---
回填后的润色正文
```

失败时，终端显示 `[Reply polish] failed | timestamp=...` 和失败原因。

## 文件

| 文件 | 用途 |
|---|---|
| `config.json` | 保存端口、历史目录和润色配置。 |
| `start-with-polish.ps1` | 读取本机配置并启动转发程序和桌面应用。 |
| `reply-polish-relay.cjs` | 转发桌面消息，在显示最终回复前请求润色。 |
| `package.json`、`package-lock.json` | 声明和锁定 Node.js 依赖。 |
