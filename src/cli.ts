import { createInterface } from "node:readline/promises"
import { stdin as input, stdout as output } from "node:process"
import { Effect, Stream } from "effect"
import type { Config } from "./config"
import { createConfig } from "./config"
import type { Logger } from "./logger"
import { createLogger } from "./logger"
import { Agent, type AgentEvent } from "./agent"
import { PermissionService } from "./permissions"
import { ClaudeProvider } from "./provider"
import { SessionStore, type SessionFile } from "./storage"
import { executeTool } from "./tools"

export async function runCli(argv: string[]): Promise<void> {
  const options = parseArguments(argv)
  if (options.help) {
    printHelp()
    return
  }
  const config = createConfig(options)
  const logger = await createLogger(`${config.dataDirectory}/logs`)
  const store = new SessionStore(`${config.dataDirectory}/sessions`)
  const terminal = createInterface({ input, output })
  const permissions = new PermissionService((question) => terminal.question(question), logger)
  let session = await loadSession(store, config, options.sessionID)
  let agent = createAgent(config, logger, store, permissions, session)
  let lastInput: string | undefined

  process.stdout.write(`PrimerCode MVP · ${config.root}\n`)
  process.stdout.write(`session: ${session.id} · model: ${config.model}\n`)
  process.stdout.write("Type /help for commands, /exit to quit.\n\n")

  const onInterrupt = () => {
    if (agent.running) {
      agent.cancel()
      return
    }
    terminal.close()
    process.exit(0)
  }
  process.on("SIGINT", onInterrupt)

  try {
    while (true) {
      let line: string
      try {
        line = (await terminal.question("> ")).trim()
      } catch (error) {
        if (isClosedInputError(error)) break
        throw error
      }
      if (!line) continue
      if (line === "/exit" || line === "/quit") break
      if (line === "/help") {
        printHelp()
        continue
      }
      if (line === "/history") {
        printHistory(session)
        continue
      }
      if (line === "/new") {
        session = await store.create(undefined, config.root)
        agent = createAgent(config, logger, store, permissions, session)
        lastInput = undefined
        process.stdout.write(`Started new session: ${session.id}\n`)
        continue
      }
      if (line === "/retry") {
        if (!lastInput) {
          process.stdout.write("There is no previous user request to retry.\n")
          continue
        }
        await runAgentTurn(agent, lastInput)
        session = await store.load(agent.sessionID)
        continue
      }
      lastInput = line
      await runAgentTurn(agent, line)
      session = await store.load(agent.sessionID)
    }
  } finally {
    process.off("SIGINT", onInterrupt)
    terminal.close()
    await logger.info("cli stopped", { sessionID: session.id })
  }
}

function createAgent(
  config: Config,
  logger: Logger,
  store: SessionStore,
  permissions: PermissionService,
  session: SessionFile,
) {
  return new Agent({
    config,
    provider: new ClaudeProvider(config, logger),
    store,
    permissions,
    logger,
    session,
    executeTool,
  })
}

async function runAgentTurn(agent: Agent, input: string) {
  let renderedError = false
  try {
    await Effect.runPromise(
      Stream.runForEach(agent.turn(input), (event) =>
        Effect.sync(() => {
          if (event._tag === "Error") renderedError = true
          renderAgentEvent(event)
        }),
      ),
    )
  } catch (error) {
    if (!renderedError) {
      process.stdout.write(`\n[error] ${error instanceof Error ? error.message : String(error)}\n`)
    }
    process.stdout.write("The session was preserved. Fix the issue or use /retry.\n")
  }
}

export function renderAgentEvent(event: AgentEvent, write: (text: string) => void = (text) => process.stdout.write(text)): void {
  switch (event._tag) {
    case "TextDelta":
      write(event.text)
      return
    case "ToolCall":
      write(`\n[tool] ${event.name}\n`)
      return
    case "ToolResult":
      write(`[tool ${event.isError ? "error" : "done"}] ${summarize(event.output)}\n`)
      return
    case "Completed":
      write("\n")
      return
    case "Paused":
      write("\n[paused] The model paused this turn.\n")
      return
    case "Cancelled":
      write("\n[interrupted] The current turn was cancelled. The session history was saved.\n")
      return
    case "Error":
      write(`\n[error] ${event.error.message}\n`)
      return
    case "StepStarted":
      return
  }
}

function summarize(output: string): string {
  const line = output.replace(/\s+/g, " ").trim()
  return line.length > 300 ? `${line.slice(0, 300)}…` : line
}

async function loadSession(store: SessionStore, config: Config, requestedID: string | undefined) {
  if (requestedID) {
    try {
      return await store.load(requestedID)
    } catch {
      process.stdout.write(`Session ${requestedID} was not found; creating a new one.\n`)
    }
  }
  return (await store.latest(config.root)) ?? (await store.create(undefined, config.root))
}

function parseArguments(argv: string[]): { directory?: string; model?: string; sessionID?: string; help?: boolean } {
  const result: { directory?: string; model?: string; sessionID?: string; help?: boolean } = {}
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === "--directory") result.directory = readArgument(argv, ++index, "--directory")
    else if (argument === "--model") result.model = readArgument(argv, ++index, "--model")
    else if (argument === "--session") result.sessionID = readArgument(argv, ++index, "--session")
    else if (argument === "--help") result.help = true
    else if (argument?.startsWith("-")) throw new Error(`Unknown option: ${argument}`)
  }
  return result
}

function readArgument(argv: string[], index: number, option: string): string {
  const value = argv[index]
  if (!value || value.startsWith("-")) throw new Error(`${option} requires a value`)
  return value
}

function isClosedInputError(error: unknown): boolean {
  return error instanceof Error && (error.message.includes("readline was closed") || error.message.includes("ERR_USE_AFTER_CLOSE"))
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: bun run src/index.ts [--directory path] [--model model-id] [--session id]",
      "",
      "/help     Show this help",
      "/history  Show saved conversation text",
      "/new      Start a new session",
      "/retry    Retry the previous user request",
      "/exit     Exit PrimerCode",
    ].join("\n") + "\n",
  )
}

function printHistory(session: SessionFile) {
  for (const message of session.messages) {
    if (typeof message.content === "string") {
      process.stdout.write(`\n${message.role}> ${message.content}\n`)
      continue
    }
    const text = message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("")
    if (text) process.stdout.write(`\n${message.role}> ${text}\n`)
    else if (message.role === "user") process.stdout.write("\nuser> [tool results]\n")
  }
}
