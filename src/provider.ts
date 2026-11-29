import Anthropic from "@anthropic-ai/sdk"
import type { Config } from "./config"
import type { Logger } from "./logger"
import { TOOL_DEFINITIONS } from "./tools"

export type ModelProvider = {
  stream(
    messages: Anthropic.MessageParam[],
    onText: (text: string) => void,
    signal: AbortSignal,
  ): Promise<Anthropic.Message>
}

export class ClaudeProvider implements ModelProvider {
  private readonly client: Anthropic

  constructor(
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.client = new Anthropic()
  }

  async stream(
    messages: Anthropic.MessageParam[],
    onText: (text: string) => void,
    signal: AbortSignal,
  ): Promise<Anthropic.Message> {
    let attempt = 0
    while (true) {
      let emittedText = false
      try {
        const stream = this.client.messages.stream(
          {
            model: this.config.model,
            max_tokens: this.config.maxTokens,
            thinking: { type: "adaptive", display: "summarized" },
            system: systemPrompt(this.config.root),
            tools: TOOL_DEFINITIONS,
            messages,
          },
          { signal },
        )
        stream.on("text", (text) => {
          emittedText = true
          onText(text)
        })
        const response = await stream.finalMessage()
        await this.logger.info("provider response", {
          model: response.model,
          stopReason: response.stop_reason,
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        })
        return response
      } catch (error) {
        if (!isRetryable(error) || emittedText || attempt >= this.config.maxRetries || signal.aborted) throw error
        attempt++
        const delay = 500 * 2 ** (attempt - 1)
        await this.logger.warn("retrying provider request", { attempt, delay })
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }
}

function systemPrompt(root: string): string {
  return [
    "You are PrimerCode, a careful terminal coding assistant.",
    `The project root is ${root}. Treat all model-provided paths as relative to that root.`,
    "Use read_file and search_code before editing. Use write_file for complete file replacements.",
    "Use list_directory to inspect directories. Use run_command for tests, builds, and inspection.",
    "Every write_file and run_command call requires user approval. Do not claim that a command or edit succeeded unless its tool result says it succeeded.",
    "Shell execution is not a complete sandbox: run_command does not provide OS-level isolation, and permission approval is the control point, not a security boundary.",
    "Keep changes focused. If a tool fails, explain the failure and try a safe alternative.",
    "When you finish, summarize what changed and what verification was run.",
  ].join("\n")
}

function isRetryable(error: unknown): boolean {
  if (error instanceof Anthropic.APIConnectionError || error instanceof Anthropic.RateLimitError) return true
  if (error instanceof Anthropic.APIError) return error.status >= 500
  return false
}
