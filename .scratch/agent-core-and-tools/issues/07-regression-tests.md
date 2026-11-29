# Complete regression coverage and verification

Status: resolved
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

## Answer

Merged implementer commit `10c9c9323c403685b31cc892fa13ee2c11fcce81` from `worktree-agent-ad24c6ad8645363b5` into `agent-core-tools-integration` at merge tip `1ad0edcb350fb482a5ef7a620d31c9e253b80c45`. The implementation adds behavior-focused Agent seam coverage for streaming, persistence, serial and multi-round tool calls, stop reasons, typed failures, loop limits, cancellation, and safe operational logging. Tool regressions cover strict inputs, file and path boundaries, UTF-8, permissions, symlinks, command results, timeout and cancellation, truncation, working directory, environment filtering, and safe logs. Search results now use the canonical project root when formatting paths, avoiding macOS symlink-prefix leakage.

Verification on the merged tree passed with API credentials unset where requested:

- `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN bun test` — 59 passed, 0 failed, 211 assertions across 6 files.
- `bun run typecheck` — passed.
- `bun run build` — passed; bundled 526 modules to `dist/index.js`.
- `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN bun run src/index.ts --help` — passed and displayed CLI usage/help.
- `git diff --check` — passed after the integration and note updates.

## Comments

- Post-merge `code-review` (spec + standards axes) found four spec defects and one standards violation. Fixed in commit `92b9c52` on the integration branch:
  - US49: `spawnShell` now escalates SIGTERM to SIGKILL after a 500 ms grace period on both timeout and cancellation, so a process that traps SIGTERM cannot hang the turn.
  - US50: truncation detection compares decoded characters against the output budget instead of bytes against the raw chunk, so multibyte output is no longer falsely marked truncated.
  - US28/US50: `read_file` appends a `[output truncated …]` marker when the 120,000-character bound cuts content.
  - US52: the system prompt, `run_command` tool description, and shell permission detail all state that shell execution is not a sandbox and user approval is the control point.
  - Standards: the custom `isRecord` helper was replaced with `Predicate.isObject` from Effect (the installed Effect version exposes `isObject`, not `isRecord`).
  - The stale duplicate `docs/specs/agent-core-and-tools.md` was deleted; `.scratch/agent-core-and-tools/spec.md` is canonical.
  - Regression tests added for the SIGTERM-trap timeout escalation and multibyte output; verification passed (61 tests, typecheck, build, CLI help, `git diff --check`).
