# 回复润色工具

为 Windows 桌面应用自动润色最终回复。你可以照常在同一个窗口提问、使用工具和查看进度。

## 工作方式

```text
桌面窗口 ←→ 本机转发程序 ←→ 桌面应用后台
                  └─ 最终回复 → 润色网关
```

桌面窗口先逐步显示原稿。对话回合结束后，转发程序从标记为 `final_answer` 的最终回复提取可润色文字。收到润色网关返回的片段后，程序按编号填回原稿，检查 Markdown 结构，再用同一个回复 ID 更新桌面上的回复。润色失败时，窗口显示原稿和失败提示。

桌面应用后台保存对话历史。重新打开历史时，桌面窗口会读取后台保存的版本。

### 文字片段示例

转发程序用 `micromark` 和 GFM 扩展识别 Markdown，按原文顺序提取表头、各列单元格、段落和链接显示文字中的可润色片段。程序在本地保存原稿和每个片段的位置。

#### 1. 原稿

```markdown
| 位置 | 实际做法 |
|---|---|
| **计划中的分组函数** | 组内保持计划的原始顺序。 |
| [润色配置 (line 14)](C:/tools/reply-polish/config.json:14) | 这里保存的是一段段指令。 |
```

#### 2. 发给模型的请求

请求包含同一会话的 `context` 和本轮的 `draft`，所有片段在同一次请求中发送。本例省略了上下文。

```json
{
  "context": [],
  "draft": [
    {"id": 1, "text": "位置"},
    {"id": 2, "text": "实际做法"},
    {"id": 3, "text": "计划中的分组函数"},
    {"id": 4, "text": "组内保持计划的原始顺序。"},
    {"id": 5, "text": "润色配置"},
    {"id": 6, "text": "这里保存的是一段段指令。"}
  ]
}
```

#### 3. 模型返回的片段

```json
[
  {"id": 1, "text": "位置"},
  {"id": 2, "text": "处理方式"},
  {"id": 3, "text": "计划分组函数"},
  {"id": 4, "text": "组内保持计划顺序。"},
  {"id": 5, "text": "润色配置"},
  {"id": 6, "text": "这里保存各段润色指令。"}
]
```

#### 4. 回填后发给桌面的文本

```markdown
| 位置 | 处理方式 |
|---|---|
| **计划分组函数** | 组内保持计划顺序。 |
| [润色配置 (line 14)](C:/tools/reply-polish/config.json:14) | 这里保存各段润色指令。 |
```

转发程序按编号替换原稿里的文字。行列、换行、强调标记、代码、回复注释、链接目标和行号取自原稿。新文字里的 Markdown 标点按字面字符回填，例如单元格里的 `|` 写作 `\|`。

转发程序整理加粗或斜体标记内侧的空格，将边缘的 `，。！？；：、` 移到标记外。行内代码紧接这些标点时，程序在开头反引号前补一个半角空格。

程序使用同一解析器核对回填后的 Markdown 结构。编号缺失、重复、片段无效或 Markdown 结构发生变化时，桌面显示原稿和失败原因。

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
      "使用 context 理解前文，润色 draft 各片段的 text 并保留事实和结论。",
      "返回 JSON 数组，每项包含原有的 id 和润色后的 text，每个 id 恰好出现一次。"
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
| `reply-markup.cjs` | 提取和回填文字片段，整理并检查 Markdown。 |
| `package.json`、`package-lock.json` | 声明和锁定 Node.js 依赖。 |
