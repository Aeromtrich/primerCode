import Anthropic from "@anthropic-ai/sdk"
import { Cause, Context, Effect, Queue, Stream } from "effect"
import type { Config } from "./config"
import {
  InvalidStopReason,
  LoopLimitExceeded,
  ModelError,
  SessionError,
  type AgentError,
} from "./errors"
import type { Logger } from "./logger"
import type { PermissionService } from "./permissions"
import type { ModelProvider } from "./provider"
import type { SessionFile, SessionStore } from "./storage"
import type { ToolContext, ToolExecutionResult } from "./tools"

export type AgentCompletionReason = "end_turn" | "stop_sequence"

export type AgentEvent =
  | { readonly _tag: "StepStarted"; readonly step: number }
  | { readonly _tag: "TextDelta"; readonly text: string }
  | { readonly _tag: "ToolCall"; readonly id: string; readonly name: string; readonly input: unknown }
  | {
      readonly _tag: "ToolResult"
      readonly id: string
      readonly name: string
      readonly output: string
      readonly isError: boolean
    }
  | { readonly _tag: "Completed"; readonly stopReason: AgentCompletionReason }
  | { readonly _tag: "Paused"; readonly reason: "pause_turn" }
  | { readonly _tag: "Cancelled" }
  | { readonly _tag: "Error"; readonly error: AgentError }

export type ToolExecutor = (
  name: string,
  input: unknown,
  context: ToolContext,
) => Promise<ToolExecutionResult>

export type AgentDependencies = {
  readonly config: Config
  readonly provider: ModelProvider
  readonly store: Pick<SessionStore, "save">
  readonly permissions: Pick<PermissionService, "confirm">
  readonly logger: Logger
  readonly session: SessionFile
  readonly executeTool: ToolExecutor
}

export type AgentServiceShape = {
  readonly turn: (input: string) => Stream.Stream<AgentEvent, AgentError>
  readonly cancel: () => Effect.Effect<void>
}

export class AgentService extends Context.Service<AgentService, AgentServiceShape>()("primercode/AgentService") {}

type EmitEvent = (event: AgentEvent) => void

export class Agent {
  private controller: AbortController | undefined

  constructor(private readonly dependencies: AgentDependencies) {}

  get sessionID() {
    return this.dependencies.session.id
  }

  get messages() {
    return this.dependencies.session.messages
  }

  get running() {
    return this.controller !== undefined
  }

  cancel() {
    this.controller?.abort()
  }

  turn(input: string): Stream.Stream<AgentEvent, AgentError> {
    return Stream.callback<AgentEvent, AgentError>((queue) => {
      if (this.controller !== undefined) {
        return Effect.sync(() => {
          const error = new ModelError({ message: "An Agent turn is already running." })
          Queue.offerUnsafe(queue, { _tag: "Error", error })
          Queue.failCauseUnsafe(queue, Cause.fail(error))
        })
      }

      const controller = new AbortController()
      this.controller = controller
      const emit: EmitEvent = (event) => {
        Queue.offerUnsafe(queue, event)
      }

      void this.runTurn(input, controller.signal, emit)
        .then(() => {
          if (this.controller === controller) this.controller = undefined
          Queue.endUnsafe(queue)
        })
        .catch((error: unknown) => {
          if (this.controller === controller) this.controller = undefined
          const agentError = toAgentError(error)
          void this.dependencies.logger
            .error("agent turn failed", {
              sessionID: this.dependencies.session.id,
              error: agentError.message,
            })
            .catch(() => undefined)
          emit({ _tag: "Error", error: agentError })
          Queue.failCauseUnsafe(queue, Cause.fail(agentError))
        })
        .finally(() => {
          if (this.controller === controller) this.controller = undefined
        })

      return Effect.acquireRelease(
        Effect.succeed(undefined),
        () =>
          Effect.sync(() => {
            controller.abort()
            if (this.controller === controller) this.controller = undefined
          }),
      )
    })
  }

  async run(input: string): Promise<void> {
    await Effect.runPromise(Stream.runCollect(this.turn(input)))
  }

  private async runTurn(input: string, signal: AbortSignal, emit: EmitEvent): Promise<void> {
    this.dependencies.session.messages.push({ role: "user", content: input })
    await this.saveSession()

    for (let step = 1; step <= this.dependencies.config.maxSteps; step++) {
      if (signal.aborted) {
        await this.logCancellation(step)
        emit({ _tag: "Cancelled" })
        return
      }

      const stepStartedAt = Date.now()
      await this.dependencies.logger.info("agent step started", {
        sessionID: this.dependencies.session.id,
        step,
      })
      emit({ _tag: "StepStarted", step })

      let response: Anthropic.Message
      try {
        response = await this.dependencies.provider.stream(
          this.dependencies.session.messages,
          (text) => emit({ _tag: "TextDelta", text }),
          signal,
        )
      } catch (error) {
        if (signal.aborted) {
          await this.logCancellation(step)
          emit({ _tag: "Cancelled" })
          return
        }
        await this.dependencies.logger.error("agent step failed", {
          sessionID: this.dependencies.session.id,
          step,
          outcome: "error",
          duration_ms: Date.now() - stepStartedAt,
          error: messageOf(error),
        })
        throw new ModelError({ message: messageOf(error) })
      }

      await this.dependencies.logger.info("agent step completed", {
        sessionID: this.dependencies.session.id,
        step,
        stopReason: response.stop_reason ?? "missing",
        duration_ms: Date.now() - stepStartedAt,
      })
      this.dependencies.session.messages.push({ role: "assistant", content: response.content })
      await this.saveSession()

      const reason: string | null = response.stop_reason
      if (reason === "end_turn" || reason === "stop_sequence") {
        emit({ _tag: "Completed", stopReason: reason })
        return
      }
      if (reason === "pause_turn") {
        emit({ _tag: "Paused", reason })
        return
      }
      if (reason === "max_tokens") {
        throw new ModelError({ message: "The model response was truncated at max_tokens." })
      }
      if (reason === "refusal") {
        const explanation = response.stop_details?.explanation ?? "The model refused this request."
        throw new ModelError({ message: explanation })
      }
      if (reason === "tool_use") {
        const continued = await this.executeToolCalls(response.content, signal, emit, step)
        if (!continued) return
        continue
      }
      if (reason === null) {
        throw new InvalidStopReason({ message: "The model response did not include a stop reason." })
      }
      if (isContextWindowStopReason(reason)) {
        throw new ModelError({ message: `The model context window was exhausted (${reason}).` })
      }
      throw new InvalidStopReason({ message: `Unsupported model stop reason: ${reason}` })
    }

    throw new LoopLimitExceeded({
      message: `Agent stopped after reaching the ${this.dependencies.config.maxSteps}-step limit.`,
    })
  }

  private async executeToolCalls(
    content: Anthropic.ContentBlock[],
    signal: AbortSignal,
    emit: EmitEvent,
    step: number,
  ): Promise<boolean> {
    const calls = content.filter(isToolUseBlock)
    if (calls.length === 0) {
      throw new ModelError({ message: "The model requested tool use without a typed tool call." })
    }

    const results: Anthropic.ToolResultBlockParam[] = []
    const context: ToolContext = {
      root: this.dependencies.config.root,
      permissions: this.dependencies.permissions,
      logger: this.dependencies.logger,
      signal,
    }
    for (const call of calls) {
      if (signal.aborted) {
        await this.logCancellation(step)
        emit({ _tag: "Cancelled" })
        return false
      }

      const toolStartedAt = Date.now()
      await this.dependencies.logger.info("agent tool started", {
        sessionID: this.dependencies.session.id,
        step,
        tool: call.name,
        toolCallID: call.id,
      })
      emit({ _tag: "ToolCall", id: call.id, name: call.name, input: call.input })
      let result: ToolExecutionResult
      try {
        result = await this.dependencies.executeTool(call.name, call.input, context)
      } catch (error) {
        if (signal.aborted) {
          await this.logCancellation(step)
          emit({ _tag: "Cancelled" })
          return false
        }
        await this.dependencies.logger.error("agent tool failed", {
          sessionID: this.dependencies.session.id,
          step,
          tool: call.name,
          toolCallID: call.id,
          outcome: "error",
          duration_ms: Date.now() - toolStartedAt,
          error: messageOf(error),
        })
        throw new ModelError({ message: `Tool ${call.name} failed: ${messageOf(error)}` })
      }
      if (signal.aborted) {
        await this.dependencies.logger.info("agent tool completed", {
          sessionID: this.dependencies.session.id,
          step,
          tool: call.name,
          toolCallID: call.id,
          outcome: "cancelled",
          duration_ms: Date.now() - toolStartedAt,
        })
        await this.logCancellation(step)
        emit({ _tag: "Cancelled" })
        return false
      }
      await this.dependencies.logger.info("agent tool completed", {
        sessionID: this.dependencies.session.id,
        step,
        tool: call.name,
        toolCallID: call.id,
        outcome: result.isError ? "error" : "success",
        duration_ms: Date.now() - toolStartedAt,
      })
      emit({
        _tag: "ToolResult",
        id: call.id,
        name: call.name,
        output: result.output,
        isError: result.isError,
      })
      results.push({
        type: "tool_result",
        tool_use_id: call.id,
        content: result.output,
        ...(result.isError ? { is_error: true } : {}),
      })
    }

    if (signal.aborted) {
      emit({ _tag: "Cancelled" })
      return false
    }
    this.dependencies.session.messages.push({ role: "user", content: results })
    await this.saveSession()
    return true
  }

  private async logCancellation(step?: number): Promise<void> {
    await this.dependencies.logger.info("agent turn cancelled", {
      sessionID: this.dependencies.session.id,
      ...(step === undefined ? {} : { step }),
    })
  }

  private async saveSession(): Promise<void> {
    try {
      await this.dependencies.store.save(this.dependencies.session)
    } catch (error) {
      throw new SessionError({ message: messageOf(error) })
    }
  }
}

function isToolUseBlock(block: Anthropic.ContentBlock): block is Anthropic.ToolUseBlock {
  return block.type === "tool_use"
}

function isContextWindowStopReason(reason: string): boolean {
  return reason === "context_window_exceeded" || reason === "model_context_window_exceeded"
}

function toAgentError(error: unknown): AgentError {
  if (
    error instanceof ModelError ||
    error instanceof SessionError ||
    error instanceof LoopLimitExceeded ||
    error instanceof InvalidStopReason
  ) {
    return error
  }
  return new ModelError({ message: messageOf(error) })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
