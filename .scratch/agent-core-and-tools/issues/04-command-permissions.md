# Implement run_command and permission boundaries

Status: ready-for-agent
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
