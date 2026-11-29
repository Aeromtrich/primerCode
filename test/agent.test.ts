import Anthropic from "@anthropic-ai/sdk"
import { Effect, Stream } from "effect"
import { describe, expect, test } from "bun:test"
import { Agent, type AgentDependencies, type AgentEvent } from "../src/agent"
import { InvalidStopReason, LoopLimitExceeded, ModelError, SessionError } from "../src/errors"
import type { Config } from "../src/config"
import type { Logger } from "../src/logger"
import type { ModelProvider } from "../src/provider"
import type { SessionFile } from "../src/storage"

const logger: Logger = {
  debug: async () => {},
  info: async () => {},
  warn: async () => {},
  error: async () => {},
}

describe("Agent turn", () => {
  test("saves the user request and complete assistant content while streaming text events", async () => {
    const response = message([{ type: "text", text: "Hello", citations: null }], "end_turn")
    const session = createSession()
    const savedMessages: Anthropic.MessageParam[][] = []
    const provider: ModelProvider = {
      async stream(_messages, onText) {
        onText("Hel")
        onText("lo")
        return response
      },
    }
    const dependencies = createDependencies(session, provider, async () => {
      return { output: "unused", isError: false }
    }, async (saved) => {
      savedMessages.push(saved.messages.map((entry) => ({ ...entry })))
    })
    const agent = new Agent(dependencies)

    const events = await collect(agent.turn("hello"))

    expect(events).toEqual<AgentEvent[]>([
      { _tag: "StepStarted", step: 1 },
      { _tag: "TextDelta", text: "Hel" },
      { _tag: "TextDelta", text: "lo" },
      { _tag: "Completed", stopReason: "end_turn" },
    ])
    expect(session.messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: response.content },
    ])
    expect(savedMessages).toHaveLength(2)
    expect(savedMessages[0]).toEqual([{ role: "user", content: "hello" }])
    expect(savedMessages[1]).toEqual(session.messages)
  })

  test("completes a single typed tool call before continuing", async () => {
    const toolResponse = message([
      { type: "tool_use", id: "tool-single", name: "read_file", input: { path: "one.txt" }, caller: { type: "direct" } },
    ], "tool_use")
    const finalResponse = message([{ type: "text", text: "Read one file.", citations: null }], "end_turn")
    const requests: Anthropic.MessageParam[][] = []
    const session = createSession()
    const provider: ModelProvider = {
      async stream(messages, onText) {
        requests.push(messages.map((entry) => ({ ...entry })))
        const response = requests.length === 1 ? toolResponse : finalResponse
        for (const block of response.content) {
          if (block.type === "text") onText(block.text)
        }
        return response
      },
    }
    const agent = new Agent(createDependencies(session, provider, async (name, input) => {
      expect(name).toBe("read_file")
      expect(input).toEqual({ path: "one.txt" })
      return { output: "one", isError: false }
    }))

    const events = await collect(agent.turn("read one"))

    expect(events).toEqual<AgentEvent[]>([
      { _tag: "StepStarted", step: 1 },
      { _tag: "ToolCall", id: "tool-single", name: "read_file", input: { path: "one.txt" } },
      { _tag: "ToolResult", id: "tool-single", name: "read_file", output: "one", isError: false },
      { _tag: "StepStarted", step: 2 },
      { _tag: "TextDelta", text: "Read one file." },
      { _tag: "Completed", stopReason: "end_turn" },
    ])
    expect(requests[1]?.[2]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool-single", content: "one" }],
    })
  })

  test("executes tool calls serially and sends all results in one user message", async () => {
    const firstResponse = message(
      [
        { type: "text", text: "Inspecting files.", citations: null },
        { type: "tool_use", id: "tool-1", name: "read_file", input: { path: "one.txt" }, caller: { type: "direct" } },
        { type: "tool_use", id: "tool-2", name: "read_file", input: { path: "two.txt" }, caller: { type: "direct" } },
      ],
      "tool_use",
    )
    const finalResponse = message([{ type: "text", text: "Done.", citations: null }], "stop_sequence")
    const session = createSession()
    const requests: Anthropic.MessageParam[][] = []
    const executionOrder: string[] = []
    const provider: ModelProvider = {
      async stream(messages, onText) {
        requests.push(messages.map((entry) => ({ ...entry })))
        const response = requests.length === 1 ? firstResponse : finalResponse
        for (const block of response.content) {
          if (block.type === "text") onText(block.text)
        }
        return response
      },
    }
    const dependencies = createDependencies(
      session,
      provider,
      async (name, input) => {
        const path = readPath(input)
        executionOrder.push(`${name}:${path}`)
        return { output: `contents of ${path}`, isError: false }
      },
    )
    const agent = new Agent(dependencies)

    const events = await collect(agent.turn("inspect"))

    expect(executionOrder).toEqual(["read_file:one.txt", "read_file:two.txt"])
    expect(events).toEqual<AgentEvent[]>([
      { _tag: "StepStarted", step: 1 },
      { _tag: "TextDelta", text: "Inspecting files." },
      { _tag: "ToolCall", id: "tool-1", name: "read_file", input: { path: "one.txt" } },
      { _tag: "ToolResult", id: "tool-1", name: "read_file", output: "contents of one.txt", isError: false },
      { _tag: "ToolCall", id: "tool-2", name: "read_file", input: { path: "two.txt" } },
      { _tag: "ToolResult", id: "tool-2", name: "read_file", output: "contents of two.txt", isError: false },
      { _tag: "StepStarted", step: 2 },
      { _tag: "TextDelta", text: "Done." },
      { _tag: "Completed", stopReason: "stop_sequence" },
    ])
    expect(requests[1]?.[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tool-1", content: "contents of one.txt" },
        { type: "tool_result", tool_use_id: "tool-2", content: "contents of two.txt" },
      ],
    })
    expect(session.messages).toEqual([
      { role: "user", content: "inspect" },
      { role: "assistant", content: firstResponse.content },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tool-1", content: "contents of one.txt" },
          { type: "tool_result", tool_use_id: "tool-2", content: "contents of two.txt" },
        ],
      },
      { role: "assistant", content: finalResponse.content },
    ])
  })

  test("continues through multiple tool rounds before completing", async () => {
    const firstResponse = message([
      { type: "tool_use", id: "tool-round-1", name: "read_file", input: { path: "one.txt" }, caller: { type: "direct" } },
    ], "tool_use")
    const secondResponse = message([
      { type: "tool_use", id: "tool-round-2", name: "read_file", input: { path: "two.txt" }, caller: { type: "direct" } },
    ], "tool_use")
    const finalResponse = message([{ type: "text", text: "Both files read.", citations: null }], "stop_sequence")
    const requests: Anthropic.MessageParam[][] = []
    const executionOrder: string[] = []
    const session = createSession()
    const provider: ModelProvider = {
      async stream(messages, onText) {
        requests.push(messages.map((entry) => ({ ...entry })))
        const response = [firstResponse, secondResponse, finalResponse][requests.length - 1]
        if (response === undefined) throw new Error("unexpected provider request")
        for (const block of response.content) {
          if (block.type === "text") onText(block.text)
        }
        return response
      },
    }
    const agent = new Agent(createDependencies(session, provider, async (name, input) => {
      if (typeof input !== "object" || input === null || !("path" in input) || typeof input.path !== "string") {
        throw new Error("expected path input")
      }
      executionOrder.push(`${name}:${input.path}`)
      return { output: `contents of ${input.path}`, isError: false }
    }))

    const events = await collect(agent.turn("read both"))

    expect(executionOrder).toEqual(["read_file:one.txt", "read_file:two.txt"])
    expect(events.map((event) => event._tag)).toEqual([
      "StepStarted", "ToolCall", "ToolResult", "StepStarted", "ToolCall", "ToolResult", "StepStarted", "TextDelta", "Completed",
    ])
    expect(requests).toHaveLength(3)
    expect(requests[2]?.[4]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool-round-2", content: "contents of two.txt" }],
    })
  })

  test("does not execute text that merely mentions a tool", async () => {
    let executions = 0
    const response = message([{ type: "text", text: "Use read_file on the source next.", citations: null }], "end_turn")
    const agent = new Agent(createDependencies(createSession(), {
      async stream(_messages, onText) {
        onText("Use read_file on the source next.")
        return response
      },
    }, async () => {
      executions++
      return { output: "should not run", isError: false }
    }))

    await collect(agent.turn("what should I do?"))

    expect(executions).toBe(0)
  })

  test("pauses without inventing a continuation", async () => {
    const response = message([{ type: "text", text: "Waiting", citations: null }], "pause_turn")
    const session = createSession()
    let requests = 0
    const provider: ModelProvider = {
      async stream(_messages, onText) {
        requests++
        onText("Waiting")
        return response
      },
    }
    const agent = new Agent(createDependencies(session, provider, async () => ({ output: "unused", isError: false })))

    const events = await collect(agent.turn("pause"))

    expect(events).toEqual<AgentEvent[]>([
      { _tag: "StepStarted", step: 1 },
      { _tag: "TextDelta", text: "Waiting" },
      { _tag: "Paused", reason: "pause_turn" },
    ])
    expect(requests).toBe(1)
    expect(session.messages).toHaveLength(2)
  })

  test("reports max_tokens as a typed model failure after saving the response", async () => {
    const response = message([{ type: "text", text: "Truncated", citations: null }], "max_tokens")
    const session = createSession()
    const agent = new Agent(createDependencies(session, {
      async stream() {
        return response
      },
    }, async () => ({ output: "unused", isError: false })))

    const error = await failure(agent, "long request")

    expect(error).toBeInstanceOf(ModelError)
    expect((error as ModelError).message).toContain("max_tokens")
    expect(session.messages).toEqual([
      { role: "user", content: "long request" },
      { role: "assistant", content: response.content },
    ])
  })

  test("reports refusal explanation and context exhaustion as model failures", async () => {
    const refusal = {
      ...message([], "refusal"),
      stop_details: { type: "refusal", category: null, explanation: "I cannot help with that." },
    } satisfies Anthropic.Message
    const refusalSession = createSession()
    const refusalAgent = new Agent(createDependencies(refusalSession, {
      async stream() {
        return refusal
      },
    }, async () => ({ output: "unused", isError: false })))

    const refusalError = await failure(refusalAgent, "refuse")

    expect(refusalError).toBeInstanceOf(ModelError)
    expect((refusalError as ModelError).message).toBe("I cannot help with that.")

    const contextResponse = message([], "model_context_window_exceeded")
    const contextSession = createSession()
    const contextAgent = new Agent(createDependencies(contextSession, {
      async stream() {
        return contextResponse
      },
    }, async () => ({ output: "unused", isError: false })))

    const contextError = await failure(contextAgent, "context")

    expect(contextError).toBeInstanceOf(ModelError)
    expect((contextError as ModelError).message).toContain("context window")
  })

  test("rejects missing and unknown stop reasons with a typed invalid-stop error", async () => {
    const missingReason = message([], null)
    const missingAgent = new Agent(createDependencies(createSession(), {
      async stream() {
        return missingReason
      },
    }, async () => ({ output: "unused", isError: false })))

    const missingError = await failure(missingAgent, "missing reason")

    expect(missingError).toBeInstanceOf(InvalidStopReason)

    const unknownReason = message([], "unknown_reason" as Anthropic.Message["stop_reason"])
    const unknownAgent = new Agent(createDependencies(createSession(), {
      async stream() {
        return unknownReason
      },
    }, async () => ({ output: "unused", isError: false })))

    const unknownError = await failure(unknownAgent, "unknown reason")

    expect(unknownError).toBeInstanceOf(InvalidStopReason)
  })

  test("returns tool failures to the model as is_error results", async () => {
    const toolResponse = message([
      { type: "tool_use", id: "tool-error", name: "read_file", input: { path: "missing.txt" }, caller: { type: "direct" } },
    ], "tool_use")
    const finalResponse = message([{ type: "text", text: "Recovered", citations: null }], "end_turn")
    const requests: Anthropic.MessageParam[][] = []
    const session = createSession()
    const provider: ModelProvider = {
      async stream(messages, onText) {
        requests.push(messages.map((entry) => ({ ...entry })))
        const response = requests.length === 1 ? toolResponse : finalResponse
        for (const block of response.content) {
          if (block.type === "text") onText(block.text)
        }
        return response
      },
    }
    const agent = new Agent(createDependencies(session, provider, async () => ({
      output: JSON.stringify({ error: { code: "file_not_found" } }),
      isError: true,
    })))

    const events = await collect(agent.turn("read missing"))

    expect(events).toContainEqual({
      _tag: "ToolResult",
      id: "tool-error",
      name: "read_file",
      output: JSON.stringify({ error: { code: "file_not_found" } }),
      isError: true,
    })
    expect(requests[1]?.[2]).toEqual({
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "tool-error",
        content: JSON.stringify({ error: { code: "file_not_found" } }),
        is_error: true,
      }],
    })
  })

  test("stops at the configured step limit", async () => {
    const response = message([
      { type: "tool_use", id: "tool-loop", name: "read_file", input: { path: "loop.txt" }, caller: { type: "direct" } },
    ], "tool_use")
    let requests = 0
    const session = createSession()
    const agent = new Agent(createDependencies(session, {
      async stream() {
        requests++
        return response
      },
    }, async () => ({ output: "loop result", isError: false }), async () => {}, { maxSteps: 1 }))

    const error = await failure(agent, "loop")

    expect(error).toBeInstanceOf(LoopLimitExceeded)
    expect(requests).toBe(1)
    expect(session.messages).toHaveLength(3)
  })

  test("propagates cancellation to the provider and emits a cancellation event", async () => {
    let resolveStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve
    })
    let providerSignal: AbortSignal | undefined
    const provider: ModelProvider = {
      stream(_messages, _onText, signal) {
        providerSignal = signal
        resolveStarted?.()
        return new Promise<Anthropic.Message>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        })
      },
    }
    const agent = new Agent(createDependencies(createSession(), provider, async () => ({ output: "unused", isError: false })))
    const eventsPromise = collect(agent.turn("cancel"))

    await started
    expect(agent.running).toBe(true)
    agent.cancel()
    const events = await eventsPromise

    expect(providerSignal?.aborted).toBe(true)
    expect(events).toEqual<AgentEvent[]>([
      { _tag: "StepStarted", step: 1 },
      { _tag: "Cancelled" },
    ])
    expect(agent.running).toBe(false)
  })

  test("preserves partial text events when the provider fails", async () => {
    const agent = new Agent(createDependencies(createSession(), {
      async stream(_messages, onText) {
        onText("partial")
        throw new Error("stream disconnected")
      },
    }, async () => ({ output: "unused", isError: false })))
    const events: AgentEvent[] = []

    let failureError: unknown
    try {
      await Effect.runPromise(Stream.runForEach(agent.turn("stream failure"), (event) => Effect.sync(() => {
        events.push(event)
      })))
    } catch (error) {
      failureError = error
    }

    expect(failureError).toBeInstanceOf(ModelError)
    expect(events).toEqual([
      { _tag: "StepStarted", step: 1 },
      { _tag: "TextDelta", text: "partial" },
      { _tag: "Error", error: expect.any(ModelError) },
    ])
  })

  test("reports malformed tool-use responses as model failures", async () => {
    const response = message([{ type: "text", text: "No typed call.", citations: null }], "tool_use")
    const agent = new Agent(createDependencies(createSession(), {
      async stream() {
        return response
      },
    }, async () => ({ output: "unused", isError: false })))

    const error = await failure(agent, "malformed tools")

    expect(error).toBeInstanceOf(ModelError)
    expect((error as ModelError).message).toContain("typed tool call")
  })

  test("wraps provider and session failures without hiding partial history", async () => {
    let providerCalls = 0
    const providerFailureSession = createSession()
    const providerFailureAgent = new Agent(createDependencies(providerFailureSession, {
      async stream(_messages, onText) {
        providerCalls++
        onText("partial")
        throw new Error("connection failed")
      },
    }, async () => ({ output: "unused", isError: false })))

    const providerError = await failure(providerFailureAgent, "provider failure")

    expect(providerError).toBeInstanceOf(ModelError)
    expect(providerCalls).toBe(1)
    expect(providerFailureSession.messages).toEqual([{ role: "user", content: "provider failure" }])

    let saveCalls = 0
    let saveProviderCalls = 0
    const sessionFailureAgent = new Agent(createDependencies(createSession(), {
      async stream() {
        saveProviderCalls++
        return message([], "end_turn")
      },
    }, async () => ({ output: "unused", isError: false }), async () => {
      saveCalls++
      throw new Error("disk full")
    }))

    const sessionError = await failure(sessionFailureAgent, "save failure")

    expect(sessionError).toBeInstanceOf(SessionError)
    expect(saveCalls).toBe(1)
    expect(saveProviderCalls).toBe(0)
  })

  test("reports an assistant-save failure after preserving the response in memory", async () => {
    const response = message([{ type: "text", text: "Saved nowhere", citations: null }], "end_turn")
    const session = createSession()
    let saves = 0
    const agent = new Agent(createDependencies(session, {
      async stream() {
        return response
      },
    }, async () => ({ output: "unused", isError: false }), async () => {
      saves++
      if (saves === 2) throw new Error("disk full")
    }))

    const error = await failure(agent, "save assistant")

    expect(error).toBeInstanceOf(SessionError)
    expect(session.messages).toEqual([
      { role: "user", content: "save assistant" },
      { role: "assistant", content: response.content },
    ])
    expect(saves).toBe(2)
  })

  test("logs safe operational metadata for steps and tools", async () => {
    const firstResponse = message([
      { type: "tool_use", id: "tool-log", name: "read_file", input: { path: "secret.txt" }, caller: { type: "direct" } },
    ], "tool_use")
    const finalResponse = message([{ type: "text", text: "Sensitive file contents", citations: null }], "end_turn")
    const entries: Array<{ message: string; fields?: Record<string, unknown> }> = []
    const capture = async (message: string, fields?: Record<string, unknown>): Promise<void> => {
      entries.push(fields === undefined ? { message } : { message, fields })
    }
    const captureLogger: Logger = {
      debug: capture,
      info: capture,
      warn: capture,
      error: capture,
    }
    let requests = 0
    const agent = new Agent(createDependencies(createSession(), {
      async stream() {
        requests++
        return requests === 1 ? firstResponse : finalResponse
      },
    }, async () => ({ output: "Sensitive file contents", isError: false }), async () => {}, {}, captureLogger))

    await collect(agent.turn("inspect"))

    expect(entries).toContainEqual({
      message: "agent step started",
      fields: expect.objectContaining({ step: 1 }),
    })
    expect(entries).toContainEqual({
      message: "agent step completed",
      fields: expect.objectContaining({ step: 1, stopReason: "tool_use", duration_ms: expect.any(Number) }),
    })
    expect(entries).toContainEqual({
      message: "agent tool started",
      fields: expect.objectContaining({ tool: "read_file", toolCallID: "tool-log" }),
    })
    expect(entries).toContainEqual({
      message: "agent tool completed",
      fields: expect.objectContaining({ tool: "read_file", outcome: "success", duration_ms: expect.any(Number) }),
    })
    expect(JSON.stringify(entries)).not.toContain("Sensitive file contents")
    expect(JSON.stringify(entries)).not.toContain("secret.txt")
  })
})

function message(content: Anthropic.ContentBlock[], stop_reason: Anthropic.Message["stop_reason"]): Anthropic.Message {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    container: null,
    content,
    diagnostics: null,
    model: "claude-opus-5-5",
    stop_details: null,
    stop_reason,
    stop_sequence: null,
    usage: {
      cache_creation: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      inference_geo: null,
      input_tokens: 1,
      output_tokens: 1,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: "standard",
      speed: "standard",
    },
  }
}

function createSession(): SessionFile {
  return {
    id: "session-test",
    root: "/tmp/project",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    messages: [],
  }
}

function createDependencies(
  session: SessionFile,
  provider: ModelProvider,
  executeTool: AgentDependencies["executeTool"],
  save: AgentDependencies["store"]["save"] = async () => {},
  options: { maxSteps?: number } = {},
  testLogger: Logger = logger,
): AgentDependencies {
  const config: Config = {
    root: session.root,
    dataDirectory: "/tmp/project/.primercode",
    model: "claude-opus-5-5",
    maxTokens: 1_000,
    maxSteps: options.maxSteps ?? 3,
    maxRetries: 1,
  }
  return {
    config,
    provider,
    store: { save },
    permissions: { confirm: async () => true },
    logger: testLogger,
    session,
    executeTool,
  }
}

async function collect(stream: Stream.Stream<AgentEvent, unknown>): Promise<AgentEvent[]> {
  const values = await Effect.runPromise(Stream.runCollect(stream))
  return Array.from(values)
}

async function failure(agent: Agent, input: string): Promise<unknown> {
  try {
    await collect(agent.turn(input))
    throw new Error("expected Agent turn to fail")
  } catch (error) {
    return error
  }
}

function readPath(input: unknown): string {
  if (typeof input !== "object" || input === null || !("path" in input) || typeof input.path !== "string") {
    throw new Error("expected a path input")
  }
  return input.path
}
