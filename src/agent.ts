import Anthropic from "@anthropic-ai/sdk"
import type { Config } from "./config"
import type { Logger } from "./logger"
import type { PermissionService } from "./permissions"
import type { SessionFile, SessionStore } from "./storage"
import { executeTool, type ToolContext } from "./tools"
import { ClaudeProvider } from "./provider"

export class Agent {
  private controller: AbortController | undefined

  constructor(
    private readonly config: Config,
    private readonly provider: ClaudeProvider,
    private readonly store: SessionStore,
    private readonly permissions: PermissionService,
    private readonly logger: Logger,
    private session: SessionFile,
  ) {}

  get sessionID() {
    return this.session.id
  }

  get messages() {
    return this.session.messages
  }

  get running() {
    return this.controller !== undefined
  }

  cancel() {
    this.controller?.abort()
  }

  async run(input: string): Promise<void> {
    if (this.controller) throw new Error("An Agent turn is already running")
    this.controller = new AbortController()
    this.session.messages.push({ role: "user", content: input })
    await this.store.save(this.session)

    try {
      for (let step = 1; step <= this.config.maxSteps; step++) {
        await this.logger.info("agent step started", { sessionID: this.session.id, step })
        let printedText = false
        const response = await this.provider.stream(
          this.session.messages,
          (text) => {
            printedText = true
            process.stdout.write(text)
          },
          this.controller.signal,
        )
        if (printedText) process.stdout.write("\n")
        this.session.messages.push({ role: "assistant", content: response.content })
        await this.store.save(this.session)

        if (response.stop_reason === "refusal") {
          const explanation = response.stop_details?.explanation ?? "The model refused this request."
          process.stdout.write(`[model refusal] ${explanation}\n`)
          return
        }
        if (response.stop_reason === "end_turn") return
        if (response.stop_reason === "pause_turn") continue

        const calls = response.content.filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use")
        if (response.stop_reason === "max_tokens" && calls.length > 0) {
          throw new Error("The model reached max_tokens while preparing a tool call; no tool was executed.")
        }
        if (calls.length === 0) return

        const results: Anthropic.ToolResultBlockParam[] = []
        const context: ToolContext = {
          root: this.config.root,
          permissions: this.permissions,
          logger: this.logger,
        }
        for (const call of calls) {
          process.stdout.write(`\n[tool] ${call.name}\n`)
          const result = await executeTool(call.name, call.input, context)
          process.stdout.write(`[tool ${result.isError ? "error" : "done"}] ${summarize(result.output)}\n`)
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: result.output,
            ...(result.isError ? { is_error: true } : {}),
          })
        }
        this.session.messages.push({ role: "user", content: results })
        await this.store.save(this.session)
      }
      throw new Error(`Agent stopped after reaching the ${this.config.maxSteps}-step limit.`)
    } catch (error) {
      await this.logger.error("agent turn failed", {
        sessionID: this.session.id,
        error: error instanceof Error ? error.message : String(error),
      })
      if (this.controller.signal.aborted) {
        process.stdout.write("\n[interrupted] The current turn was cancelled. The session history was saved.\n")
        return
      }
      throw error
    } finally {
      this.controller = undefined
    }
  }
}

function summarize(output: string): string {
  const line = output.replace(/\s+/g, " ").trim()
  return line.length > 300 ? `${line.slice(0, 300)}…` : line
}
