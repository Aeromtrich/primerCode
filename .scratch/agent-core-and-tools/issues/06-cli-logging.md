# Integrate Agent events with CLI and operational logging

Status: ready-for-agent
Type: task
Blocked by: 05
Spec: ../spec.md

## Goal

Keep the current CLI workflow while moving presentation and cancellation handling to the normalized Agent event boundary.

## Scope

- Consume Agent events in the CLI and render text deltas, tool status, tool-result summaries, pause, cancellation, and errors.
- Remove direct terminal writes from the Agent core.
- Preserve `/help`, `/history`, `/new`, `/retry`, `/exit`, session loading, and existing error recovery behavior.
- Preserve SIGINT cancellation and ensure the running Provider/command receives cancellation where supported.
- Keep JSONL Logger usage and add safe operational metadata for steps, stop reasons, tools, outcomes, durations where available, and error summaries.
- Do not log API keys, full file contents, full command output, or model thinking content.

## Acceptance criteria

- Existing CLI commands continue to work.
- Streaming text appears incrementally through the CLI event consumer.
- Tool status is visible without coupling Agent code to stdout.
- SIGINT cancels the active turn and leaves Session history saved.
- Logs contain useful metadata and omit sensitive/full-content fields.
- CLI smoke and typecheck pass.

## Testing

Prefer the Agent stream seam; add only a narrow CLI smoke check for event rendering and existing command behavior. Do not make terminal formatting the primary Agent test seam.

## Comments
