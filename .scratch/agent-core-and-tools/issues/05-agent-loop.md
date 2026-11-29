# Implement the Effect Agent turn loop

Status: ready-for-agent
Type: task
Blocked by: 01, 02, 03, 04
Spec: ../spec.md

## Goal

Connect user messages, the streaming Provider, Session history, tool execution, normalized events, and stop-reason handling into one real multi-round Agent turn.

## Scope

- Expose the Agent Effect event stream as the highest-level test seam.
- Append and save the user message before requesting the model.
- Stream text deltas as normalized events without writing directly to stdout.
- Append each complete assistant response content before processing its stop reason.
- Extract typed `tool_use` blocks, emit tool-call events, execute calls serially, emit result events, and append all tool results in one user message.
- Continue requesting the model after tool results until the turn ends.
- Implement the agreed semantics for `end_turn`, `stop_sequence`, `tool_use`, `max_tokens`, `refusal`, `pause_turn`, context-window exhaustion, null/unknown reasons, Provider failures, and loop limits.
- Propagate cancellation to the Provider and preserve already-saved Session history.
- Do not create fake model responses or hide Provider/Session failures.

## Acceptance criteria

- Text-only turns complete with text events and saved history.
- One and multiple tool calls produce matching tool_result blocks and continue to a later model response.
- Full assistant content is persisted, not just text.
- Tool errors are returned to the model as `is_error` results; Agent/infrastructure errors fail the stream.
- Each stop reason has the specified behavior and is observable through events or typed errors.
- The loop cannot exceed configured max steps.
- A fake Provider can drive all scenarios without network access.

## Testing

Use Effect stream collection at the Agent seam with real typed Anthropic Message fixtures, fake Provider, temporary SessionStore, deterministic permissions, and silent logger.

## Comments
