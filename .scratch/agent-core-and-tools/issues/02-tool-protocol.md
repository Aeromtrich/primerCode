# Define strict tool protocol and structured failures

Status: resolved
Type: task
Blocked by: 01
Spec: ../spec.md

## Goal

Make the model-facing tool registry and execution boundary strict, explicit, and safe for malformed streamed tool inputs.

## Scope

- Use Effect Schema to decode each tool input from `unknown`.
- Reject unknown fields, missing required fields, wrong types, and invalid integer ranges before executing a tool.
- Define a structured `ToolExecutionResult` and model-readable error serialization that preserves `is_error` semantics.
- Keep `search_code` behavior and its existing output/path limits.
- Split directory listing into `list_directory` while retaining the existing capability.
- Rename the public command tool to `run_command`; remove `run_shell` from schemas, prompts, and dispatch.
- Add strict JSON schema declarations to the Anthropic tool definitions and retain eager input streaming with local validation.
- Keep tool execution serial and injectable from the Agent.

## Acceptance criteria

- The public registry contains exactly `read_file`, `list_directory`, `search_code`, `write_file`, and `run_command`.
- No `run_shell` alias is exposed to the model.
- Malformed or extra-field inputs return structured tool errors and do not execute side effects.
- Unknown tool names return structured errors.
- Existing search behavior remains compatible.
- Focused tool protocol tests and typecheck pass.

## Testing

Use the public `executeTool` boundary with temporary roots, silent logs, and deterministic permissions. Assert output/error behavior, not schema implementation details.

## Comments

## Answer

Implemented the strict tool protocol and merged it at `74fb8eb`: the public registry now exposes `read_file`, `list_directory`, `search_code`, `write_file`, and `run_command`; Effect Schema validation rejects malformed or extra-field inputs before execution; structured tool errors preserve `is_error`; and Anthropic tool definitions include strict JSON schemas with eager-streaming local validation.

Verification: `bun run typecheck` passed; `bun test` passed with 13 tests and 0 failures; `bun run build` bundled 526 modules successfully.
