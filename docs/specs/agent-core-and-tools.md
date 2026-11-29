## Problem Statement

作为 PrimerCode 用户，我需要一个真实可运行的 MVP 编程助手：输入用户消息后，助手能够构造会话历史、请求 Claude、流式展示文本、识别模型发出的工具调用、在权限边界内执行工具、把结构化工具结果回传给模型，并在需要时继续多轮，直到本轮 Agent turn 正常结束。

当前仓库已经有 CLI、Session、Claude Provider、权限服务和一组工具，但核心流程直接绑定具体 Provider 和 stdout，工具协议仍使用 `run_shell`，`read_file` 同时承担目录列举，工具输入运行时校验不完整，Shell 权限只覆盖启发式危险命令，写文件还会自动创建父目录。现有行为还缺少对 Agent 主循环、流式事件、stop reason、模型错误、工具错误回传和命令超时的系统测试。

本 spec 将这些已有能力收束成一个可测试、真实调用模型、保留现有 CLI/Session 能力的最小 Agent 运行时，并明确文件工具与 Shell 工具的边界。

## Solution

实现一个以 Effect 为编排边界的 Agent。

用户消息进入 Agent 后，Agent 将其追加到 Session 历史并保存；随后通过可注入的模型 Provider 请求 Claude Messages API。Provider 使用官方 Anthropic SDK 的 streaming API，逐步发出文本增量，同时在流结束后提供完整 Message 响应。Agent 保存完整 assistant content，不只保存可见文本。

当响应是普通文本或正常结束时，Agent 发出规范化事件供 CLI 展示。当响应包含 tool_use 时，Agent 按出现顺序串行校验并执行每个 Tool call，将每个结果组成同一个 user 消息中的 tool_result blocks，保存历史后再次请求模型。循环持续到模型正常结束、达到明确的循环上限，或出现需要终止本轮的模型/基础设施错误。

工具系统保留现有搜索能力，并提供以下职责清晰的工具：

- `read_file`：只读取项目根内的 UTF-8 普通文本文件，可按 1-based 闭区间读取行号。
- `list_directory`：保留原有目录列举能力，独立于 `read_file`。
- `search_code`：保留当前正则搜索、路径边界和输出限制。
- `write_file`：创建或覆盖项目根内的 UTF-8 文本文件；覆盖已有文件必须经过 edit 权限确认；父目录必须存在；符号链接目标不可写。
- `run_command`：在项目根执行 Shell 命令；每次调用都经过 shell 权限确认；危险命令标记为高风险并默认暂停等待确认；返回 stdout、stderr、退出码、超时状态和截断状态。

所有工具输入都从 `unknown` 开始，通过 Effect Schema 做运行时解码，并拒绝未知字段、缺失字段、错误类型和无效范围。工具失败不会伪造成功结果，而是生成结构化 tool_result，供模型决定下一步。模型请求失败、流解析失败、Session 保存失败、循环上限和无法处理的 stop reason 则终止当前 Agent turn，并由调用方展示错误。

## User Stories

1. As a coding assistant user, I want to enter a natural-language request, so that PrimerCode can start one Agent turn.
2. As a coding assistant user, I want my message to be saved before the first model request, so that a failed turn does not lose my request.
3. As a coding assistant user, I want the Agent to send the complete conversation history to Claude, so that the model can reason over previous turns and tool results.
4. As a coding assistant user, I want visible model text to appear incrementally, so that I can see progress during a long response.
5. As a coding assistant user, I want the final assistant response content saved in full, so that future turns preserve text and non-text content blocks.
6. As a coding assistant user, I want model tool calls to be recognized from typed `tool_use` blocks, so that prose resembling a command is never executed as a tool.
7. As a coding assistant user, I want tool calls to run in their model-provided order, so that sequential reads, edits, and verification commands have predictable effects.
8. As a coding assistant user, I want every tool call to produce a matching `tool_result`, so that Claude can continue after success or recover after a tool error.
9. As a coding assistant user, I want all tool results from one assistant response returned in one user message, so that multiple calls preserve the Messages API protocol.
10. As a coding assistant user, I want the Agent to continue after a successful tool call, so that the model can inspect the result and make the next decision.
11. As a coding assistant user, I want the Agent to stop at a configurable maximum number of steps, so that an accidental model/tool loop cannot run forever.
12. As a coding assistant user, I want `end_turn` to finish the current Agent turn, so that a completed model response is not unnecessarily repeated.
13. As a coding assistant user, I want `stop_sequence` to finish the current Agent turn, so that an intentional stop is treated as normal completion.
14. As a coding assistant user, I want `tool_use` to continue the loop only when valid tool calls are present, so that malformed model responses fail clearly.
15. As a coding assistant user, I want `max_tokens` to be reported as truncation, so that the assistant never claims a task completed when its response was cut off.
16. As a coding assistant user, I want `refusal` to be reported as a model error with its available explanation, so that a refusal is not mistaken for successful completion.
17. As a coding assistant user, I want `pause_turn` to be exposed as a recoverable pause event, so that the MVP does not silently invent a continuation policy.
18. As a coding assistant user, I want context-window exhaustion and unknown stop reasons to fail explicitly, so that the session is not corrupted by guessed state.
19. As a coding assistant user, I want transient Provider failures to retain the existing retry behavior, so that temporary connection, rate-limit, and server failures can recover without duplicating visible output.
20. As a coding assistant user, I want non-retryable Provider failures to stop the turn, so that invalid requests and authentication failures are not hidden behind fake responses.
21. As a coding assistant user, I want to cancel a running turn, so that a long model request or command can be interrupted through the existing CLI signal path.
22. As a coding assistant user, I want an Agent event stream independent of terminal output, so that future UI or API consumers can reuse the same loop.
23. As a coding assistant user, I want text, tool status, pause, completion, cancellation, and error events to have stable meanings, so that a caller can render them without depending on Anthropic SDK event types.
24. As a test author, I want to inject a fake Provider, so that Agent behavior can be tested without an API key, network access, or fabricated production responses.
25. As a test author, I want to inject permissions, storage, logging, and tools, so that each Agent scenario can control its side effects.
26. As a coding assistant user, I want `read_file` to read only UTF-8 text files, so that binary or invalidly encoded content is never silently corrupted.
27. As a coding assistant user, I want `read_file` to accept 1-based inclusive line ranges, so that model references match the line numbers shown in output.
28. As a coding assistant user, I want omitted read ranges to return a bounded default view, so that large files do not overwhelm the model context.
29. As a coding assistant user, I want missing files to return a structured `file_not_found` error, so that Claude can choose whether to create or inspect another path.
30. As a coding assistant user, I want directory targets passed to `read_file` to return a structured error, so that file reading and directory browsing have unambiguous contracts.
31. As a coding assistant user, I want `list_directory` to preserve directory browsing, so that narrowing `read_file` does not remove an existing capability.
32. As a coding assistant user, I want file paths to remain inside the configured Project root, so that model-provided paths cannot access unrelated locations.
33. As a coding assistant user, I want symlink paths that resolve outside the Project root to be rejected, so that lexical path checks cannot be bypassed.
34. As a coding assistant user, I want writable symlink targets rejected even when they point inside the Project root, so that writes operate only on ordinary files.
35. As a coding assistant user, I want `write_file` to reject a missing parent directory, so that one file operation cannot implicitly create an unreviewed directory tree.
36. As a coding assistant user, I want new file creation to require edit permission, so that model-requested state changes are visible and controllable.
37. As a coding assistant user, I want overwriting an existing file to require edit permission, so that an existing file is never silently replaced.
38. As a coding assistant user, I want a missing permission confirmer to deny edits, so that non-interactive callers fail closed.
39. As a coding assistant user, I want `search_code` to retain its current path and output limits, so that existing search workflows continue to work.
40. As a coding assistant user, I want unknown tool input fields rejected, so that a model cannot accidentally rely on ignored parameters.
41. As a coding assistant user, I want invalid line ranges, result limits, and timeout values rejected before execution, so that malformed inputs do not produce ambiguous behavior.
42. As a coding assistant user, I want every `run_command` call to request shell permission, so that ordinary commands cannot mutate state without an explicit decision.
43. As a coding assistant user, I want high-risk commands clearly marked, so that I can distinguish destructive, networked, publishing, privilege-changing, or high-impact operations before approving them.
44. As a coding assistant user, I want dangerous commands to pause for confirmation rather than silently execute, so that I retain control over risky operations.
45. As a coding assistant user, I want a missing shell confirmer to deny commands, so that headless execution fails closed.
46. As a coding assistant user, I want command execution to use the Project root as its working directory, so that relative commands operate on the intended project.
47. As a coding assistant user, I want command output to preserve stdout and stderr separately, so that diagnostics retain their meaning.
48. As a coding assistant user, I want the command exit code returned, so that Claude can distinguish success from a failed verification command.
49. As a coding assistant user, I want command timeouts enforced and reported, so that a hanging process cannot block the Agent indefinitely.
50. As a coding assistant user, I want command output bounded and marked when truncated, so that large output does not exhaust the conversation context.
51. As a coding assistant user, I want sensitive environment variables excluded from child commands, so that API keys and credential-like values are not intentionally passed to the Shell tool.
52. As a coding assistant user, I want the system to state that Shell execution is not a complete sandbox, so that permission prompts are not mistaken for OS-level isolation.
53. As an operator, I want logs to record Agent steps, stop reasons, tool names, durations or outcomes, and error summaries, so that failures can be diagnosed.
54. As an operator, I do not want API keys, full file contents, full command output, or model thinking content in ordinary logs, so that basic logs do not become a secret or data dump.
55. As a maintainer, I want the existing CLI, SessionStore, PermissionService, Logger, and search behavior preserved, so that the MVP remains incrementally adoptable.
56. As a maintainer, I want the model integration to use the official Anthropic SDK, so that streaming and tool protocol behavior follows the supported API.
57. As a maintainer, I want the Agent to depend on a local Provider interface, so that a second Provider or a fake test implementation does not require changing the loop.
58. As a maintainer, I want Effect restricted to orchestration, typed errors, cancellation, streams, and dependency injection, so that unrelated modules are not rewritten.
59. As a maintainer, I want the sole high-level test seam to be the Agent Effect event stream, so that tests cover user-visible behavior with few cross-module seams.
60. As a maintainer, I want the public tool name to be `run_command`, so that the model protocol has one stable name and no `run_shell` alias to maintain.

## Implementation Decisions

- The Agent remains the owner of the Agent turn, Session history mutation, step limit, stop reason handling, tool dispatch, tool-result message construction, and event emission.
- The Agent exposes an Effect Stream of normalized events. The CLI consumes that stream and is responsible for terminal rendering; the Agent does not write directly to stdout.
- The primary high-level seam is the Agent event stream. Provider, storage, permissions, logger, and tool execution are injected dependencies.
- The model boundary uses the official `@anthropic-ai/sdk` Messages streaming API. A local Provider interface is the only dependency the Agent loop requires; the concrete Claude adapter retains SDK-specific types and retry behavior.
- Each model response appends the complete `response.content` as one assistant message before stop-reason handling. Tool results are appended as one user message containing all corresponding `tool_result` blocks.
- Tool calls are executed serially in response order. Parallel execution is explicitly out of scope for this MVP.
- The supported stop-reason contract is: `end_turn` and `stop_sequence` complete; `tool_use` requires at least one valid tool call and continues; `max_tokens`, `refusal`, context-window exhaustion, unknown reasons, and model/provider failures terminate with explicit typed errors; `pause_turn` emits a pause result and returns without inventing a continuation.
- Effect tagged errors distinguish model failures, Session failures, tool input failures, tool execution failures, permission denial, loop-limit exhaustion, and invalid stop reasons. Tool failures are converted to structured model-readable results; Agent and infrastructure failures fail the Effect stream.
- Effect Schema is used to decode every tool input from `unknown`. Tool definitions also declare strict JSON schemas and reject unknown fields at runtime.
- The model-facing tool set contains `read_file`, `list_directory`, `search_code`, `write_file`, and `run_command`. `run_shell` is removed from the public schema, prompt, and dispatch contract.
- `read_file` is a UTF-8 regular-file reader with bounded, 1-based inclusive line ranges. Directory listing is a separate `list_directory` capability.
- `write_file` accepts complete UTF-8 text, requires an existing parent directory, rejects directories and symlink targets, checks canonical paths against the Project root, and asks for edit permission before creating or replacing a file.
- `run_command` executes through the existing `/bin/sh -c` adapter with the Project root as cwd, a bounded timeout, separated stdout/stderr, exit code, timeout state, and output truncation state. Every invocation asks for shell permission; the current dangerous-command heuristic supplies a high-risk label but is not treated as a complete sandbox.
- Missing permission callbacks fail closed. The existing session-scoped `always` decision remains an MVP convenience and is not upgraded into a path- or command-pattern policy in this spec.
- Existing Session storage and CLI commands remain in place. No database, HTTP API, MCP, TUI, context compaction, concurrent tools, or multi-Provider routing is introduced.
- Basic logs record operational metadata only: step, stop reason, tool name, outcome, timing where available, and error summary. Full contents and thinking are not logged.

## Testing Decisions

- Tests assert externally observable behavior and protocol messages, not private helper structure, regex implementation details, or Effect internals.
- The Agent Effect event stream is the only new high-level integration seam. Each test injects a fake Provider with real typed Anthropic Message values, a temporary SessionStore, deterministic permission responses, and a silent Logger.
- The Agent seam tests at minimum: text-only completion; streamed text event ordering; one tool call; multiple serial tool calls; tool result message shape; multi-round continuation; full assistant content persistence; `end_turn`; `stop_sequence`; `max_tokens`; refusal; pause; missing stop reason; loop limit; Provider failure; stream/provider failure after partial text; cancellation; and session-save failure.
- Tool behavior is tested through the existing public `executeTool` boundary. Tests cover successful text reads, line ranges, missing files, directory rejection, invalid UTF-8, unknown fields, invalid ranges, directory listing, search compatibility, new file creation, overwrite confirmation, rejected permission, missing parent directory, external symlink rejection, and internal symlink write rejection.
- Shell behavior is tested through `executeTool` using temporary project roots and deterministic permission services. Tests cover ordinary command approval, high-risk command rejection, no confirmer rejection, separated stdout/stderr, non-zero exit codes, timeout, output truncation metadata, working-directory behavior, and sensitive environment filtering.
- Existing storage tests remain as prior art for temporary-directory setup, persistence, latest-session selection, and cleanup. Existing tool tests remain the prior art for path boundaries, file operations, permission decisions, and dangerous shell rejection.
- No local test invokes the real Anthropic API. Real API/CLI smoke verification is opt-in and requires configured credentials; production code must never use fake model responses as a fallback.
- After each independent module, run the narrow relevant Bun test or type check before moving to the next module. Finish with full typecheck, test, and build commands.

## Out of Scope

- Replacing the manual loop with Anthropic Tool Runner or the Claude Agent SDK.
- Managed Agents, server-hosted tools, MCP, web search, code execution, browser/computer tools, or external tool plugins.
- Parallel tool execution, tool scheduling, background tasks, or tool call retries.
- Full OS sandboxing, containers, seccomp, command allowlists, AST parsing, or a security guarantee based on regex heuristics.
- Fine-grained permission rules by path, command pattern, project, role, or persisted policy files.
- Automatic parent-directory creation or a separate directory-creation mutation tool.
- Binary file reads/writes, patch/diff editing, partial file updates, file uploads, or large-file chunking.
- Context compaction, context editing, prompt caching, message threads, memory, or automatic history summarization.
- Multi-Provider selection, Provider configuration UI, HTTP/API server, TUI, or a new persistence backend.
- Reworking unrelated Session ID validation, CLI command semantics, or existing search limits unless a test exposes a direct regression from this feature.
- Logging full model reasoning, full source contents, complete command output, credentials, or API request secrets.

## Further Notes

- The current repository already has most of the requested MVP pieces. The implementation should be an incremental adaptation around existing boundaries, not a rewrite.
- The deliberate `read_file`/`list_directory` split resolves a contract conflict: `read_file` becomes predictable for model calls while existing directory browsing remains available under its own name.
- `run_command` is the only public command tool name. Existing `run_shell` callers are not preserved as a protocol alias because the agreed MVP contract has one name.
- The Project root is a path boundary, not a complete security sandbox. Shell commands can still express behavior that a simple heuristic does not recognize; the permission decision is the MVP control point.
- The Effect dependency is intentionally kept at the Agent orchestration boundary. The Anthropic adapter, filesystem, subprocess, SessionStore, PermissionService, and Logger remain replaceable adapters.
- This specification is ready for implementation after the seam confirmation recorded during drafting.
