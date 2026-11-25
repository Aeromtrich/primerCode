# OpenCode 复刻分析报告

> 本报告基于当前工作区 `/Users/Admin/Projects/opencode` 中实际存在的源码、`package.json`、`AGENTS.md` 和已确认的调用关系整理。
>
> 本次仅完成源码分析和文档整理，没有修改源码，没有运行构建、类型检查、测试或服务，也没有提交、推送或创建 PR。

## 一、结论摘要

OpenCode 不是一个“CLI 加模型 API”的单体程序，而是一个以 Session Runtime 为核心的多端 AI 编程助手平台。

其核心结构可以概括为：

```text
CLI / TUI / Web App / Desktop / SDK / ACP
                │
                ▼
          Server / HTTP API
                │
                ▼
       Session Prompt / Run State
                │
                ▼
        Agent Loop / Processor
                │
        ┌───────┴────────┐
        ▼                ▼
 Provider / LLM      Tool Runtime
        │                │
 AI SDK 或 Native      Permission
 LLM Route             Plugin / MCP
        │                │
        └───────┬────────┘
                ▼
      Message / Part / Event
                │
                ▼
     SQLite / SSE / Sync / UI
```

最重要的架构判断：

1. CLI 不是 Agent 核心，CLI 主要负责启动、输入和输出。
2. Agent 核心位于 `SessionPrompt`、`SessionRunState`、`SessionProcessor` 和 `SessionLLM`。
3. 工具执行不直接放在 Provider 中，而是由 Session、Tool Registry、Permission、Plugin、MCP 和 LLM Tool Runtime 协同完成。
4. 消息不是简单的字符串数组，而是 `MessageV2.WithParts`，同时持久化 Message 和 Part。
5. 模型调用存在两条路径：AI SDK 路径，以及 `@opencode-ai/llm` 原生 Protocol/Endpoint/Auth/Framing 路径。
6. CLI、TUI、Web App 和 Desktop 共享 Server/API、Session 数据模型和事件系统。
7. SQLite、事件流、权限 Deferred、工具状态和 compaction 是实现中最容易遗漏的关键边界。

## 二、项目整体结构与 Monorepo 划分

### 2.1 顶层包划分

```text
packages/
├── opencode/          核心运行时、CLI、Server、Session、工具
├── llm/               原生 LLM Provider、Protocol、Tool Runtime
├── core/              跨包核心类型和基础服务
├── sdk/js/             OpenAPI 生成的 JavaScript SDK
├── plugin/             插件 API、插件工具和 TUI 插件类型
├── app/                SolidJS Web App
├── desktop/            Electron Desktop
├── ui/                 共享 UI 组件和主题
├── console/            OpenCode Console 相关服务和 Web 页面
├── enterprise/         企业版相关能力
├── slack/              Slack 集成
├── script/             构建和脚本工具
└── effect-drizzle-sqlite/
                       Effect 化的 Drizzle SQLite 支持
```

根 `package.json` 定义了以下 workspace：

```json
{
  "workspaces": [
    "packages/*",
    "packages/console/*",
    "packages/sdk/js",
    "packages/slack"
  ]
}
```

### 2.2 主要包职责

| 包 | 职责 | 主要位置 |
|---|---|---|
| `packages/opencode` | 主应用、CLI、Server、Session、Agent、工具、权限、数据库 | `packages/opencode/src` |
| `packages/llm` | Schema-first LLM 核心、Protocol、Provider Route、Tool Runtime | `packages/llm/src` |
| `packages/core` | 通用事件、Git、日志、项目、共享类型和工具 | `packages/core/src` |
| `packages/sdk/js` | OpenAPI 生成的 JS/TS 客户端 | `packages/sdk/js/src` |
| `packages/plugin` | 插件 Hook、插件工具、TUI 插件 API | `packages/plugin/src` |
| `packages/app` | SolidJS Web UI | `packages/app/src` |
| `packages/desktop` | Electron Main、Preload、IPC、窗口和更新 | `packages/desktop/src` |
| `packages/ui` | UI 组件、主题、文件和 Diff 展示 | `packages/ui/src` |
| `packages/enterprise` | 企业版和共享能力 | `packages/enterprise/src` |
| `packages/console` | Console 和模型代理相关功能 | `packages/console` |

### 2.3 工程约定

`packages/opencode/AGENTS.md` 已确认的约定：

- 数据库 Schema 位于 `src/**/*.sql.ts`。
- Migration 由 Drizzle Kit 生成。
- Effect 服务使用 `Effect.gen`、`Effect.fn`、`InstanceState` 和 `makeRuntime`。
- 多实例状态使用 `InstanceState`，按照目录隔离。
- 不使用 `namespace` 作为模块组织方式。
- 测试不能从仓库根目录运行。
- TUI 开发服务器应放在 tmux 中启动。

## 三、CLI 启动流程

### 3.1 CLI 主入口

核心文件：

- `packages/opencode/src/index.ts`
- `packages/opencode/src/cli/bootstrap.ts`
- `packages/opencode/src/cli/effect-cmd.ts`

`packages/opencode/src/index.ts` 负责：

1. 注册 `unhandledRejection`。
2. 注册错误处理。
3. 读取 `process.argv`。
4. 使用 `hideBin(process.argv)` 去除启动参数。
5. 创建 yargs CLI。
6. 注册各类命令。
7. 调用 `cli.parse()`。
8. 处理 `NamedError`、普通错误和未知错误。
9. 记录错误到日志文件。
10. 输出用户可读的错误信息并设置退出码。

整体链路：

```text
process.argv
    │
    ▼
hideBin
    │
    ▼
yargs
    │
    ▼
command handler
    │
    ▼
effectCmd
    │
    ├── 无需项目实例：AppRuntime
    │
    └── 需要项目实例：
          InstanceRuntime.load(directory)
                    │
                    ▼
              InstanceRef 注入
                    │
                    ▼
              command handler
                    │
                    ▼
              dispose instance
```

### 3.2 Instance Runtime

`packages/opencode/src/cli/bootstrap.ts` 的核心逻辑是：

```text
InstanceRuntime.load(directory)
        │
        ▼
context.provide(ctx, callback)
        │
        ▼
执行 CLI 命令
        │
        ▼
InstanceRuntime.disposeInstance(ctx)
```

Session、Provider、文件系统、Git、MCP 等服务可以绑定到当前工作目录，而不是全部使用全局单例。

### 3.3 主要 CLI 命令

已确认的命令形态包括：

- `run`
- `serve`
- `tui`
- `mcp`
- `github`
- 配置、升级和辅助命令

`serve` 命令位于 `packages/opencode/src/cli/cmd/serve.ts`，流程是：

1. 解析网络参数。
2. 检查 `OPENCODE_SERVER_PASSWORD`。
3. 调用 `Server.listen(opts)`。
4. 输出监听地址。
5. 使用 `Effect.never` 持续运行。

服务命令不需要提前加载项目实例，因为 Server 会根据请求中的目录信息按请求加载实例。

## 四、核心 Agent 循环

核心文件：

- `packages/opencode/src/session/prompt.ts`
- `packages/opencode/src/session/run-state.ts`
- `packages/opencode/src/session/processor.ts`
- `packages/opencode/src/session/llm.ts`
- `packages/opencode/src/session/message-v2.ts`

### 4.1 Prompt 入口

`SessionPrompt.prompt` 的输入包含：

- `sessionID`
- 可选 `messageID`
- 模型信息
- Agent 名称
- `noReply`
- 工具启用状态
- 输出格式
- system prompt
- variant
- prompt parts

主要流程：

```text
PromptInput
    │
    ▼
加载 Session
    │
    ▼
执行 revert cleanup
    │
    ▼
创建 User Message
    │
    ▼
touch Session
    │
    ▼
写入本次 prompt 的 Permission Rules
    │
    ├── noReply = true
    │       └── 直接返回 User Message
    │
    └── noReply = false
            └── 进入 loop
```

工具开关会转换为 Permission Rule。例如：

```text
tools: {
  write: true,
  shell: false
}
```

会被转换成类似：

```text
write  → allow *
shell  → deny  *
```

### 4.2 Session 并发控制

`SessionPrompt.loop` 通过 `SessionRunState.ensureRunning` 确保一个 Session 不会被多个并发请求同时推进。

`SessionRunState` 支持的状态包括：

- Idle
- Running
- Shell
- ShellThenRun

Session 不只是数据库记录，还包含运行时生命周期和 Fiber/任务状态。

### 4.3 `runLoop` 主循环

每个 Agent step 大致执行：

```text
设置 Session busy
        │
        ▼
读取未被 compact 的消息
        │
        ▼
找到最后一条 User / Assistant / Finished / Task
        │
        ├── 已完成且无 Tool Call
        │       └── 退出循环
        │
        ▼
处理 Subtask
        │
        ▼
处理 Compaction
        │
        ▼
检查 Token Overflow
        │
        ├── 超限
        │       └── 创建 Compaction
        │
        ▼
加载 Agent
        │
        ▼
加载 Model
        │
        ▼
创建 Assistant Message
        │
        ▼
解析工具集合
        │
        ▼
构造 system prompt
        │
        ▼
转换历史消息为 ModelMessage[]
        │
        ▼
调用 SessionProcessor.process
        │
        ├── stop
        ├── continue
        └── compact
```

每一轮 Assistant Message 保存：

- `id`
- `parentID`
- `sessionID`
- `agent`
- `modelID`
- `providerID`
- `mode`
- 工作目录和 worktree
- token 统计
- cost
- 创建时间
- 完成状态
- 错误信息

### 4.4 Agent Step 和继续条件

Agent Loop 会根据模型返回结果判断：

- 是否包含工具调用；
- 是否需要继续下一轮；
- 是否已经完成；
- 是否需要压缩上下文；
- 是否达到最大 steps；
- 是否发生错误或权限拒绝。

如果模型产生工具调用，工具结果会写入消息历史，随后继续下一轮模型调用。

## 五、模型 Provider 抽象

OpenCode 有两层 Provider 抽象。

### 5.1 `packages/opencode/src/provider`

主要文件：

- `packages/opencode/src/provider/provider.ts`
- `packages/opencode/src/provider/transform.ts`
- `packages/opencode/src/provider/auth.ts`
- `packages/opencode/src/provider/models.ts`

职责包括：

- Provider catalog；
- models.dev 模型信息；
- Provider 配置合并；
- Provider allow/deny；
- 环境变量认证；
- OAuth 和 API Key；
- Model lookup；
- 默认模型和 small model；
- Model variant；
- SDK 选择；
- `LanguageModelV3` 缓存。

`Provider.getLanguage(model)` 的逻辑：

```text
读取 Provider State
        │
        ▼
按 providerID/modelID 查缓存
        │
        ├── 命中
        │       └── 返回 LanguageModelV3
        │
        ▼
resolveSDK(model, state, envs)
        │
        ├── 使用 provider-specific loader
        │
        └── 调用 sdk.languageModel(model.api.id)
                │
                ▼
          缓存并返回
```

### 5.2 AI SDK 路径

主要文件：

- `packages/opencode/src/session/llm.ts`
- `packages/opencode/src/session/llm/ai-sdk.ts`

调用链：

```text
SessionPrompt
    │
    ▼
SessionProcessor
    │
    ▼
SessionLLM.stream
    │
    ▼
AI SDK streamText
    │
    ▼
AI SDK fullStream
    │
    ▼
ai-sdk.ts 事件适配器
    │
    ▼
统一 LLMEvent
    │
    ▼
SessionProcessor.handleEvent
```

适配的事件包括：

- text start/delta/end；
- reasoning；
- tool input；
- tool call；
- tool result；
- finish；
- usage；
- error。

### 5.3 Native `@opencode-ai/llm` 路径

主要文件：

- `packages/opencode/src/session/llm/native-request.ts`
- `packages/opencode/src/session/llm/native-runtime.ts`
- `packages/llm/src`

调用链：

```text
SessionLLM
    │
    ▼
LLMRequestPrep.prepare
    │
    ▼
native-request.ts
    │
    ├── ModelMessage 转换
    ├── Tool 转换
    ├── ToolChoice
    ├── Provider Options
    ├── Generation Options
    └── HTTP Headers
    │
    ▼
LLMNative.request
    │
    ▼
@opencode-ai/llm LLMClient.stream
    │
    ▼
Protocol
    │
    ▼
Endpoint
    │
    ▼
Auth
    │
    ▼
Framing
    │
    ▼
Provider HTTP Stream
```

`@opencode-ai/llm` 使用四个正交概念：

| 概念 | 职责 |
|---|---|
| Protocol | 请求结构、消息格式、流事件 Schema |
| Endpoint | URL、路径、查询参数 |
| Auth | API Key、OAuth、签名、请求认证 |
| Framing | SSE、AWS Event Stream 等字节帧解析 |

`SessionLLM` 会先尝试 Native Runtime，在不支持或不适用时回退到 AI SDK。

## 六、工具系统

主要目录：

```text
packages/opencode/src/tool/
├── tool.ts
├── registry.ts
├── read.ts
├── write.ts
├── edit.ts
├── apply_patch.ts
├── shell.ts
├── grep.ts
├── glob.ts
├── task.ts
├── question.ts
├── todo.ts
├── lsp.ts
├── webfetch.ts
├── websearch.ts
├── mcp-websearch.ts
├── skill.ts
└── ...
```

### 6.1 工具统一定义

文件：`packages/opencode/src/tool/tool.ts`。

工具定义包含：

```text
id
description
parameters Schema
jsonSchema
execute(args, context)
formatValidationError
```

工具执行上下文包含：

- `sessionID`
- `messageID`
- `agent`
- `abort`
- `callID`
- 当前消息历史
- `metadata`
- `ask`

工具返回：

- `title`
- `metadata`
- `output`
- 可选文件附件

执行包装层会完成：

1. 参数 Schema 解码；
2. 无效参数转换成 `InvalidArgumentsError`；
3. 实际执行；
4. 输出截断；
5. 记录工具 tracing span；
6. 返回模型可消费的文本结果。

### 6.2 工具注册

文件：`packages/opencode/src/tool/registry.ts`。

`ToolRegistry.tools` 会：

1. 加载全部工具；
2. 根据 Provider、Model、Agent 和 Feature Flag 过滤；
3. 触发插件 `tool.definition` Hook；
4. 允许插件修改工具描述和 Schema；
5. 返回给模型的工具定义。

已确认的特殊行为：

```text
GPT 类模型：
    使用 apply_patch
    不使用 edit / write

其他模型：
    使用 edit / write
    不使用 apply_patch
```

### 6.3 文件读取

文件：

- `packages/opencode/src/tool/read.ts`
- `packages/opencode/src/file/index.ts`

已确认能力：

- 相对路径以 Instance directory 为根；
- 文件不存在时给出相似路径建议；
- 可以读取目录；
- 目录内容排序；
- 支持符号链接判断；
- 支持文本和图片；
- 图片以 Base64 或文件附件形式返回；
- 对二进制文件进行 MIME 判断；
- 文本按行读取；
- 有最大行长度和最大字节限制；
- 支持 offset 和 limit；
- 读取后触发 LSP 文件预热；
- 某些场景会附加 Git 元数据。

### 6.4 文件写入

文件：`packages/opencode/src/tool/write.ts`。

流程：

```text
解析相对/绝对路径
        │
        ▼
检查外部目录权限
        │
        ▼
读取旧内容
        │
        ▼
处理 BOM
        │
        ▼
生成 Diff
        │
        ▼
请求 edit 权限
        │
        ▼
写入文件和父目录
        │
        ▼
格式化文件
        │
        ▼
发布 File.Edited / FileWatcher 更新事件
        │
        ▼
触发 LSP diagnostics
        │
        ▼
返回写入结果和诊断信息
```

### 6.5 Edit 工具

文件：`packages/opencode/src/tool/edit.ts`。

已确认行为：

- `filePath` 必须存在；
- `oldString` 和 `newString` 不能相同；
- 空 `oldString` 表示创建或整体写入文件；
- 非空 `oldString` 会在原文件中寻找替换位置；
- 支持 `replaceAll`；
- 处理不同换行符；
- 处理缩进和字符串转义；
- 使用字符串相似度/Levenshtein 等逻辑帮助匹配；
- 加文件锁，避免并发修改；
- 生成 Diff；
- 修改前请求 `edit` 权限；
- 修改后执行格式化、LSP 更新和文件事件发布。

### 6.6 `apply_patch`

文件：`packages/opencode/src/tool/apply_patch.ts`。

流程：

1. 校验 `patchText`；
2. 解析 Patch；
3. 拒绝空 Patch；
4. 遍历所有 Hunk；
5. 解析 add/update/delete/move；
6. 对路径做目录边界检查；
7. 生成每个文件的旧内容、新内容和 Diff；
8. 汇总所有变化；
9. 请求权限；
10. 按变更类型写入、删除或移动；
11. 运行格式化和 BOM 处理；
12. 发布文件事件；
13. 触发 LSP 更新和诊断；
14. 返回统计结果。

### 6.7 Shell

文件：`packages/opencode/src/tool/shell.ts`。

Shell 工具支持：

- shell；
- command；
- cwd；
- env；
- timeout；
- description；
- abort；
- 输出截断；
- 完整输出文件；
- 退出码；
- 超时。

执行前使用 tree-sitter 解析 Bash、PowerShell、CMD 等语法，并识别：

- `rm`
- `cp`
- `mv`
- `mkdir`
- `touch`
- `chmod`
- `chown`
- `cat`
- `Set-Content`
- `Copy-Item`

权限请求分为：

```text
外部目录访问
    permission = external_directory

普通 Shell 命令
    permission = shell
```

Shell 输出处理：

```text
进程启动
    │
    ▼
实时读取 stdout/stderr
    │
    ▼
保留最近输出片段
    │
    ├── 未超过限制：直接保留
    │
    └── 超过限制：
            ├── 截断展示内容
            └── 将完整结果写入临时文件
```

### 6.8 Grep 和 Glob

文件：

- `packages/opencode/src/tool/grep.ts`
- `packages/opencode/src/tool/glob.ts`
- `packages/opencode/src/file/ripgrep.ts`

Grep：

- 输入正则表达式；
- 可选路径；
- 可选 include pattern；
- 使用 ripgrep 相关服务；
- 搜索前请求 `grep` 权限；
- 检查路径是否位于允许范围；
- 单行长度有限制。

Glob：

- 输入 glob pattern；
- 可选目录；
- 搜索前请求 `glob` 权限；
- 检查外部目录；
- 传入文件而非目录会报错。

### 6.9 Web Fetch 和 Web Search

Web Fetch：

- 只允许 `http://` 和 `https://`；
- 支持 text、markdown、html；
- 默认 markdown；
- 默认超时约 30 秒；
- 最大超时约 120 秒；
- 最大响应约 5MB；
- HTML 可以转 Markdown；
- HTML 可以抽取纯文本；
- 图片按附件处理；
- 请求前要求 `webfetch` 权限。

Web Search：

- 支持 Exa 和 Parallel；
- 可通过 `OPENCODE_WEBSEARCH_PROVIDER` 强制选择；
- 也可以通过 Feature Flag 选择；
- 未强制选择时使用基于 Session ID 的稳定选择；
- Parallel 使用 `PARALLEL_API_KEY`。

## 七、MCP 系统

核心文件：

- `packages/opencode/src/mcp/index.ts`
- `packages/opencode/src/mcp/oauth-provider.ts`
- `packages/opencode/src/cli/cmd/mcp.ts`
- `packages/opencode/test/mcp/*`

### 7.1 MCP Server 类型

```text
local MCP
    └── StdioClientTransport

remote MCP
    ├── Streamable HTTP
    └── SSE fallback
```

### 7.2 Remote MCP 连接流程

```text
读取 MCP 配置
    │
    ▼
解析 URL
    │
    ▼
根据 OAuth 配置创建 McpOAuthProvider
    │
    ▼
尝试 StreamableHTTP
    │
    ├── 成功
    │
    └── 失败：尝试 SSE
```

Remote MCP 支持：

- 自定义 headers；
- timeout；
- OAuth；
- dynamic client registration；
- clientId/clientSecret；
- scope；
- callbackPort；
- redirectUri；
- 已保存 Token；
- 未认证状态；
- OAuth 失败提示。

状态包括：

- connected
- disabled
- failed
- needs_auth
- needs_client_registration

### 7.3 Local MCP

Local MCP 使用：

```text
StdioClientTransport
    │
    ├── command
    ├── args
    ├── cwd = 当前 Instance directory
    ├── stderr = pipe
    └── env = process.env + MCP 配置
```

### 7.4 MCP 工具注入

`MCP.tools` 会：

1. 找到已连接的 MCP Client；
2. 使用缓存的工具定义；
3. 根据 MCP Server 配置确定 timeout；
4. 将工具名转换为安全的 OpenCode 工具名；
5. 使用 `sanitize(serverName) + "_" + sanitize(toolName)`；
6. 转换成 OpenCode Tool；
7. 注入 Session Tool Registry。

MCP 还支持：

- `prompts()`；
- `resources()`；
- `tools()`。

## 八、Git、Snapshot 和 Diff

### 8.1 Git Service

主要文件：

- `packages/opencode/src/git/index.ts`
- `packages/core/src/git.ts`
- `packages/opencode/src/project/vcs.ts`
- `packages/opencode/src/snapshot/*`

Git Service 使用子进程执行 Git 命令，并统一返回：

- exit code；
- stdout；
- stderr；
- 文本结果；
- 行结果。

已确认操作包括：

- 当前 branch；
- Git prefix；
- HEAD 是否存在；
- repository root；
- remote；
- status；
- diff；
- stats；
- show；
- untracked patch；
- apply patch。

### 8.2 Git Status

使用：

```text
git status --porcelain=v1
  --untracked-files=all
  --no-renames
  -z
  -- .
```

然后解析为：

```text
file
code
status
```

状态包括：

- added
- modified
- deleted

### 8.3 Git Diff

使用：

```text
git diff --no-ext-diff --no-renames --name-status -z <ref> -- .
```

结果转换为文件级别变化列表。

### 8.4 Git 与 Agent 工具的关系

当前源码显示：

- Git Service 是底层 Git 能力；
- `edit`、`write`、`apply_patch` 会使用 Git Diff；
- 文件状态和 UI Diff 使用 Git Service；
- Shell 可以直接执行 Git 命令；
- 尚未确认一个简单且统一暴露给模型的“git tool”实现。

因此复刻时应区分：

```text
底层 Git Service
    ├── 状态
    ├── Diff
    ├── Snapshot
    ├── Worktree
    └── 项目 VCS

模型可调用能力
    └── Shell 或专门的业务工具

用户界面能力
    └── 文件状态和 Diff 展示
```

## 九、Session、消息和上下文

### 9.1 Session 数据

核心文件：

- `packages/opencode/src/session/session.ts`
- `packages/opencode/src/session/message-v2.ts`
- `packages/opencode/src/session/part.ts`
- `packages/opencode/src/session/compaction.ts`
- `packages/opencode/src/session/run-state.ts`

Session.Info 已确认包含：

- `id`
- `slug`
- `projectID`
- `workspaceID`
- `directory`
- `path`
- `parentID`
- `summary`
- `cost`
- `tokens`
- `share`
- `title`
- `agent`
- `model`
- `version`
- `time`
- `permission`
- `revert`

### 9.2 Message 与 Part

一个 Message 由：

```text
Message.Info + Parts[]
```

构成。

Part 类型包括：

- text
- reasoning
- file
- tool
- step-start
- step-finish
- snapshot
- patch
- agent
- retry
- compaction
- subtask

Tool 状态包括：

- pending
- running
- completed
- error

Assistant Message 保存模型和运行元数据，Tool Part 保存工具调用和工具状态。

### 9.3 持久化

当前主架构使用：

```text
SQLite
    │
    ▼
Drizzle ORM
    │
    ▼
Session / Message / Part / Todo / Event Tables
```

数据库初始化文件：`packages/opencode/src/storage/db.bun.ts`。

`MessageV2.get` 会：

1. 查询 Message Table；
2. 根据 messageID 查询 Part Table；
3. 重建 `MessageV2.WithParts`；
4. 返回运行时消息对象。

### 9.4 Compaction

当上下文达到限制时：

```text
读取 Session 消息
    │
    ▼
计算上下文和 Token
    │
    ├── 未超限：正常调用模型
    │
    └── 超限：创建 compaction user message/part
```

Compaction 不会简单删除历史数据，而是通过消息过滤和 Compaction Part 控制上下文。

### 9.5 消息转模型输入

`MessageV2.toModelMessagesEffect` 负责：

```text
MessageV2.WithParts[]
        │
        ▼
过滤和处理 compaction
        │
        ▼
转换 text/reasoning/tool/file parts
        │
        ▼
Provider ModelMessage[]
```

## 十、权限确认机制

核心文件：

- `packages/opencode/src/permission/index.ts`
- `packages/opencode/src/permission/evaluate.ts`
- `packages/opencode/src/tool/tool.ts`
- `packages/opencode/src/tool/shell.ts`
- `packages/opencode/src/cli/cmd/tui/routes/session/permission.tsx`
- `packages/opencode/src/cli/cmd/run/footer.permission.tsx`

### 10.1 Permission Rule

权限规则结构：

```text
permission
pattern
action
```

Action：

- allow
- deny
- ask

Permission Reply：

- once
- always
- reject

### 10.2 工具调用流程

```text
工具开始执行
    │
    ▼
ctx.ask(...)
    │
    ▼
Permission.evaluate(permission, pattern, ruleset, approved)
    │
    ├── deny：立即抛出 DeniedError
    │
    ├── allow：继续执行
    │
    └── ask：
            ├── 创建 Permission Request
            ├── 写入 pending Map
            ├── 发布 permission.asked
            └── Deferred.await 等待用户回复
```

### 10.3 回复行为

```text
once
    └── 只放行当前工具调用

always
    ├── 当前调用放行
    ├── 将 always patterns 写入 approved
    └── 自动放行当前 Session 中匹配的 pending 请求

reject
    ├── 当前调用失败
    └── 同一 Session 的其他 pending 请求也被拒绝
```

拒绝可能产生：

- `RejectedError`
- `CorrectedError`
- `DeniedError`

### 10.4 权限事件

事件包括：

- `permission.asked`
- `permission.replied`

CLI、TUI、App 都通过事件获取权限请求。

## 十一、流式输出和事件系统

### 11.1 Bus Event

文件：

- `packages/opencode/src/bus/bus-event.ts`
- `packages/opencode/src/bus/global.ts`
- `packages/opencode/src/server/event.ts`

`BusEvent.define(type, schema)` 会注册事件类型并保存事件 Schema，后续统一生成 SSE Schema。

事件形态：

```text
{
  id: string,
  type: string,
  properties: ...
}
```

### 11.2 Global Bus

`GlobalBus` 使用 EventEmitter。Global Event 可以附带：

- directory；
- project；
- workspace；
- payload。

如果 payload 没有 id，GlobalBus 会自动创建事件 ID。

### 11.3 Server-Sent Events

SDK 暴露：

```text
client.event.subscribe()
client.global.event()
```

流式模型事件路径：

```text
LLM Stream Event
    │
    ▼
SessionProcessor.handleEvent
    │
    ├── 更新 Assistant Message
    ├── 更新 Text Part
    ├── 更新 Reasoning Part
    ├── 更新 Tool Part
    └── 发布 Bus Event
            │
            ▼
        HTTP SSE
            │
            ├── CLI
            ├── TUI
            ├── App
            └── SDK Consumer
```

### 11.4 Sync Event

新的 Sync 架构包含：

- event id；
- sequence；
- aggregateID；
- event type；
- event data；
- projectors；
- replay；
- history；
- workspace ownership。

两种事件用途应区分：

```text
实时 Bus Event
    └── 当前进程内和 SSE 消费

持久化 Sync Event
    └── 数据投影、历史、重放、workspace 同步
```

## 十二、TUI 终端界面

核心文件：

- `packages/opencode/src/cli/cmd/tui/app.tsx`
- `packages/opencode/src/cli/cmd/tui/worker.ts`
- `packages/opencode/src/cli/cmd/tui/routes/session/index.tsx`
- `packages/opencode/src/cli/cmd/tui/routes/session/permission.tsx`
- `packages/opencode/src/cli/cmd/tui/routes/session/question.tsx`
- `packages/opencode/src/cli/cmd/tui/component/prompt/index.tsx`
- `packages/opencode/src/cli/cmd/tui/keymap.tsx`

TUI 初始化：

1. 创建 OpenTUI Renderer；
2. 加载主题；
3. 创建 Keymap；
4. 注册 OpenCode Keymap；
5. 初始化 Plugin Runtime；
6. 初始化 Route；
7. 初始化 Dialog；
8. 初始化 Sync；
9. 初始化 Toast；
10. 渲染 Home 或 Session。

Session 页面通过 Sync 数据读取：

- Session；
- Messages；
- Message Parts；
- Permission；
- Question；
- Todo；
- Session Status。

当存在权限或问题请求时，输入区域会被禁用，显示对应交互组件。

TUI Prompt 维护：

- 当前文本；
- Prompt History；
- stash；
- autocomplete；
- shell input；
- 文件上下文；
- 编辑器选择；
- slash command；
- submit 状态。

## 十三、Server/API 层

核心文件：

- `packages/opencode/src/server/server.ts`
- `packages/opencode/src/server/routes/instance/httpapi/api.ts`
- `packages/opencode/src/server/routes/instance/httpapi/groups/session.ts`
- `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts`

### 13.1 API 分组

RootHttpApi：

- Control；
- Global。

InstanceHttpApi：

- Config；
- Experimental；
- File；
- Instance；
- MCP；
- Project；
- PTY；
- Question；
- Permission；
- Provider；
- Session；
- Sync；
- V2；
- TUI；
- Workspace。

### 13.2 Session API

已确认支持：

- list；
- status；
- get；
- children；
- todo；
- diff；
- messages；
- create；
- fork；
- prompt；
- promptAsync；
- shell；
- compact；
- revert；
- share。

典型 Prompt API 链路：

```text
HTTP POST /session/{id}/message
        │
        ▼
解析 Path / Query / Body Schema
        │
        ▼
检查 Session
        │
        ▼
读取历史消息
        │
        ▼
SessionPrompt.prompt
        │
        ▼
Agent Loop
        │
        ▼
返回 Assistant Message + Parts
```

异步 Prompt 会把执行和 HTTP 响应解耦。

### 13.3 Server 生命周期

`Server.listen` 会：

- 创建 HTTP Handler；
- 启动 HTTP Server；
- 支持 hostname；
- 支持 port；
- 端口冲突时 fallback；
- 支持 CORS；
- 支持 mDNS；
- 创建 URL；
- 停止时关闭 HTTP 和 WebSocket。

## 十四、JavaScript SDK

核心目录：

```text
packages/sdk/js/
├── src/index.ts
├── src/client.ts
├── src/server.ts
├── src/gen/
├── src/v2/
└── script/build.ts
```

### 14.1 SDK 生成流程

```text
OpenCode HttpApi Schema
        │
        ▼
OpenAPI 文档
        │
        ▼
@hey-api/openapi-ts
        │
        ▼
TypeScript Client / Types
```

`packages/sdk/js/script/build.ts` 会：

1. 切换到 SDK 目录；
2. 执行 `bun dev generate > openapi.json`；
3. 调用 `@hey-api/openapi-ts`；
4. 生成 `src/v2/gen`；
5. 生成 TypeScript Client 和类型；
6. 修复 SSE 生成器泛型问题；
7. Prettier 格式化；
8. 删除 `dist`；
9. 执行 `bun tsc`；
10. 删除临时 OpenAPI 文件。

### 14.2 `createOpencode`

```text
createOpencode(options)
        │
        ▼
createOpencodeServer(options)
        │
        ▼
createOpencodeClient({ baseUrl: server.url })
        │
        ▼
{
  client,
  server
}
```

### 14.3 SDK 能力

SDK 暴露：

- Session；
- Provider；
- Tool；
- File；
- App；
- Config；
- MCP；
- Permission；
- Question；
- Event；
- Workspace；
- PTY；
- TUI；
- Auth；
- LSP；
- Formatter；
- VCS；
- Control；
- V2 Session/Message API。

## 十五、App 与 Desktop

### 15.1 Web App

主要文件和目录：

- `packages/app/src/context/server-sync.tsx`
- `packages/app/src/context/global-sync`
- `packages/app/src/context/prompt.tsx`
- `packages/app/src/components/prompt-input`
- `packages/app/src/pages/session`

Web App 使用 SolidJS、SDK、Query、Server Sync、Global Sync、SSE/Event 和 Session API。

`server-sync.tsx` 负责：

- 根据 directory 缓存 SDK Client；
- 加载全局 Config；
- 加载 Projects；
- 加载 Provider；
- 加载 Path；
- 加载 Agent；
- 加载 MCP；
- 加载 LSP；
- 管理 Session 查询；
- 启动实例初始化；
- 管理 ready/error/reload 状态。

App 的 Prompt 数据模型是结构化的：

```text
Prompt = ContentPart[]
```

ContentPart 包括：

- 文本；
- 文件附件；
- Agent 附件；
- 图片附件。

### 15.2 App Session 交互

App Session 页面处理：

- Prompt 输入；
- 文件上下文；
- 文件选择；
- Diff；
- Tool Part；
- Permission；
- Question；
- Context Token Metrics；
- Assistant Usage；
- Provider/Model 信息；
- Session 状态。

### 15.3 Desktop

主要文件：

- `packages/desktop/src/main/ipc.ts`
- `packages/desktop/src/preload/types.ts`
- `packages/desktop/src/main`
- `packages/desktop/src/preload`
- `packages/desktop/src/renderer`

Desktop 结构：

```text
Electron Main Process
        │
        ▼
IPC Handlers
        │
        ▼
Preload window.api
        │
        ▼
Renderer / App
```

已确认 IPC 能力包括：

- kill sidecar；
- await initialization；
- get window config；
- deep links；
- 默认 Server URL；
- WSL config；
- display backend；
- Markdown 解析；
- 检查 App 是否存在；
- WSL path 转换；
- 更新检查；
- 安装更新；
- 导出调试日志；
- Fatal Renderer Error；
- SQLite migration progress；
- menu command；
- deep link 事件。

Renderer 只能通过 `window.api` 使用 Electron 能力，Main Process 的 IPC Handler 统一在 `src/main/ipc.ts` 注册。

## 十六、配置、插件、日志和错误处理

### 16.1 配置

核心文件：

- `packages/opencode/src/config/config.ts`
- `packages/opencode/src/config/agent.ts`
- `packages/opencode/src/config/command.ts`
- `packages/opencode/src/config/markdown.ts`
- `packages/opencode/src/cli/cmd/tui/config/tui.ts`

配置支持：

- 全局配置；
- 项目配置；
- 用户配置；
- Agent Markdown 配置；
- Command Markdown 配置；
- Plugin 配置；
- Provider 配置；
- Permission 配置；
- TUI 独立配置。

配置合并有特殊规则：普通字段深度合并，`instructions` 数组合并并去重，而不是直接覆盖。

旧配置中的 `theme`、`keybinds`、`tui` 会被识别并记录弃用警告，TUI 配置迁移到 `tui.json`。

Agent 会扫描：

```text
{agent,agents}/**/*.md
```

Command 会扫描：

```text
{command,commands}/**/*.md
```

### 16.2 插件

核心文件：

- `packages/plugin/src/index.ts`
- `packages/plugin/src/tool.ts`
- `packages/opencode/src/plugin/loader.ts`

插件可以访问：

- SDK Client；
- Project；
- directory；
- worktree；
- Server URL；
- Bun shell；
- Provider Hook；
- Tool Hook；
- Workspace Adapter；
- TUI API。

插件工具可以定义 Zod 参数、执行异步操作、调用 `context.metadata()` 和 `context.ask()`，并返回字符串、结构化输出或文件附件。

### 16.3 日志

核心文件：`packages/core/src/util/log.ts`。

日志级别：

- DEBUG
- INFO
- WARN
- ERROR

日志可以：

- 输出到 stderr；
- 输出到日志文件；
- 带 service/session 等 tags；
- 记录耗时；
- 格式化 Error cause；
- 清理旧日志；
- 获取当前日志路径。

### 16.4 错误

错误大致分为：

```text
模型/API 错误
    ├── ProviderAuthError
    ├── APIError
    ├── MessageOutputLengthError
    ├── MessageAbortedError
    └── UnknownError

工具错误
    ├── InvalidArgumentsError
    ├── ToolFailure
    └── tool execution error

权限错误
    ├── DeniedError
    ├── RejectedError
    └── CorrectedError

配置错误
    ├── InvalidError
    └── FrontmatterError
```

CLI 会区分已知 `NamedError`、可格式化用户错误和未知错误。未知错误会提示检查日志文件。

## 十七、持久化模型

当前主要持久化体系：

```text
SQLite
    ├── Session
    ├── Message
    ├── Part
    ├── Todo
    ├── Event
    ├── Event Sequence
    └── Project-related state
```

另外还存在：

- JSON Storage；
- 历史数据迁移；
- Share Snapshot；
- OAuth Token；
- Electron Store；
- 日志文件；
- Plugin/Config cache。

`packages/opencode/src/data-migration.ts` 负责历史数据迁移，例如根据消息重新计算 Session Usage。

## 十八、测试覆盖情况

已确认的代表性测试包括：

### Session

```text
packages/opencode/test/session/prompt.test.ts
packages/opencode/test/session/llm.test.ts
packages/opencode/test/session/processor-effect.test.ts
packages/opencode/test/session/compaction.test.ts
packages/opencode/test/session/message-v2.test.ts
```

### Provider

```text
packages/opencode/test/provider/provider.test.ts
packages/opencode/test/provider/transform.test.ts
```

### 工具

```text
packages/opencode/test/tool/read.test.ts
packages/opencode/test/tool/write.test.ts
packages/opencode/test/tool/edit.test.ts
packages/opencode/test/tool/shell.test.ts
packages/opencode/test/tool/grep.test.ts
packages/opencode/test/tool/glob.test.ts
packages/opencode/test/tool/task.test.ts
```

### MCP 和权限

```text
packages/opencode/test/mcp/lifecycle.test.ts
packages/opencode/test/mcp/headers.test.ts
packages/opencode/test/permission/next.test.ts
```

### Server/API

```text
packages/opencode/test/server/httpapi-session.test.ts
packages/opencode/test/server/httpapi-event.test.ts
packages/opencode/test/server/httpapi-mcp.test.ts
packages/opencode/test/server/httpapi-sdk.test.ts
```

### CLI/TUI 和 App

```text
packages/opencode/test/cli/run/stream.test.ts
packages/opencode/test/cli/run/runtime.boot.test.ts
packages/opencode/test/cli/tui/sync.test.tsx
packages/app/src/context/global-sync/event-reducer.test.ts
packages/app/src/context/permission-auto-respond.test.ts
packages/app/src/components/prompt-input/submit.test.ts
```

## 十九、构建、类型检查和测试命令

### 19.1 根目录

```bash
bun typecheck
```

实际执行 Turbo 的 typecheck。根目录不能运行测试；项目根测试脚本会明确失败并提示进入具体 package。

其他根命令包括：

```bash
bun run dev
bun run dev:web
bun run dev:desktop
bun run lint
```

### 19.2 `packages/opencode`

```bash
cd packages/opencode
bun typecheck
bun test --timeout 30000
bun run test:httpapi
bun run build
```

开发 TUI：

```bash
tmux new-session -d -s opencode-dev 'bun dev'
tmux capture-pane -pt opencode-dev
tmux kill-session -t opencode-dev
```

### 19.3 `packages/llm`

```bash
cd packages/llm
bun typecheck
bun test --timeout 30000
bun run setup:recording-env
```

真实 Provider 测试需要受到录制开关和 API Key 约束，不能无条件调用线上 Provider。

### 19.4 `packages/sdk/js`

```bash
cd packages/sdk/js
bun typecheck
bun run build
```

也可以从仓库根目录执行：

```bash
./packages/sdk/js/script/build.ts
```

### 19.5 其他包

Plugin：

```bash
cd packages/plugin
bun typecheck
bun run build
```

App：

```bash
cd packages/app
bun typecheck
bun run build
bun run test:unit
bun run test:e2e
```

Desktop：

```bash
cd packages/desktop
bun typecheck
bun run build
bun run package
```

## 二十、构建和发布流程

### 20.1 Core CLI 构建

文件：`packages/opencode/script/build.ts`。

已确认行为：

1. 加载生成脚本；
2. 读取 Migration；
3. 解析单平台、baseline、skip-install、sourcemaps 等参数；
4. 默认构建 Web UI；
5. 使用 `OPENCODE_CHANNEL=<channel> bun run --cwd packages/app build` 构建 App；
6. 收集 Web UI 文件；
7. 将 Web UI 嵌入二进制；
8. 为不同 OS/架构构建目标；
9. 对当前平台二进制执行 `dist/<target>/bin/opencode --version` smoke test。

### 20.2 SDK 构建

SDK 构建链：

```text
HTTP API Schema
    │
    ▼
OpenAPI
    │
    ▼
Hey API
    │
    ▼
SDK Generated Types
    │
    ▼
App / Desktop / External SDK Consumer
```

### 20.3 Desktop 发布

Desktop 使用：

- Electron；
- electron-vite；
- electron-builder；
- electron-store；
- electron-log；
- electron-updater。

已确认脚本包括：

```text
build
package
package:mac
package:win
package:linux
```

完整 GitHub Release、自动更新服务器和二进制上传链路尚未逐文件完整核对，因此不作为本报告的已确认实现细节。

## 二十一、完整调用链：用户输入到模型响应

### 21.1 CLI `run`

```text
用户输入
    │
    ▼
packages/opencode/src/cli/cmd/run.ts
    │
    ▼
创建或加载 Session
    │
    ▼
订阅 SDK Event Stream
    │
    ▼
调用 Session Prompt API
    │
    ▼
Server HTTP Handler
    │
    ▼
SessionPrompt.prompt
    │
    ▼
createUserMessage
    │
    ▼
SessionPrompt.loop
    │
    ▼
SessionRunState.ensureRunning
    │
    ▼
runLoop
    │
    ▼
SessionProcessor.process
    │
    ▼
SessionLLM.stream
    │
    ├── Native @opencode-ai/llm
    └── AI SDK streamText
    │
    ▼
LLMEvent
    │
    ▼
SessionProcessor.handleEvent
    │
    ▼
更新 Message / Part / Session
    │
    ▼
发布 Bus Event
    │
    ▼
SSE Stream
    │
    ▼
run.ts loop
    │
    ├── 输出文本
    ├── 输出 reasoning
    ├── 显示工具结果
    ├── 显示错误
    └── 处理权限请求
```

### 21.2 Web App

```text
App Prompt Input
    │
    ▼
构造 Text/File/Agent/Image Parts
    │
    ▼
SDK Session Prompt
    │
    ▼
Server Session Handler
    │
    ▼
SessionPrompt.prompt
    │
    ▼
Agent Loop
    │
    ▼
模型流
    │
    ▼
Session / Part / Event 更新
    │
    ▼
SSE / Server Sync
    │
    ▼
SolidJS Store
    │
    ▼
Session UI 重渲染
```

### 21.3 TUI

```text
OpenTUI Prompt
    │
    ▼
TUI Prompt submit
    │
    ▼
SDK client.session.prompt
    │
    ▼
Server
    │
    ▼
Agent Loop
    │
    ▼
事件流
    │
    ▼
TUI Sync Store
    │
    ▼
Session Route
    │
    ├── Text
    ├── Reasoning
    ├── Tool
    ├── Permission
    └── Question
```

## 二十二、完整调用链：模型调用到工具执行

```text
模型返回 Tool Call
    │
    ▼
AI SDK / Native LLM Stream
    │
    ▼
LLMEvent(tool-call)
    │
    ▼
SessionProcessor.handleEvent
    │
    ▼
创建/更新 Tool Part
    │
    ▼
Tool Runtime 解码参数
    │
    ├── 参数无效：InvalidArgumentsError
    │
    ▼
调用 Tool.execute
    │
    ▼
工具内部 ctx.ask
    │
    ▼
Permission.evaluate
    │
    ├── deny：DeniedError
    │
    ├── ask：permission.asked → 等待 Deferred → 用户回复
    │
    └── allow
    │
    ▼
执行文件 / Shell / Search / MCP
    │
    ▼
工具 metadata 更新
    │
    ▼
输出截断和附件处理
    │
    ▼
Tool Result
    │
    ▼
更新 Tool Part 为 completed/error
    │
    ▼
将 Tool Call + Tool Result 写入模型历史
    │
    ▼
下一轮模型调用
```

## 二十三、复刻项目的 MVP 范围

第一阶段建议只实现以下闭环：

```text
CLI
  → Session
  → Message/Part SQLite
  → 一个 Provider
  → Agent Loop
  → read/write/shell
  → Permission
  → SSE
  → CLI 输出
```

MVP 必须实现：

1. CLI 启动和工作目录；
2. Session、User Message、Assistant Message、Tool Part；
3. SQLite 持久化；
4. 一个 Provider 抽象；
5. 单 Agent Loop；
6. `read`、`write`、`shell`；
7. `allow`、`ask`、`deny` 权限；
8. `once`、`always`、`reject` 回复；
9. text delta、tool call、tool result、finish、error 流事件；
10. Session create/get/messages/prompt；
11. Event SSE；
12. Permission reply。

## 二十四、可以后续实现的功能

### 第二阶段

- 完整 TUI；
- Web App；
- SDK 自动生成；
- Agent 配置文件；
- 多 Agent；
- Session fork；
- Session children；
- Todo；
- Question；
- LSP diagnostics；
- 文件 Diff；
- Git 状态。

### 第三阶段

- MCP Local；
- MCP Remote；
- OAuth；
- MCP Resources；
- MCP Prompts；
- Plugin Tool；
- Plugin Hook；
- Provider OAuth；
- Provider catalog；
- 多 Provider fallback；
- Model variants；
- small model。

### 第四阶段

- Compaction；
- Revert；
- Snapshot；
- Workspace；
- Git worktree；
- Event replay；
- Sync projection；
- Share；
- Enterprise；
- Desktop；
- 自动更新；
- ACP；
- Slack 集成。

## 二十五、推荐实现顺序

1. 定义 `Session`、`Message`、`Part`、`ToolCall`、`PermissionRequest`、`Event` 数据模型。
2. 实现 SQLite、Session CRUD、Message CRUD、Part CRUD。
3. 实现一个 Provider 的文本流和工具调用流。
4. 实现单 Agent Loop。
5. 实现统一工具框架、Schema 校验、输出截断和 abort。
6. 实现 allow/deny/ask、once/always/reject 权限。
7. 实现 Session HTTP API、Event SSE、Permission reply。
8. 实现 CLI 输出，再实现 TUI。
9. 实现 Read、Write、Edit、Shell、Glob、Grep 和 Git Diff。
10. 接入 MCP 和 Plugin。
11. 生成 SDK 并实现 Web App。
12. 最后实现 Desktop、sidecar、自动更新和发布。

## 二十六、复刻过程中最容易出错的地方

1. 把 Agent Loop 写进 CLI，导致 TUI、Web 和 SDK 无法复用。
2. 把消息历史当成字符串数组，无法支持 Tool、Part、Compaction、Token 和 UI 状态。
3. 执行一次工具后直接结束，没有继续下一轮模型调用。
4. 权限只做 UI，不在运行时通过 Deferred 阻塞工具执行。
5. 路径边界检查不完整，导致项目目录、worktree、外部目录和符号链接处理错误。
6. Shell 输出无限增长，造成内存和上下文问题。
7. 流式事件和数据库状态不一致，尤其是 abort、错误和权限拒绝场景。
8. AI SDK 和 Native LLM 两条路径没有统一内部事件模型。
9. 只在 TypeScript 类型层校验工具参数，没有对模型输入做运行时 Schema decode。
10. Compaction 直接删除历史消息，破坏回放、分享、调试和 Revert。
11. 把 MCP 当成普通 HTTP API，遗漏 Stdio、SSE、OAuth、Resources、Prompts 和重连。
12. Server API 修改后忘记重新生成 SDK。
13. 从仓库根目录运行测试。
14. 混淆实时 Bus Event 和持久化 Sync Event。
15. 在核心运行时稳定前过早实现 Desktop。

## 二十七、已确认、推断和待确认内容

### 27.1 已通过源码确认的事实

- 项目是 Bun/Turbo/TypeScript Monorepo。
- `packages/opencode` 是核心运行时和 CLI。
- Session Prompt、Run State、Processor、LLM 共同组成 Agent Loop。
- Provider 支持 AI SDK 和 Native LLM 路径。
- `@opencode-ai/llm` 使用 Protocol、Endpoint、Auth、Framing。
- Message 和 Part 使用 SQLite/Drizzle 持久化。
- 工具拥有 Schema、execute、metadata、permission ask。
- 文件修改工具会生成 Diff 并请求 `edit` 权限。
- Shell 使用 tree-sitter 解析命令并进行权限分类。
- MCP 支持 Local Stdio 和 Remote Streamable HTTP/SSE。
- MCP 支持 OAuth。
- Permission 使用 allow/ask/deny 和 once/always/reject。
- Server 使用 Effect HttpApi。
- SDK 使用 OpenAPI 和 Hey API 生成。
- App 使用 SolidJS、SDK、Server Sync 和事件流。
- Desktop 使用 Electron IPC 和 preload API。
- 根目录测试命令明确被禁止。
- SDK 和核心包都有独立的 typecheck/build/test 命令。

### 27.2 基于代码的架构推断

- OpenCode 的设计目标是让 CLI、TUI、App、Desktop、SDK 共享同一个 Session Runtime。
- Native LLM 路径用于集中管理不同 Provider 的适配逻辑。
- Tool Part 和 Permission Event 是 UI、模型和运行时之间的公共协议。
- Event Registry 用于自动生成 API/SSE Schema，减少手工同步。
- App 和 TUI 更像 Server 的不同客户端，而不是分别实现 Agent。
- SQLite Sync Event 体系面向 workspace、多实例和可回放状态。
- Git Service 主要是运行时和 UI 基础服务，模型的直接 Git 操作主要通过 Shell 或专门业务流程完成。
- Desktop 更像 App/Server 的宿主和 sidecar 管理器，而不是重新实现核心 Agent。

### 27.3 仍需进一步确认的内容

以下内容尚未逐文件完整核对，不能直接作为确定实现细节：

1. Desktop 完整 Main → sidecar → preload → renderer 启动链。
2. App Server Sync 的完整 SSE 重连、事件去重和恢复逻辑。
3. Snapshot 的全部实现和恢复机制。
4. Git worktree、revert 和 patch 回滚的完整调用链。
5. MCP OAuth Token 的最终存储位置和加密细节。
6. 完整 Provider OAuth 交互流程。
7. GitHub Release、发布渠道和二进制上传流程。
8. Electron 自动更新服务端和发布频道的完整逻辑。
9. Console、Enterprise、Slack 与核心 Session Runtime 的全部集成点。
10. 完整 ACP Agent Client Protocol 调用链。
11. 所有配置文件搜索路径及优先级的完整排序。
12. 旧 JSON Storage 与当前 SQLite Storage 的全部边界。
13. 所有 v2 API 与旧 API 的长期兼容策略。

## 二十八、最终建议

如果目标是开发一个“类似 OpenCode”的 AI 编程助手，第一版应优先保证以下闭环稳定：

```text
用户输入
    → 模型
    → 工具调用
    → 权限确认
    → 工具结果
    → 下一轮模型
    → 最终回复
```

推荐的扩展顺序：

```text
Read / Write / Shell
    → Edit / Glob / Grep
    → Git / Diff
    → TUI
    → HTTP API
    → SDK
    → Web App
    → MCP
    → Plugin
    → Desktop
    → Workspace / Sync / Share
```

---

## 结论

当前分析报告已经完成。源码、项目配置和构建命令均以当前工作区实际内容为依据；本次没有修改源码，也没有触碰工作区中原有的文档删除、修改和新增内容。
