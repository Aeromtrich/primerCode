import Anthropic from "@anthropic-ai/sdk"
import { Context, Effect, Stream } from "effect"
import { describe, expect, test } from "bun:test"
import { AgentService, type AgentDependencies, type AgentEvent } from "../src/agent"
import type { ModelProvider } from "../src/provider"

const response = {
  id: "msg_contracts",
  type: "message",
  role: "assistant",
  container: null,
  content: [{ type: "text", text: "Hello from the fake provider.", citations: null }],
  diagnostics: null,
  model: "claude-opus-5-5",
  stop_details: null,
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: {
    cache_creation: null,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    inference_geo: null,
    input_tokens: 1,
    output_tokens: 6,
    output_tokens_details: null,
    server_tool_use: null,
    service_tier: "standard",
    speed: "standard",
  },
} satisfies Anthropic.Message

describe("Agent contracts", () => {
  test("accepts a fake Provider without an Anthropic client", async () => {
    const provider: ModelProvider = {
      async stream(_messages, onText, _signal) {
        onText("Hello from the fake provider.")
        return response
      },
    }

    const text: string[] = []
    const result = await provider.stream([], (delta) => text.push(delta), new AbortController().signal)

    expect(text).toEqual(["Hello from the fake provider."])
    expect(result.stop_reason).toBe("end_turn")
  })

  test("exposes Agent events through an Effect Stream service", async () => {
    const events: AgentEvent[] = [
      { _tag: "StepStarted", step: 1 },
      { _tag: "TextDelta", text: "Hello" },
      { _tag: "Completed", stopReason: "end_turn" },
    ]
    const service = AgentService.of({
      turn: () => Stream.fromIterable(events),
      cancel: () => Effect.succeed(undefined),
    })
    const context = Context.make(AgentService, service)

    const collected = await Effect.runPromise(Stream.runCollect(Context.get(context, AgentService).turn("hello")))

    expect(collected).toEqual(events)
  })

  test("describes dependencies without coupling them to terminal output", () => {
    const provider: ModelProvider = {
      async stream() {
        return response
      },
    }
    const dependencies = {
      config: {
        root: "/tmp/project",
        dataDirectory: "/tmp/project/.primercode",
        model: "claude-opus-5-5",
        maxTokens: 1_000,
        maxSteps: 3,
        maxRetries: 1,
      },
      provider,
      store: { save: async () => {} },
      permissions: { confirm: async () => true },
      logger: {
        debug: async () => {},
        info: async () => {},
        warn: async () => {},
        error: async () => {},
      },
      session: {
        id: "session-contracts",
        root: "/tmp/project",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        messages: [],
      },
      executeTool: async () => ({ output: "ok", isError: false }),
    } satisfies AgentDependencies

    expect(dependencies.config.root).toBe("/tmp/project")
  })
})
