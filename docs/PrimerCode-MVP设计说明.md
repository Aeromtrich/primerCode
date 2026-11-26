# PrimerCode MVP 设计说明

- 版本：`0.1.0`
- 状态：核心 Agent MVP 已实现
- 生成日期：2026-11-25
- 项目目录：`/Users/Admin/Projects/primercode`

## 1. 文档目的

本文档说明当前 PrimerCode MVP 的产品范围、技术架构、模块职责、数据结构、Agent 主循环、工具权限、安全边界、运行方式、测试方式和后续演进方向。

本文档只描述当前代码中已经实现或明确设计的能力。尚未实现的 Git、MCP、TUI、Desktop、SDK、多 Agent 和远程部署能力会单独列出，不作为当前 MVP 的现有功能。

## 2. MVP 目标

PrimerCode 是一个运行在终端中的 AI 编程助手。用户可以在指定项目目录内：

1. 输入自然语言需求；
2. 让模型读取项目文件；
3. 搜索项目代码；
4. 在确认后创建或替换文件；
5. 执行项目相关 Shell 命令；
6. 以流式方式查看模型输出；
7. 在同一个 Session 中进行多轮对话；
8. 保存和恢复会话历史；
9. 在模型或工具失败后继续处理或重试。

当前 MVP 使用 Anthropic Claude 作为唯一模型 Provider，使用官方 `@anthropic-ai/sdk`，不伪造模型响应。

## 3. MVP 范围

### 3.1 当前已实现

- Bun + TypeScript CLI；
- Anthropic Messages API；
- Claude 流式输出；
- 手写 Agent tool-use 循环；
- 完整保存 assistant 的内容块；
- `tool_use` 解析和 `tool_result` 回传；
- `end_turn`、`tool_use`、`pause_turn`、`refusal`、`max_tokens` 处理；
- `read_file` 工具；
- `search_code` 工具；
- `write_file` 工具；
- `run_shell` 工具；
- 文件编辑和危险 Shell 命令的权限确认；
- 项目根目录路径校验；
- Shell 超时和输出截断；
- JSON Session 持久化；
- 基本日志；
- Provider 临时错误的有限重试；
- `/help`、`/history`、`/new`、`/retry`、`/exit` 命令；
- 工具和 Session 存储测试；
- 类型检查和 Bun 构建。

### 3.2 暂不实现

- Desktop 应用；
- TUI 全功能界面；
- Git 专用工具和快照系统；
- MCP Server 和 MCP 工具发现；
- LSP 集成；
- 多 Agent 和子任务编排；
- 多 Provider 路由；
- JavaScript SDK；
- 云端账户和多人协作；
- 复杂插件市场；
- 远程执行和完整沙箱；
- 数据库型 Session 存储；
- patch/edit 专用文件修改工具。

## 4. 总体架构

```text
┌────────────────────────────┐
│        Terminal CLI        │
│  readline / slash commands │
└──────────────┬─────────────┘
               │ user input
               ▼
┌────────────────────────────┐
│           Agent            │
│  multi-step tool-use loop  │
└───────┬───────────┬────────┘
        │           │
        │           ├──────────────────────┐
        ▼           ▼                      ▼
┌────────────┐ ┌──────────────┐   ┌────────────────┐
│ Provider   │ │ SessionStore │   │ Tool Executor  │
│ Claude API │ │ JSON files   │   │ permission +   │
│ streaming  │ │ messages     │   │ filesystem     │
└────────────┘ └──────────────┘   │ shell          │
                                  └────────────────┘
        │           │                      │
        └───────────┴──────────────┬───────┘
                                   ▼
                         ┌────────────────┐
                         │ Logger         │
                         │ .primercode/  │
                         └────────────────┘
```

核心依赖关系：

```text
index.ts
  → cli.ts
      → config.ts
      → logger.ts
      → storage.ts
      → permissions.ts
      → provider.ts
      → agent.ts
          → tools.ts
```

### 4.1 请求流转：谁调用谁

这张图描述一次用户请求在 MVP 中经过的主要模块：

```text
┌────────────┐
│    用户     │
└─────┬──────┘
      │ 输入自然语言
      ▼
┌────────────┐
│  CLI 层     │  src/cli.ts
└─────┬──────┘
      │ agent.run(userInput)
      ▼
┌────────────┐
│ Agent 主循环 │  src/agent.ts
└─────┬──────┘
      │ 请求模型
      ▼
┌────────────┐
│ Provider    │  src/provider.ts
│ Claude API  │
└─────┬──────┘
      │ 返回文本或 tool_use
      ▼
┌─────────────────────┐
│ Agent 判断响应类型   │
└─────┬───────────────┘
      │
      ├── 文本响应
      │      ▼
      │  输出到 CLI
      │
      └── 工具调用
             ▼
      ┌──────────────┐
      │ Permission    │
      │ 权限判断      │
      └──────┬───────┘
             │
       ┌─────┴─────┐
       │           │
     拒绝          允许
       │           │
       ▼           ▼
  tool_result   执行 Tool
  is_error      src/tools.ts
                       │
                       ▼
                工具执行结果
                       │
                       ▼
                返回给 Agent
                       │
                       ▼
                再次请求模型
```

请求流转的核心关系是：

```text
CLI
 → Agent
   → Provider
     → Agent
       → Permission
         → Tool
           → Agent
             → Provider
```

其中：

- CLI 负责接收输入和展示结果；
- Agent 负责调度模型请求和工具循环；
- Provider 负责连接 Claude API；
- Permission 负责在危险操作执行前等待用户决定；
- Tool 负责真正访问文件系统或执行 Shell；
- 工具结果返回 Agent 后，会再次进入模型请求流程。

## 5. 项目目录结构

```text
primercode/
├── package.json
├── bun.lock
├── tsconfig.json
├── .gitignore
├── src/
│   ├── index.ts
│   ├── cli.ts
│   ├── agent.ts
│   ├── provider.ts
│   ├── tools.ts
│   ├── permissions.ts
│   ├── storage.ts
│   ├── logger.ts
│   └── config.ts
├── test/
│   ├── tools.test.ts
│   └── storage.test.ts
├── docs/
│   └── PrimerCode-MVP设计说明.md
├── OpenCode复刻分析/
│   └── OpenCode复刻分析报告.md
└── .primercode/
    ├── sessions/
    └── logs/
```

`.primercode/` 是运行时目录，不应提交到版本库。当前 `.gitignore` 已忽略它、`node_modules`、`dist` 和 `.DS_Store`。

## 6. 模块设计

### 6.1 CLI 入口：`src/index.ts`

职责：

- 接收命令行参数；
- 调用 `runCli()`；
- 捕获未处理的启动级错误；
- 设置进程退出码。

入口命令：

```bash
bun run src/index.ts
```

### 6.2 终端交互：`src/cli.ts`

职责：

- 创建 `readline/promises` 交互接口；
- 初始化 Config、Logger、SessionStore、PermissionService、Agent；
- 读取用户输入；
- 处理 Slash Command；
- 将普通输入交给 Agent；
- 处理 EOF 和 Ctrl+C；
- 在 Agent 错误后保留交互进程，使用户可以继续操作。

支持的命令：

| 命令 | 作用 |
|---|---|
| `/help` | 显示帮助信息 |
| `/history` | 显示当前 Session 中的文本消息 |
| `/new` | 创建新的 Session |
| `/retry` | 重试上一条用户输入 |
| `/exit` | 退出程序 |
| `/quit` | `/exit` 的别名 |

命令行参数：

```bash
bun run src/index.ts --directory /path/to/project
bun run src/index.ts --model claude-opus-5-5
bun run src/index.ts --session session-id
bun run src/index.ts --help
```

### 6.3 Agent 主循环：`src/agent.ts`

`Agent` 负责控制一轮用户请求的完整生命周期：

- 将用户消息加入历史；
- 保存 Session；
- 调用 Provider；
- 将文本增量写到终端；
- 保存完整 assistant 响应；
- 检查 stop reason；
- 执行工具调用；
- 生成并保存 `tool_result`；
- 继续下一轮模型请求；
- 处理取消、错误和最大步数。

默认每轮最多执行 20 个 Agent step，可通过环境变量调整：

```bash
PRIMERCODE_MAX_STEPS=30 bun run src/index.ts
```

### 6.4 Provider：`src/provider.ts`

当前 Provider 是 `ClaudeProvider`，使用官方 Anthropic SDK：

```text
@anthropic-ai/sdk
```

请求特点：

- 默认模型：`claude-opus-5-5`；
- 使用 `client.messages.stream()`；
- 使用自适应 thinking；
- 使用客户端工具定义；
- 通过 `stream.on("text")` 输出文本增量；
- 通过 `stream.finalMessage()` 获取完整消息；
- 将完整 `Anthropic.Message` 返回给 Agent；
- 传递 AbortSignal 取消正在进行的模型请求。

当前 Provider 不把 API Key 写入源码、Session 或日志。Anthropic SDK 负责读取标准认证配置。

Provider 临时错误策略：

- 网络连接错误：可重试；
- Rate Limit：可重试；
- HTTP 5xx：可重试；
- 认证错误、参数错误和其他非临时错误：不自动重试；
- 默认最多重试 2 次；
- 已经输出文本后发生错误，不重复发送请求，避免重复显示部分响应。

可以通过环境变量调整重试次数：

```bash
PRIMERCODE_MAX_RETRIES=3 bun run src/index.ts
```

模型可通过环境变量或命令行覆盖：

```bash
PRIMERCODE_MODEL=claude-opus-5-5 bun run src/index.ts
bun run src/index.ts --model claude-opus-5-5
```

### 6.5 工具系统：`src/tools.ts`

当前提供四个工具。

| 工具 | 输入 | 权限 | 输出 |
|---|---|---|---|
| `read_file` | `path`、可选行号范围 | 不需要 | 文件内容或目录列表 |
| `search_code` | `pattern`、可选 `path` 和 `max_results` | 不需要 | 文件名、行号和匹配行 |
| `write_file` | `path`、`content` | 每次需要确认 | 写入结果或错误 |
| `run_shell` | `command`、可选 `timeout_ms` | 危险命令需要确认 | stdout/stderr、退出码或错误 |

每个工具的 JSON Schema 都设置了：

```json
{
  "type": "object",
  "additionalProperties": false
}
```

流式工具输入启用了 `eager_input_streaming`。工具执行函数仍会对模型生成的输入进行运行时类型校验，因为模型输入是不可信数据。

#### `read_file`

- 可以读取文件；
- 可以列出目录；
- 默认读取大约 500 行；
- 支持 `start_line` 和 `end_line`；
- 输出包含行号；
- 输出约束为 120 KB。

#### `search_code`

- 使用 JavaScript 正则表达式；
- 默认最多返回 100 条结果；
- 最大返回结果数为 500；
- 单文件超过 1 MB 时跳过；
- 跳过 `.git`、`node_modules`、`.primercode` 和 `dist`；
- 正则表达式非法时返回工具错误。

#### `write_file`

- 创建或完整替换 UTF-8 文件；
- 自动创建父目录；
- 写入前检查权限；
- 支持空文件；
- 对已有目标和父目录进行真实路径检查，避免符号链接绕过项目根目录。

当前没有 patch/edit 工具，因此模型需要提供目标文件的完整内容。

#### `run_shell`

- 使用 `/bin/sh -c` 执行；
- cwd 固定为项目根目录；
- 默认超时 120 秒，最大 120 秒；
- 合并 stdout 和 stderr；
- 输出约束为 100 KB；
- 非零退出码会作为工具错误返回；
- 常见危险命令会先询问用户；
- Shell 环境会过滤常见凭据变量名。

当前危险命令检测是启发式规则，不是完整的 Shell 沙箱。判断规则覆盖删除、移动、权限修改、`sudo`、部分 Git 高风险命令、发布命令、网络传输命令和重定向等场景。

## 7. 文件路径安全设计

所有文件工具都先经过 `resolveInsideRoot()` 和真实路径检查。

基本流程：

```text
模型路径
  → path.resolve(projectRoot, requested)
  → path.relative(projectRoot, resolved)
  → 拒绝 .. 逃逸和项目外绝对路径
  → realpath 检查已存在目标
  → realpath 检查写入目标的已存在父目录
  → 调用文件系统 API
```

拒绝示例：

```text
../outside.txt
../../etc/passwd
/tmp/outside.txt
```

对于写入目标，还会检查符号链接指向的真实位置，防止类似下面的路径绕过：

```text
project/link/file.ts → project 外部目录/file.ts
```

## 8. Agent 循环设计

### 8.1 正常流程

```text
用户输入
  ↓
追加 user message
  ↓
保存 Session
  ↓
调用 Claude 流式 API
  ↓
输出 text delta
  ↓
获取完整 assistant message
  ↓
保存完整 content blocks
  ↓
检查 stop_reason
  ↓
解析 tool_use
  ↓
逐个检查并执行工具
  ↓
构造 tool_result blocks
  ↓
追加 user tool-result message
  ↓
保存 Session
  ↓
再次请求模型
  ↓
直到本轮结束
```

### 8.2 为什么必须保存完整 assistant content

Agent 不只需要保存纯文本，还必须保存模型返回的完整内容块。原因是下一次请求可能依赖：

- `text` block；
- `tool_use` block；
- thinking 相关内容；
- 其他 API 返回的内容块。

如果只保存文本，下一轮的 `tool_result` 将无法正确对应 `tool_use_id`，多轮工具调用会失效。

### 8.3 stop reason 处理

| stop reason | 当前处理 |
|---|---|
| `end_turn` | 保存响应并结束本轮 |
| `tool_use` | 解析工具、执行工具、追加结果后继续 |
| `pause_turn` | 保存 assistant 内容后继续请求 |
| `refusal` | 显示拒绝原因，不执行任何工具 |
| `max_tokens` 且存在工具调用 | 认为工具输入可能被截断，不执行工具并报错 |
| 无工具调用的其他结果 | 保存并结束当前轮 |

### 8.4 工具错误处理

工具不会因为执行失败而直接让进程崩溃。工具异常会转换为：

```ts
{
  output: "error message",
  isError: true
}
```

随后作为：

```text
user message
  → tool_result
  → is_error: true
```

传回模型。模型可以根据错误结果选择更换路径、修正参数或向用户说明问题。

## 9. 权限设计

权限服务位于 `src/permissions.ts`，当前权限类别为：

```text
edit
shell
```

用户选择：

- `y` / `yes`：仅批准当前操作；
- `a` / `always`：本次进程内自动批准同类操作；
- 其他输入：拒绝。

当前权限策略：

- 所有 `write_file` 操作都需要确认；
- 被规则识别为危险的 `run_shell` 操作需要确认；
- 读取文件、搜索代码和普通 Shell 检查命令不需要确认；
- 权限选择不会写入 Session 文件；
- `always` 只在当前进程有效，重新启动后失效。

权限确认发生在工具真正执行之前，拒绝结果会通过 `tool_result` 回传模型。

## 10. Session 存储设计

当前使用 JSON 文件，不引入 SQLite 依赖。

运行时目录：

```text
<project-root>/.primercode/
├── sessions/
│   └── <session-id>.json
└── logs/
    └── app.log
```

Session 的内部结构：

```ts
type SessionFile = {
  id: string
  root: string
  createdAt: string
  updatedAt: string
  messages: Anthropic.MessageParam[]
}
```

示例：

```json
{
  "id": "session-mwvofg7o-db55d18c",
  "root": "/path/to/project",
  "createdAt": "2026-11-25T05:00:00.000Z",
  "updatedAt": "2026-11-25T05:01:00.000Z",
  "messages": [
    {
      "role": "user",
      "content": "请检查项目结构"
    },
    {
      "role": "assistant",
      "content": []
    }
  ]
}
```

保存策略：

1. 创建 Session 时写入初始 JSON；
2. 用户消息追加后保存；
3. assistant 完整响应追加后保存；
4. 工具结果追加后保存；
5. 使用临时文件写入后 `rename` 替换正式文件，降低写入中断导致半文件的风险；
6. 启动时按项目根目录查找最近更新的 Session。

当前未实现：

- 多进程并发写入锁；
- Session schema 版本迁移；
- 数据库索引；
- Session 标题生成；
- 删除和导出 Session 命令。

## 11. 日志和错误处理

日志文件：

```text
.primercode/logs/app.log
```

日志格式为每行一个 JSON 对象，包含时间、级别、消息和必要字段。

当前记录的事件包括：

- Agent step 开始；
- Provider 响应和 token 使用情况；
- Provider 重试；
- 工具失败；
- 文件写入；
- 权限决定；
- Shell 启动；
- Agent turn 错误；
- CLI 退出。

错误处理分层：

```text
工具错误
  → tool_result.is_error
  → 模型自行恢复

Provider 临时错误
  → 有限重试
  → 仍失败则保存 Session 并回到 CLI

Provider 非临时错误
  → 不重试
  → 显示错误并保留 Session

用户 Ctrl+C
  → AbortController
  → 取消模型请求
  → 保留已保存的历史

CLI 输入关闭
  → 正常结束交互循环
```

## 12. 测试、类型检查和构建

安装依赖：

```bash
cd /Users/Admin/Projects/primercode
bun install
```

锁文件验证安装：

```bash
bun install --frozen-lockfile
```

类型检查：

```bash
bun typecheck
```

运行测试：

```bash
bun test
```

构建：

```bash
bun run build
```

CLI 帮助 smoke test：

```bash
bun run start -- --help
```

当前已验证结果：

```text
bun typecheck       通过
bun test            5 pass / 0 fail
bun run build       通过
bun install --frozen-lockfile 通过
CLI help            通过
CLI 启动并退出     通过
```

当前测试覆盖：

- 项目根目录路径约束；
- `..` 和绝对路径逃逸；
- 文件读取；
- 正则搜索；
- 文件写入权限；
- 空文件写入；
- 危险 Shell 拒绝；
- Session 创建、保存、读取和查找最近 Session。

尚未进行真实 API 请求测试，因此没有在测试中消耗 Anthropic API 额度。

## 13. 运行时数据流示例

用户输入：

```text
请查找项目中所有 TODO，并运行测试
```

可能的数据流：

```text
CLI 接收字符串
  ↓
Agent 追加 user message
  ↓
Claude 返回 search_code tool_use
  ↓
Agent 校验 pattern/path/max_results
  ↓
search_code 扫描项目文件
  ↓
Agent 生成 tool_result
  ↓
Claude 返回 run_shell tool_use
  ↓
Agent 检查 command 是否危险
  ↓
执行测试命令
  ↓
生成 tool_result
  ↓
Claude 汇总结果
  ↓
Agent 收到 end_turn
  ↓
Session 保存完整对话
```

如果模型请求写文件：

```text
Claude 返回 write_file tool_use
  ↓
Agent 调用 PermissionService
  ↓
CLI 显示目标路径和文件大小
  ↓
用户选择 y / a / n
  ↓
批准：校验真实路径并写入
拒绝：不写入，返回 is_error tool_result
```

## 14. 当前限制和风险

### 14.1 Shell 不是完整沙箱

当前通过 `/bin/sh -c` 执行命令，只做项目 cwd、危险命令启发式识别、超时和输出截断。它不能阻止所有 Shell 语法变体，也不能提供操作系统级隔离。

对于不可信项目或高风险自动化场景，需要后续接入容器、沙箱或更严格的命令执行策略。

### 14.2 文件修改是完整替换

`write_file` 要求模型提供完整文件内容。大文件修改的 token 成本和误覆盖风险较高，后续应加入基于 patch 的编辑工具，并在写入前展示 diff。

### 14.3 Ctrl+C 对 Shell 的取消还不完整

当前 AbortSignal 已传递给 Provider 请求，但正在执行的 Shell 子进程没有完全接入同一个取消信号。后续应让工具上下文携带 signal，并在 Shell 子进程中响应取消。

### 14.4 `/retry` 是追加式重试

当前 `/retry` 会把上一条用户请求再次追加到 Session，而不是回滚原始失败消息。后续可以增加 turn 状态和失败消息标记，使重试可以从明确的断点恢复。

### 14.5 JSON Session 的并发能力有限

当前适合单进程、单用户 MVP。多个 PrimerCode 进程同时写同一个 Session 时仍需要文件锁或数据库事务。

### 14.6 Provider 目前是固定实现

Agent 依赖具体的 `ClaudeProvider` 类，尚未抽象出完整的 Provider interface。后续支持其他模型时，应先抽象统一的流式消息和错误协议，再加入 Provider 注册和配置选择。

## 15. 推荐后续实现顺序

### 阶段一：完善文件修改

- 增加 `edit_file` 或 `apply_patch`；
- 生成并展示 unified diff；
- 限制单次修改大小；
- 写入前提供更清晰的变更摘要。

验收标准：模型可以安全地修改局部代码，不需要重复提交整个大文件。

### 阶段二：完善取消和执行控制

- 将 AbortSignal 传给 ToolContext；
- Shell 子进程支持取消；
- 权限等待支持取消；
- 区分 interrupted、failed、completed 状态。

验收标准：Ctrl+C 可以可靠停止模型请求和正在运行的工具。

### 阶段三：抽象 Provider

- 定义 Provider interface；
- 将 Anthropic 特定类型隔离在 Provider 层；
- 统一文本流、工具调用、stop reason 和错误模型；
- 保持 Agent 层不依赖具体 SDK。

验收标准：新增 Provider 时无需重写 Agent 主循环。

### 阶段四：增强 Session

- Session schema version；
- 数据迁移；
- turn 状态；
- Session 列表、删除和导出；
- 文件锁或 SQLite；
- 崩溃恢复。

验收标准：进程中断后可以明确恢复到最后一个一致的 Agent 状态。

### 阶段五：安全执行层

- Shell 命令 AST 或白名单分析；
- 容器或沙箱执行；
- 更细粒度权限模式；
- 资源限制；
- 网络访问策略。

验收标准：高风险项目中，模型不能仅通过命令变体绕过危险操作确认。

### 阶段六：高级能力

- Git 状态和 diff 工具；
- MCP；
- LSP；
- TUI；
- 多 Agent；
- SDK；
- Desktop/App。

## 16. MVP 验收标准

| 验收项 | 状态 |
|---|---|
| 终端启动 | 已完成 |
| 自然语言输入 | 已完成 |
| 真实 Anthropic Provider | 已完成 |
| 流式文本输出 | 已完成 |
| 文件读取 | 已完成 |
| 代码搜索 | 已完成 |
| 文件修改 | 已完成，完整替换模式 |
| Shell 执行 | 已完成，基础启发式权限控制 |
| 危险操作确认 | 已完成 |
| 多轮 Agent 循环 | 已完成 |
| tool_use/tool_result 闭环 | 已完成 |
| stop reason 处理 | 已完成基础类型 |
| Session 持久化 | 已完成，JSON 文件 |
| 错误恢复 | 已完成基础版本 |
| 日志 | 已完成基础版本 |
| 类型检查 | 已通过 |
| 自动化测试 | 已通过 |
| 完整沙箱 | 未完成 |
| Git/MCP/TUI/SDK/Desktop | 未纳入当前 MVP |

## 17. 设计结论

当前 PrimerCode MVP 采用“CLI + 手写 Agent Loop + 官方 Anthropic SDK + 项目内 JSON Session + 最小工具集”的结构，重点保证以下闭环真实可用：

```text
用户输入
→ 模型请求
→ 流式响应
→ 工具调用
→ 权限检查
→ 工具执行
→ 工具结果
→ 下一轮模型请求
→ Session 保存
```

这个结构已经覆盖最小可用 AI 编程助手的核心能力，同时将 TUI、Desktop、MCP、Git、多 Provider 和数据库等复杂功能留到后续阶段。后续扩展应优先保持 Agent 循环、工具协议和 Session 数据结构的稳定，避免让 CLI 逻辑直接承担模型、权限、文件系统和持久化细节。
