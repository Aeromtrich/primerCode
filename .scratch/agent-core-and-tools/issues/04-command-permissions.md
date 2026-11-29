# Implement run_command and permission boundaries

Status: resolved
Type: task
Blocked by: 02
Spec: ../spec.md

## Goal

Make command execution explicit, observable, and fail-closed while preserving the current project-root subprocess adapter.

## Scope

- Expose only `run_command` through the tool registry.
- Require shell permission confirmation for every command, including ordinary commands.
- Mark commands matched by the existing dangerous-command heuristic as high risk and include that status in the confirmation detail; do not present the heuristic as a sandbox.
- Deny execution when the confirmer is absent or rejects the request.
- Keep `/bin/sh -c` and the project root as cwd.
- Return stdout, stderr, exit code, timeout status, and output truncation status separately in the tool result.
- Enforce a positive timeout capped at 120000ms.
- Preserve sensitive environment filtering.
- Log operational metadata without logging complete command output or secrets.

## Acceptance criteria

- Ordinary commands cannot bypass confirmation.
- Dangerous commands pause for explicit confirmation and never run after rejection.
- No confirmer fails closed.
- Successful, non-zero, spawn-error, timeout, and truncated-output cases are structured and distinguishable.
- Working directory and environment filtering remain correct.
- Focused command/permission tests and typecheck pass.

## Testing

Use temporary roots and deterministic permission services. Assert stdout/stderr separation, exit codes, timeout state, output limits, cwd, rejection, and environment filtering through `executeTool`.

## Comments

## Answer

Implemented in merge `c8f4a4d` from `39437887617d138f6e657d4afd0f0dc4ef361813`.

- Added the strict `run_command` tool with shell confirmation for every command, `HIGH-RISK` marking from the existing heuristic, fail-closed rejection when confirmation is absent or denied, `/bin/sh -c` execution from the project root, sensitive environment filtering, a positive timeout capped at 120000ms, and bounded output.
- Returned stdout, stderr, exit code, timeout, truncation, and execution failures as separate structured fields; operational logs include outcome metadata without command contents or output.
- Added focused coverage for permission boundaries, command outcomes, timeout and truncation behavior, cwd, environment filtering, logging, input validation, and spawn errors.

Verification passed: `bun run typecheck`; `bun test` (25 passed, 0 failed); `bun run build`.
