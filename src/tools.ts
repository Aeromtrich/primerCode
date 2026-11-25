import { spawn } from "node:child_process"
import { access, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import type Anthropic from "@anthropic-ai/sdk"
import type { Logger } from "./logger"
import { PermissionService } from "./permissions"

export type ToolContext = {
  root: string
  permissions: PermissionService
  logger: Logger
}

export type ToolExecutionResult = {
  output: string
  isError: boolean
}

export const TOOL_DEFINITIONS = [
  {
    name: "read_file",
    description:
      "Read a project file or list a project directory. Use this before changing code. Paths are relative to the project root.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file or directory path" },
        start_line: { type: "integer", description: "Optional 1-based first line" },
        end_line: { type: "integer", description: "Optional inclusive last line" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
  {
    name: "search_code",
    description:
      "Search project source files with a regular expression. Use this to locate definitions and usages before editing. Paths are relative to the project root.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript regular expression" },
        path: { type: "string", description: "Optional relative directory to search" },
        max_results: { type: "integer", description: "Optional result limit, default 100" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
  {
    name: "write_file",
    description:
      "Create or replace a project text file. Always call this only after inspecting the existing file and explain the intended change to the user through the permission prompt.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative target path" },
        content: { type: "string", description: "Complete UTF-8 file contents" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
  {
    name: "run_shell",
    description:
      "Run a project shell command for tests, builds, or inspection. Dangerous commands require user approval. The command runs with the project root as its working directory.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute" },
        timeout_ms: { type: "integer", description: "Optional timeout in milliseconds, maximum 120000" },
      },
      required: ["command"],
      additionalProperties: false,
    },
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
      case "search_code":
        return await searchCodeTool(input, context)
      case "write_file":
        return await writeFileTool(input, context)
      case "run_shell":
        return await runShellTool(input, context)
      default:
        return { output: `Unknown tool: ${name}`, isError: true }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await context.logger.error("tool failed", { tool: name, error: message })
    return { output: message, isError: true }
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
  const value = readObject(input)
  const requested = requiredString(value, "path")
  const target = await canonicalTarget(context.root, requested, false)
  const information = await stat(target)

  if (information.isDirectory()) {
    const entries = (await readdir(target, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
    return { output: entries.join("\n") || "(empty directory)", isError: false }
  }

  const text = await readFile(target, "utf8")
  const lines = text.split("\n")
  const start = optionalInteger(value, "start_line") ?? 1
  const end = optionalInteger(value, "end_line") ?? Math.min(lines.length, start + 500)
  if (start < 1 || end < start) throw new Error("start_line/end_line must describe a valid range")
  return {
    output: lines
      .slice(start - 1, end)
      .map((line, index) => `${start + index}: ${line}`)
      .join("\n")
      .slice(0, 120_000),
    isError: false,
  }
}

async function searchCodeTool(input: unknown, context: ToolContext): Promise<ToolExecutionResult> {
  const value = readObject(input)
  const pattern = requiredString(value, "pattern")
  const requestedPath = optionalString(value, "path") ?? "."
  const target = await canonicalTarget(context.root, requestedPath, false)
  const maximum = Math.min(optionalInteger(value, "max_results") ?? 100, 500)
  let expression: RegExp
  try {
    expression = new RegExp(pattern)
  } catch (error) {
    throw new Error(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`)
  }

  const results: string[] = []
  await walk(target, async (file) => {
    if (results.length >= maximum) return
    const information = await stat(file)
    if (!information.isFile() || information.size > 1_000_000) return
    const text = await readFile(file, "utf8").catch(() => undefined)
    if (text === undefined) return
    text.split("\n").forEach((line, index) => {
      if (results.length >= maximum || !expression.test(line)) return
      expression.lastIndex = 0
      results.push(`${path.relative(context.root, file)}:${index + 1}: ${line}`)
    })
  })

  return {
    output: results.length === 0 ? "No matches found." : results.join("\n"),
    isError: false,
  }
}

async function writeFileTool(input: unknown, context: ToolContext): Promise<ToolExecutionResult> {
  const value = readObject(input)
  const requested = requiredString(value, "path")
  const content = value.content
  if (typeof content !== "string") throw new Error("content must be a string")
  const target = await canonicalTarget(context.root, requested, true)
  const oldContent = await readFile(target, "utf8").catch(() => "")
  const relative = path.relative(context.root, target)
  const approved = await context.permissions.confirm(
    "edit",
    `${relative} (${oldContent ? "replace existing file" : "create file"}, ${content.length} characters)`,
  )
  if (!approved) return { output: "User rejected the file change.", isError: true }

  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content, "utf8")
  await context.logger.info("file written", { path: relative, bytes: Buffer.byteLength(content) })
  return { output: `Wrote ${relative} successfully.`, isError: false }
}

async function runShellTool(input: unknown, context: ToolContext): Promise<ToolExecutionResult> {
  const value = readObject(input)
  const command = requiredString(value, "command")
  const timeout = Math.min(optionalInteger(value, "timeout_ms") ?? 120_000, 120_000)
  if (isDangerousShell(command)) {
    const approved = await context.permissions.confirm("shell", command)
    if (!approved) return { output: "User rejected the shell command.", isError: true }
  }
  await context.logger.info("shell command started", { length: command.length })
  return await spawnShell(command, context.root, timeout)
}

async function spawnShell(command: string, cwd: string, timeout: number): Promise<ToolExecutionResult> {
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
    const chunks: string[] = []
    let size = 0
    let timedOut = false
    const append = (chunk: Buffer) => {
      if (size >= 100_000) return
      const remaining = 100_000 - size
      const text = chunk.toString("utf8").slice(0, remaining)
      chunks.push(text)
      size += text.length
    }
    child.stdout.on("data", append)
    child.stderr.on("data", append)
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
    }, timeout)
    child.once("error", (error) => {
      clearTimeout(timer)
      resolve({ output: error.message, isError: true })
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      const output = chunks.join("") + (size >= 100_000 ? "\n[output truncated]" : "")
      if (timedOut) resolve({ output: `${output}\nCommand timed out after ${timeout}ms.`, isError: true })
      else if (code !== 0) resolve({ output: `${output}\nExit code: ${code ?? "unknown"}`, isError: true })
      else resolve({ output: output || "Command completed successfully.", isError: false })
    })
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
  } catch {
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

function readObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Tool input must be an object")
  return value as Record<string, unknown>
}

function requiredString(value: Record<string, unknown>, key: string): string {
  const result = value[key]
  if (typeof result !== "string" || result.length === 0) throw new Error(`${key} must be a non-empty string`)
  return result
}

function optionalString(value: Record<string, unknown>, key: string): string | undefined {
  const result = value[key]
  if (result === undefined) return undefined
  if (typeof result !== "string") throw new Error(`${key} must be a string`)
  return result
}

function optionalInteger(value: Record<string, unknown>, key: string): number | undefined {
  const result = value[key]
  if (result === undefined) return undefined
  if (typeof result !== "number" || !Number.isSafeInteger(result)) throw new Error(`${key} must be an integer`)
  return result
}
