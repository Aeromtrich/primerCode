# Agent core and tools

Spec: [spec.md](./spec.md)

This map tracks the local ticket graph for the Agent core and project tools MVP. Tickets are implemented on one integration branch; `Blocked by` controls the frontier.

## Graph

- `01-agent-contracts.md`: Effect errors, normalized events, Provider interface, and injectable Agent dependencies. No blockers.
- `02-tool-protocol.md`: strict tool schemas, input decoding, structured tool failures, and the public tool registry. Blocked by 01.
- `03-file-tools.md`: `read_file`, `list_directory`, `write_file`, UTF-8 behavior, path and symlink boundaries. Blocked by 02.
- `04-command-permissions.md`: `run_command`, permission confirmation, dangerous-command marking, timeout, and command result shape. Blocked by 02.
- `05-agent-loop.md`: Effect Stream Agent turn, message history, tool_result round trips, multi-round loop, stop reasons, cancellation, and loop limits. Blocked by 01, 02, 03, 04.
- `06-cli-logging.md`: CLI event consumption, terminal rendering, cancellation wiring, and operational logging. Blocked by 05.
- `07-regression-tests.md`: high-level Agent seam tests, tool behavior tests, integration smoke verification, and final typecheck/test/build evidence. Blocked by 06.

## Frontier

The initial frontier is ticket 01. A ticket is available when its `Status:` is not `claimed` or `resolved` and every ticket in its `Blocked by:` line is `resolved`.

## Decisions-so-far

- Ticket 01 resolved at merge tip `b3e0821`; the Agent/Effect contracts and fake-provider seam are available to ticket 02. See [01-agent-contracts.md](./issues/01-agent-contracts.md).
- Ticket 02 resolved at merge tip `74fb8eb`; strict tool schemas, structured failures, and the five-tool public registry are available to tickets 03 and 04. See [02-tool-protocol.md](./issues/02-tool-protocol.md).
- Ticket 04 resolved at merge tip `c8f4a4d`; `run_command` now enforces shell confirmation, high-risk marking, bounded execution, filtered environment, and structured results. See [04-command-permissions.md](./issues/04-command-permissions.md).
- Ticket 03 resolved at merge tip `92f6409`; file tools enforce UTF-8, line-range, approval, path, regular-file, and symlink boundaries. See [03-file-tools.md](./issues/03-file-tools.md).
- Ticket 05 resolved at merge tip `7910c31`; the Agent now runs persisted, cancellable multi-round Effect turns with typed stop handling and tool-result round trips. See [05-agent-loop.md](./issues/05-agent-loop.md).
- Ticket 06 resolved at merge tip `21239c2`; the CLI consumes normalized Agent events and operational logs are safe JSONL. Verification passed for typecheck, tests, build, CLI help, and diff checks. See [06-cli-logging.md](./issues/06-cli-logging.md).
- Ticket 07 resolved at merge tip `1ad0edc`; Agent and tool regressions are covered and the full local verification pass succeeded. See [07-regression-tests.md](./issues/07-regression-tests.md).
- Code-review fixes resolved at `92b9c52`: SIGTERM→SIGKILL escalation, correct multibyte truncation detection, `read_file` truncation marker, sandbox disclosure (system prompt + tool description + permission detail), Effect `Predicate.isObject` replacing the custom helper, and removal of the stale duplicate spec. See the comments in [07-regression-tests.md](./issues/07-regression-tests.md).
