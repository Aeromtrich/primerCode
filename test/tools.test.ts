import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import type { Logger } from "../src/logger"
import { PermissionService } from "../src/permissions"
import { executeTool, isDangerousShell, resolveInsideRoot, TOOL_DEFINITIONS, type ToolContext } from "../src/tools"

const temporaryDirectories: string[] = []
const logger: Logger = {
  debug: async () => {},
  info: async () => {},
  warn: async () => {},
  error: async () => {},
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("project tools", () => {
  test("exposes the strict model tool registry", () => {
    expect(TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([
      "read_file",
      "list_directory",
      "search_code",
      "write_file",
      "run_command",
    ])

    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.strict).toBe(true)
      expect(tool.eager_input_streaming).toBe(true)
      expect(tool.input_schema.additionalProperties).toBe(false)
    }
  })

  test("keeps paths inside the project root", () => {
    const root = "/tmp/primercode-root"
    expect(resolveInsideRoot(root, "src/index.ts")).toBe("/tmp/primercode-root/src/index.ts")
    expect(() => resolveInsideRoot(root, "../outside.txt")).toThrow("escapes")
    expect(() => resolveInsideRoot(root, "/tmp/outside.txt")).toThrow("escapes")
  })

  test("reads and searches actual project files", async () => {
    const root = await createTemporaryDirectory()
    await writeFile(path.join(root, "example.ts"), "const answer = 42\nconsole.log(answer)\n", "utf8")
    const context = await createContext(root, "yes")

    const readResult = await executeTool("read_file", { path: "example.ts" }, context)
    const searchResult = await executeTool("search_code", { pattern: "answer" }, context)

    expect(readResult.isError).toBe(false)
    expect(readResult.output).toContain("1: const answer = 42")
    expect(searchResult.isError).toBe(false)
    expect(searchResult.output).toContain("example.ts:2: console.log(answer)")
  })

  test("keeps directory listing separate from text file reads", async () => {
    const root = await createTemporaryDirectory()
    await mkdir(path.join(root, "src"))
    await writeFile(path.join(root, "src", "index.ts"), "export {}\n", "utf8")
    const context = await createContext(root, "yes")

    const listing = await executeTool("list_directory", { path: "src" }, context)
    const read = await executeTool("read_file", { path: "src" }, context)

    expect(listing).toEqual({ output: "index.ts", isError: false })
    expect(read.isError).toBe(true)
    expect(JSON.parse(read.output).error.code).toBe("directory_not_allowed")
  })

  test("requires approval before writing and supports empty files", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")
    const result = await executeTool("write_file", { path: "empty.txt", content: "" }, context)

    expect(result.isError).toBe(false)
    expect(await readFile(path.join(root, "empty.txt"), "utf8")).toBe("")
  })

  test("does not expose the removed run_shell protocol name", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")
    const result = await executeTool("run_shell", { command: "pwd" }, context)

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output).error.code).toBe("unknown_tool")
  })

  test("does not execute rejected dangerous shell commands", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "no")
    const result = await executeTool("run_command", { command: "rm -rf ./important" }, context)

    expect(isDangerousShell("rm -rf ./important")).toBe(true)
    expect(result.isError).toBe(true)
    expect(result.output).toContain("rejected")
  })

  test("requires approval for ordinary commands before executing them", async () => {
    const root = await createTemporaryDirectory()
    const details: string[] = []
    const context: ToolContext = {
      root,
      logger,
      permissions: {
        confirm: async (_kind, detail) => {
          details.push(detail)
          return false
        },
      },
    }

    const result = await executeTool("run_command", { command: "touch should-not-exist" }, context)

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output).error.code).toBe("permission_denied")
    expect(details).toEqual(["normal: touch should-not-exist"])
    await expect(readFile(path.join(root, "should-not-exist"), "utf8")).rejects.toThrow()
  })

  test("marks dangerous commands as high risk in the confirmation detail", async () => {
    const root = await createTemporaryDirectory()
    const details: string[] = []
    const context: ToolContext = {
      root,
      logger,
      permissions: {
        confirm: async (_kind, detail) => {
          details.push(detail)
          return false
        },
      },
    }

    const result = await executeTool("run_command", { command: "rm -rf important" }, context)

    expect(result.isError).toBe(true)
    expect(details).toEqual(["HIGH-RISK: rm -rf important"])
    expect(isDangerousShell("rm -rf important")).toBe(true)
  })

  test("denies shell execution when no confirmer is configured", async () => {
    const root = await createTemporaryDirectory()
    const context: ToolContext = {
      root,
      logger,
      permissions: new PermissionService(undefined, logger),
    }

    const result = await executeTool("run_command", { command: "touch should-not-exist" }, context)

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output).error.code).toBe("permission_denied")
    await expect(readFile(path.join(root, "should-not-exist"), "utf8")).rejects.toThrow()
  })

  test("returns stdout, stderr, exit code, and status separately", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")

    const result = await executeTool(
      "run_command",
      { command: "printf stdout; printf stderr >&2" },
      context,
    )
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(false)
    expect(payload).toEqual({
      stdout: "stdout",
      stderr: "stderr",
      exitCode: 0,
      timedOut: false,
      outputTruncated: false,
    })
  })

  test("returns a structured non-zero exit result", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")

    const result = await executeTool(
      "run_command",
      { command: "printf diagnostic >&2; exit 7" },
      context,
    )
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(true)
    expect(payload).toEqual(expect.objectContaining({
      stdout: "",
      stderr: "diagnostic",
      exitCode: 7,
      timedOut: false,
      outputTruncated: false,
      error: expect.objectContaining({ code: "command_failed" }),
    }))
  })

  test("reports a command timeout separately from a failed exit", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")

    const result = await executeTool("run_command", { command: "sleep 1", timeout_ms: 20 }, context)
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(true)
    expect(payload.error.code).toBe("command_timeout")
    expect(payload.timedOut).toBe(true)
    expect(payload.exitCode).toBeNull()
    expect(payload.stdout).toBe("")
    expect(payload.stderr).toBe("")
  })

  test("rejects timeout values outside the positive 120000ms cap", async () => {
    const root = await createTemporaryDirectory()
    let confirmations = 0
    const context: ToolContext = {
      root,
      logger,
      permissions: {
        confirm: async () => {
          confirmations += 1
          return true
        },
      },
    }

    for (const timeout_ms of [0, 120001]) {
      const result = await executeTool("run_command", { command: "pwd", timeout_ms }, context)
      expect(JSON.parse(result.output).error.code).toBe("invalid_timeout")
    }
    expect(confirmations).toBe(0)
  })

  test("bounds output and reports truncation", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")

    const result = await executeTool("run_command", { command: "printf '%100001s' ''" }, context)
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(false)
    expect(payload.outputTruncated).toBe(true)
    expect(payload.stdout.length).toBe(100000)
    expect(payload.stderr).toBe("")
  })

  test("runs commands from the project root", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")

    const result = await executeTool("run_command", { command: "pwd" }, context)
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(false)
    expect(payload.stdout.trim()).toBe(await realpath(root))
    expect(payload.stderr).toBe("")
    expect(payload.exitCode).toBe(0)
  })

  test("filters sensitive environment variables from child commands", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")
    const key = "PRIMERCODE_TEST_SECRET"
    const previous = process.env[key]
    process.env[key] = "must-not-be-visible"

    try {
      const result = await executeTool(
        "run_command",
        { command: `printf '%s' "\${${key}:-missing}"` },
        context,
      )
      const payload = JSON.parse(result.output)

      expect(result.isError).toBe(false)
      expect(payload.stdout).toBe("missing")
    } finally {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })

  test("logs shell outcomes without command contents or output", async () => {
    const root = await createTemporaryDirectory()
    const entries: Array<{ message: string; fields?: Record<string, unknown> }> = []
    const capture = async (message: string, fields?: Record<string, unknown>): Promise<void> => {
      if (fields === undefined) entries.push({ message })
      else entries.push({ message, fields })
    }
    const captureLogger: Logger = {
      debug: capture,
      info: capture,
      warn: capture,
      error: capture,
    }
    const context: ToolContext = {
      root,
      logger: captureLogger,
      permissions: new PermissionService(async () => "yes", captureLogger),
    }
    const command = "printf sensitive-output"

    const result = await executeTool("run_command", { command }, context)
    const completion = entries.find((entry) => entry.message === "shell command completed")

    expect(result.isError).toBe(false)
    expect(completion?.fields).toEqual(expect.objectContaining({
      outcome: "success",
      exitCode: 0,
      timedOut: false,
      outputTruncated: false,
    }))
    expect(JSON.stringify(entries)).not.toContain(command)
    expect(JSON.stringify(entries)).not.toContain("sensitive-output")
  })

  test("rejects invalid search limits before resolving the search path", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")
    const result = await executeTool(
      "search_code",
      { pattern: "answer", path: "missing", max_results: 0 },
      context,
    )

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output).error.code).toBe("invalid_max_results")
    expect(JSON.parse(result.output)).toEqual(expect.objectContaining({
      error: expect.objectContaining({
        kind: "ToolInputError",
        code: "invalid_max_results",
      }),
    }))
  })

  test("rejects unknown fields without requesting tool permissions", async () => {
    const root = await createTemporaryDirectory()
    let confirmations = 0
    const context: ToolContext = {
      root,
      logger,
      permissions: {
        confirm: async () => {
          confirmations += 1
          return true
        },
      },
    }
    const result = await executeTool("run_command", { command: "pwd", extra: true }, context)
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(true)
    expect(payload.error).toEqual(expect.objectContaining({
      kind: "ToolInputError",
      code: "unknown_input_field",
    }))
    expect(confirmations).toBe(0)
  })

  test("distinguishes a shell spawn failure from a non-zero command exit", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")
    await rm(root, { recursive: true, force: true })

    const result = await executeTool("run_command", { command: "printf unreachable" }, context)
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(true)
    expect(payload.error.code).toBe("command_spawn_failed")
    expect(payload.stdout).toBe("")
    expect(payload.stderr).toContain("ENOENT")
    expect(payload.exitCode).toBeNull()
    expect(payload.timedOut).toBe(false)
  })
})

async function createTemporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "primercode-tools-"))
  temporaryDirectories.push(directory)
  return directory
}

async function createContext(root: string, answer: string): Promise<ToolContext> {
  return {
    root,
    logger,
    permissions: new PermissionService(async () => answer, logger),
  }
}
