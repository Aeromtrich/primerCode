import { spawn } from "node:child_process"
import { access, lstat, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import Anthropic from "@anthropic-ai/sdk"
import { Predicate, Schema } from "effect"
import type { Logger } from "./logger"
import { PermissionService } from "./permissions"
import { PermissionDenied, ToolExecutionError, ToolInputError, type ToolFailure } from "./errors"

export type ToolContext = {
  root: string
  permissions: Pick<PermissionService, "confirm">
  logger: Logger
  signal?: AbortSignal
}

export type ToolExecutionResult = {
  output: string
  isError: boolean
  error?: ToolFailure
}

const SANDBOX_DISCLAIMER = "shell execution is not sandboxed; user approval is the only control point"
const READ_LIMIT = 120_000
const READ_TRUNCATION_MARKER = `\n[output truncated — content beyond the ${READ_LIMIT}-character limit was omitted]`

const ReadFileInputSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  start_line: Schema.optionalKey(Schema.Int),
  end_line: Schema.optionalKey(Schema.Int),
})

const ListDirectoryInputSchema = Schema.Struct({
  path: Schema.NonEmptyString,
})

const SearchCodeInputSchema = Schema.Struct({
  pattern: Schema.NonEmptyString,
  path: Schema.optionalKey(Schema.NonEmptyString),
  max_results: Schema.optionalKey(Schema.Int),
})

const WriteFileInputSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  content: Schema.String,
})

const RunCommandInputSchema = Schema.Struct({
  command: Schema.NonEmptyString,
  timeout_ms: Schema.optionalKey(Schema.Int),
})

export const TOOL_DEFINITIONS = [
  {
    name: "read_file",
    description:
      "Read a UTF-8 project text file. Use list_directory to inspect a directory. Paths are relative to the project root.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Relative text file path" },
        start_line: { type: "integer", minimum: 1, description: "Optional 1-based first line" },
        end_line: { type: "integer", minimum: 1, description: "Optional inclusive last line" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    strict: true,
    eager_input_streaming: true,
  },
  {
    name: "list_directory",
    description: "List entries in a project directory. Paths are relative to the project root.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Relative directory path" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    strict: true,
    eager_input_streaming: true,
  },
  {
    name: "search_code",
    description:
      "Search project source files with a regular expression. Use this to locate definitions and usages before editing. Paths are relative to the project root.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1, description: "JavaScript regular expression" },
        path: { type: "string", minLength: 1, description: "Optional relative directory to search" },
        max_results: { type: "integer", minimum: 1, maximum: 500, description: "Optional result limit, default 100" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    strict: true,
    eager_input_streaming: true,
  },
  {
    name: "write_file",
    description:
      "Create or replace a UTF-8 project text file. Parent directories must already exist. Existing files require user approval.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Relative target path" },
        content: { type: "string", description: "Complete UTF-8 file contents" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    strict: true,
    eager_input_streaming: true,
  },
  {
    name: "run_command",
    description:
      "Run a shell command in the project root. Every command requires user approval; dangerous commands are marked high risk. Shell execution is not sandboxed; user approval is the only control point. Returns stdout, stderr, exit code, and timeout status.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", minLength: 1, description: "Shell command to execute" },
        timeout_ms: { type: "integer", minimum: 1, maximum: 120000, description: "Optional timeout in milliseconds, maximum 120000" },
      },
      required: ["command"],
      additionalProperties: false,
    },
    strict: true,
    eager_input_streaming: true,
  },
] satisfies Anthropic.Tool[]

export async function executeTool(
  name: string,
  input: unknown,
  context: ToolContext,
): Promise<ToolExecutionResult> {
  try {
    switch (name) {
      case "read_file":
        return await readFileTool(input, context)
      case "list_directory":
        return await listDirectoryTool(input, context)
      case "search_code":
        return await searchCodeTool(input, context)
      case "write_file":
        return await writeFileTool(input, context)
      case "run_command":
        return await runCommandTool(input, context)
      default:
        return toToolResult(new ToolInputError({ code: "unknown_tool", message: `Unknown tool: ${name}` }))
    }
  } catch (error) {
    const failure = classifyToolFailure(error)
    await context.logger.error("tool failed", {
      tool: name,
      code: "code" in failure ? failure.code : "permission_denied",
      error: failure.message,
    })
    return toToolResult(failure)
  }
}

export function resolveInsideRoot(root: string, requested: string): string {
  const resolvedRoot = path.resolve(root)
  const target = path.resolve(resolvedRoot, requested)
  const relative = path.relative(resolvedRoot, target)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Path escapes the project root: ${requested}`)
  }
  return target
}

export function isDangerousShell(command: string): boolean {
  return /(^|\s)(rm|rmdir|del|mv|cp|chmod|chown|sudo|shutdown|reboot)(\s|$)/i.test(command) ||
    /git\s+(reset|clean|checkout|restore|push|rebase)\b/i.test(command) ||
    /\b(npm|pnpm|yarn|bun)\s+publish\b/i.test(command) ||
    /\b(curl|wget|ssh|scp)\b/i.test(command) ||
    /(^|[^<])>(?!>)/.test(command)
}

async function readFileTool(input: unknown, context: ToolContext): Promise<ToolExecutionResult> {
  const value = decodeInput(ReadFileInputSchema, input, ["path", "start_line", "end_line"], "read_file")
  const start = value.start_line ?? 1
  const requestedEnd = value.end_line
  if (start < 1 || (requestedEnd !== undefined && requestedEnd < start)) {
    throw new ToolInputError({ code: "invalid_line_range", message: `Invalid line range for ${value.path}` })
  }
  const target = await canonicalTarget(context.root, value.path, false)
  const information = await stat(target)
  if (information.isDirectory()) {
    throw new ToolExecutionError({ code: "directory_not_allowed", message: `Not a text file: ${value.path}` })
  }
  if (!information.isFile()) {
    throw new ToolExecutionError({ code: "file_type_not_allowed", message: `Not a regular file: ${value.path}` })
  }

  const text = await readUtf8Text(target, value.path)
  const lines = text.split("\n")
  const end = requestedEnd ?? Math.min(lines.length, start + 499)
  if (start > lines.length || (requestedEnd !== undefined && end > lines.length)) {
    throw new ToolInputError({ code: "invalid_line_range", message: `Invalid line range for ${value.path}` })
  }
  const formatted = lines
    .slice(start - 1, end)
    .map((line, index) => `${start + index}: ${line}`)
    .join("\n")
  const bounded = formatted.slice(0, READ_LIMIT)
  return {
    output: bounded.length < formatted.length ? `${bounded}${READ_TRUNCATION_MARKER}` : bounded,
    isError: false,
  }
}

async function listDirectoryTool(input: unknown, context: ToolContext): Promise<ToolExecutionResult> {
  const value = decodeInput(ListDirectoryInputSchema, input, ["path"], "list_directory")
  const target = await canonicalTarget(context.root, value.path, false)
  const information = await stat(target)
  if (!information.isDirectory()) {
    throw new ToolExecutionError({ code: "directory_required", message: `Not a directory: ${value.path}` })
  }
  const entries = (await readdir(target, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
  return { output: entries.join("\n") || "(empty directory)", isError: false }
}

async function searchCodeTool(input: unknown, context: ToolContext): Promise<ToolExecutionResult> {
  const value = decodeInput(SearchCodeInputSchema, input, ["pattern", "path", "max_results"], "search_code")
  const maximum = value.max_results ?? 100
  if (maximum < 1 || maximum > 500) {
    throw new ToolInputError({ code: "invalid_max_results", message: "max_results must be between 1 and 500" })
  }
  let expression: RegExp
  try {
    expression = new RegExp(value.pattern)
  } catch (error) {
    throw new ToolInputError({
      code: "invalid_regular_expression",
      message: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
  const requestedPath = value.path ?? "."
  const target = await canonicalTarget(context.root, requestedPath, false)
  const displayRoot = await realpath(context.root)

  const results: string[] = []
  await walk(target, async (file) => {
    if (results.length >= maximum) return
    const information = await stat(file)
    if (!information.isFile() || information.size > 1_000_000) return
    const text = await readUtf8Text(file, path.relative(context.root, file)).catch(() => undefined)
    if (text === undefined) return
    text.split("\n").forEach((line, index) => {
      if (results.length >= maximum || !expression.test(line)) return
      expression.lastIndex = 0
      results.push(`${path.relative(displayRoot, file)}:${index + 1}: ${line}`)
    })
  })

  return {
    output: results.length === 0 ? "No matches found." : results.join("\n"),
    isError: false,
  }
}

async function writeFileTool(input: unknown, context: ToolContext): Promise<ToolExecutionResult> {
  const value = decodeInput(WriteFileInputSchema, input, ["path", "content"], "write_file")
  const target = resolveInsideRoot(context.root, value.path)
  await canonicalTarget(context.root, value.path, true)
  const parent = path.dirname(target)
  const parentInformation = await stat(parent).catch(() => undefined)
  if (!parentInformation?.isDirectory()) {
    throw new ToolExecutionError({ code: "parent_directory_missing", message: `Parent directory does not exist: ${parent}` })
  }

  let existing = false
  try {
    const information = await lstat(target)
    if (information.isSymbolicLink()) {
      throw new ToolExecutionError({ code: "symlink_not_allowed", message: `Symbolic-link targets are not writable: ${value.path}` })
    }
    if (!information.isFile()) {
      throw new ToolExecutionError({ code: "file_type_not_allowed", message: `Not a regular file: ${value.path}` })
    }
    existing = true
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") throw error
  }

  const approved = await context.permissions.confirm(
    "edit",
    `${path.relative(context.root, target)} (${existing ? "replace existing file" : "create file"}, ${value.content.length} characters)`,
  )
  if (!approved) throw new PermissionDenied({ message: "User rejected the file change." })

  await writeFile(target, value.content, "utf8")
  await context.logger.info("file written", {
    path: path.relative(context.root, target),
    bytes: Buffer.byteLength(value.content),
  })
  return { output: `Wrote ${path.relative(context.root, target)} successfully.`, isError: false }
}

async function runCommandTool(input: unknown, context: ToolContext): Promise<ToolExecutionResult> {
  const value = decodeInput(RunCommandInputSchema, input, ["command", "timeout_ms"], "run_command")
  const timeout = value.timeout_ms ?? 120_000
  if (timeout < 1 || timeout > 120_000) {
    throw new ToolInputError({ code: "invalid_timeout", message: "timeout_ms must be between 1 and 120000" })
  }
  const risk = isDangerousShell(value.command) ? "HIGH-RISK" : "normal"
  const approved = await context.permissions.confirm("shell", `${risk}: ${value.command} — ${SANDBOX_DISCLAIMER}`)
  if (!approved) throw new PermissionDenied({ message: "User rejected the shell command." })

  const startedAt = Date.now()
  await context.logger.info("shell command started", { length: value.command.length, risk })
  const result = await spawnShell(value.command, context.root, timeout, context.signal)
  const outcome = result.spawnError !== null
    ? "spawn_error"
    : result.cancelled
      ? "cancelled"
      : result.timedOut
        ? "timeout"
        : result.exitCode === 0
          ? "success"
          : "failed"
  await context.logger.info("shell command completed", {
    outcome,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    outputTruncated: result.outputTruncated,
    duration_ms: Date.now() - startedAt,
  })
  const details = {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    outputTruncated: result.outputTruncated,
    ...(result.cancelled ? { cancelled: true } : {}),
  }
  if (result.spawnError !== null) {
    const error = new ToolExecutionError({ code: "command_spawn_failed", message: `Could not start shell command: ${result.spawnError}` })
    return toToolResult(error, details)
  }
  if (result.cancelled) {
    const error = new ToolExecutionError({ code: "command_cancelled", message: "Command cancelled." })
    return toToolResult(error, details)
  }
  if (result.timedOut) {
    const error = new ToolExecutionError({ code: "command_timeout", message: `Command timed out after ${timeout}ms.` })
    return toToolResult(error, details)
  }
  if (result.exitCode !== 0) {
    const error = new ToolExecutionError({ code: "command_failed", message: `Command exited with code ${result.exitCode ?? "unknown"}.` })
    return toToolResult(error, details)
  }
  return { output: JSON.stringify(details), isError: false }
}

type ShellResult = {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  outputTruncated: boolean
  spawnError: string | null
}

async function spawnShell(command: string, cwd: string, timeout: number, signal?: AbortSignal): Promise<ShellResult> {
  return await new Promise((resolve) => {
    const environment = { ...process.env }
    for (const key of Object.keys(environment)) {
      if (/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) delete environment[key]
    }
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    let size = 0
    let outputTruncated = false
    let timedOut = false
    let cancelled = false
    let settled = false
    let killTimer: NodeJS.Timeout | undefined
    const append = (target: string[], chunk: Buffer) => {
      if (size >= 100_000) {
        outputTruncated = true
        return
      }
      const remaining = 100_000 - size
      const text = chunk.toString("utf8")
      if (text.length > remaining) {
        outputTruncated = true
        target.push(text.slice(0, remaining))
        size = 100_000
        return
      }
      target.push(text)
      size += text.length
    }
    const finish = (result: ShellResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      signal?.removeEventListener("abort", onAbort)
      resolve(result)
    }
    const escalate = () => {
      killTimer = undefined
      if (!settled) child.kill("SIGKILL")
    }
    const onAbort = () => {
      cancelled = true
      child.kill("SIGTERM")
      if (killTimer === undefined) killTimer = setTimeout(escalate, 500)
    }
    child.stdout.on("data", (chunk: Buffer) => append(stdoutChunks, chunk))
    child.stderr.on("data", (chunk: Buffer) => append(stderrChunks, chunk))
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
      killTimer = setTimeout(escalate, 500)
    }, timeout)
    child.once("error", (error) => {
      finish({
        stdout: stdoutChunks.join(""),
        stderr: `${stderrChunks.join("")}\n${error.message}`.trim(),
        exitCode: null,
        timedOut,
        cancelled,
        outputTruncated,
        spawnError: error.message,
      })
    })
    child.once("close", (code) => {
      finish({
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
        exitCode: code,
        timedOut,
        cancelled,
        outputTruncated,
        spawnError: null,
      })
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function canonicalTarget(root: string, requested: string, allowMissing: boolean): Promise<string> {
  const target = resolveInsideRoot(root, requested)
  const canonicalRoot = await realpath(root)
  if (!allowMissing) {
    const canonical = await realpath(target)
    return resolveInsideRoot(canonicalRoot, path.relative(canonicalRoot, canonical))
  }

  try {
    const canonical = await realpath(target)
    return resolveInsideRoot(canonicalRoot, path.relative(canonicalRoot, canonical))
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") throw error
    const parent = await nearestExistingParent(target)
    const canonicalParent = await realpath(parent)
    return resolveInsideRoot(canonicalRoot, path.relative(canonicalRoot, path.resolve(canonicalParent, path.relative(parent, target))))
  }
}

async function nearestExistingParent(target: string): Promise<string> {
  let current = path.dirname(target)
  while (true) {
    try {
      await access(current)
      return current
    } catch {
      const parent = path.dirname(current)
      if (parent === current) throw new Error(`No existing parent directory for ${target}`)
      current = parent
    }
  }
}

async function walk(target: string, visit: (file: string) => Promise<void>): Promise<void> {
  const information = await stat(target)
  if (information.isFile()) {
    await visit(target)
    return
  }
  for (const entry of await readdir(target, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".primercode" || entry.name === "dist") continue
    const child = path.join(target, entry.name)
    if (entry.isDirectory()) await walk(child, visit)
    else if (entry.isFile()) await visit(child)
  }
}

function decodeInput<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  input: unknown,
  keys: readonly string[],
  toolName: string,
): S["Type"] {
  if (!Predicate.isObject(input)) {
    throw new ToolInputError({ code: "invalid_input", message: `${toolName} input must be an object` })
  }
  const unknownKeys = Object.keys(input).filter((key) => !keys.includes(key))
  if (unknownKeys.length > 0) {
    throw new ToolInputError({ code: "unknown_input_field", message: `${toolName} does not accept: ${unknownKeys.join(", ")}` })
  }
  try {
    return Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(input)
  } catch (error) {
    throw new ToolInputError({
      code: "invalid_input",
      message: `${toolName} input is invalid: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
}

async function readUtf8Text(target: string, displayPath: string): Promise<string> {
  try {
    const data = await readFile(target)
    return new TextDecoder("utf-8", { fatal: true }).decode(data)
  } catch (error) {
    const code = nodeErrorCode(error)
    if (code === "ENOENT") {
      throw new ToolExecutionError({ code: "file_not_found", message: `File not found: ${displayPath}` })
    }
    if (error instanceof TypeError) {
      throw new ToolExecutionError({ code: "invalid_utf8", message: `File is not valid UTF-8: ${displayPath}` })
    }
    throw error
  }
}

function classifyToolFailure(error: unknown): ToolFailure {
  if (error instanceof ToolInputError || error instanceof ToolExecutionError || error instanceof PermissionDenied) {
    return error
  }
  const code = nodeErrorCode(error)
  if (code === "ENOENT") {
    return new ToolExecutionError({ code: "file_not_found", message: "The requested path does not exist." })
  }
  if (error instanceof Error && error.message.includes("escapes the project root")) {
    return new ToolExecutionError({ code: "path_outside_root", message: error.message })
  }
  return new ToolExecutionError({
    code: "tool_execution_failed",
    message: error instanceof Error ? error.message : String(error),
  })
}

function toToolResult(failure: ToolFailure, details?: Record<string, unknown>): ToolExecutionResult {
  return {
    output: JSON.stringify({
      ...(details ?? {}),
      error: { kind: failure._tag, code: failure instanceof ToolInputError || failure instanceof ToolExecutionError ? failure.code : "permission_denied", message: failure.message },
    }),
    isError: true,
    error: failure,
  }
}

function nodeErrorCode(error: unknown): string | undefined {
  if (!Predicate.isObject(error)) return undefined
  const code = error.code
  return typeof code === "string" ? code : undefined
}
