# Complete regression coverage and verification

Status: ready-for-agent
Type: task
Blocked by: 06
Spec: ../spec.md

## Goal

Close the MVP with behavior-focused regression tests and reproducible verification evidence across the Agent, tools, CLI, and build.

## Scope

- Add Agent seam tests for text completion, streamed event ordering, single and multiple serial tool calls, multi-round continuation, full content persistence, all stop reasons, Provider/stream failures, cancellation, loop limit, and Session-save failure.
- Expand tool tests for strict input rejection, file semantics, directory listing, UTF-8, permissions, symlinks, command outputs, timeout, truncation, cwd, and environment filtering.
- Retain and verify existing storage and search tests.
- Ensure no test uses the real Anthropic API or relies on fabricated production fallbacks.
- Run focused tests after each relevant module, then full typecheck, test, and build commands.
- Record any remaining known limitations in the implementation handoff.

## Acceptance criteria

- The complete local suite passes with no API key or network requirement.
- TypeScript strict typecheck passes without `any`.
- Bun build succeeds.
- Tests assert external behavior and protocol shapes rather than private implementation details.
- The final report includes commands and honest results, including any skipped opt-in smoke test.

## Testing

This ticket is itself the final verification pass. Use the existing Bun test conventions with temporary directories, fake dependencies, and silent loggers.

## Comments
