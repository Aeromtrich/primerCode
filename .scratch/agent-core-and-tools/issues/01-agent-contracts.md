# Establish Effect Agent contracts and Provider adapter

Status: ready-for-agent
Type: task
Blocked by: none
Spec: ../spec.md

## Goal

Create the small, typed boundary that lets the Agent orchestration use Effect without rewriting the existing Anthropic, Session, permission, logger, or filesystem adapters.

## Scope

- Add or refine tagged errors for model, Session, tool input, tool execution, permission, loop-limit, and invalid-stop-reason outcomes.
- Define normalized Agent events for text deltas, steps, tool calls, tool results, completion/pause/cancellation, and errors as needed by the CLI.
- Define a local `ModelProvider` interface around the existing streaming contract so a fake Provider can be injected in tests.
- Define the Agent dependency shape and the Effect service/stream boundary. Keep SDK-specific response types inside the Provider adapter where practical.
- Preserve the existing Claude Provider retry behavior and official SDK usage.
- Keep the existing configuration and Session types reusable; do not introduce a new persistence model.

## Acceptance criteria

- TypeScript strict mode passes without `any`.
- A fake Provider can implement the local interface without constructing an Anthropic client.
- Agent events do not require terminal/stdout types.
- Errors are distinguishable by stable tags and carry safe messages.
- The official Anthropic SDK remains the production model client.
- Focused typecheck/tests run before handoff.

## Testing

Test the public types through a minimal fake Provider and compile-time usage. Do not test Effect internals or concrete class layout.

## Comments
