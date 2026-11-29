import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import type { Logger } from "../src/logger"
import { PermissionService } from "../src/permissions"
import { executeTool, isDangerousShell, resolveInsideRoot, TOOL_DEFINITIONS, type ToolContext } from "../src/tools"

const temporaryDirectories: string[] = []
const SANDBOX_DISCLAIMER = "shell execution is not sandboxed; user approval is the only control point"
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

  test("rejects missing and incorrectly typed tool input before side effects", async () => {
    const root = await createTemporaryDirectory()
    let confirmations = 0
    const context: ToolContext = {
      root,
      logger,
      permissions: {
        confirm: async () => {
          confirmations++
          return true
        },
      },
    }

    const missingReadPath = await executeTool("read_file", {}, context)
    const wrongReadPath = await executeTool("read_file", { path: 42 }, context)
    const missingWriteContent = await executeTool("write_file", { path: "new.txt" }, context)
    const wrongCommand = await executeTool("run_command", { command: ["pwd"] }, context)

    for (const result of [missingReadPath, wrongReadPath, missingWriteContent, wrongCommand]) {
      expect(result.isError).toBe(true)
      expect(JSON.parse(result.output).error.kind).toBe("ToolInputError")
      expect(JSON.parse(result.output).error.code).toBe("invalid_input")
    }
    expect(confirmations).toBe(0)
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

  test("bounds an omitted read range to 500 lines", async () => {
    const root = await createTemporaryDirectory()
    const contents = Array.from({ length: 501 }, (_, index) => `line-${index + 1}`).join("\n")
    await writeFile(path.join(root, "large.txt"), contents, "utf8")
    const context = await createContext(root, "yes")

    const result = await executeTool("read_file", { path: "large.txt" }, context)

    expect(result.isError).toBe(false)
    expect(result.output).toContain("500: line-500")
    expect(result.output).not.toContain("501: line-501")
  })

  test("reads inclusive line ranges and rejects invalid ranges", async () => {
    const root = await createTemporaryDirectory()
    await writeFile(path.join(root, "lines.txt"), "one\ntwo\nthree\n", "utf8")
    const context = await createContext(root, "yes")

    const ranged = await executeTool("read_file", { path: "lines.txt", start_line: 2, end_line: 3 }, context)
    const invalidStart = await executeTool("read_file", { path: "lines.txt", start_line: 0 }, context)
    const invalidEnd = await executeTool("read_file", { path: "lines.txt", start_line: 2, end_line: 5 }, context)

    expect(ranged).toEqual({ output: "2: two\n3: three", isError: false })
    expect(JSON.parse(invalidStart.output).error.code).toBe("invalid_line_range")
    expect(JSON.parse(invalidEnd.output).error.code).toBe("invalid_line_range")
  })

  test("returns structured errors for missing, directory, and invalid UTF-8 reads", async () => {
    const root = await createTemporaryDirectory()
    await mkdir(path.join(root, "directory"))
    await writeFile(path.join(root, "invalid.txt"), Buffer.from([0xc3, 0x28]))
    const context = await createContext(root, "yes")

    const missing = await executeTool("read_file", { path: "missing.txt" }, context)
    const directory = await executeTool("read_file", { path: "directory" }, context)
    const invalidUtf8 = await executeTool("read_file", { path: "invalid.txt" }, context)

    expect(JSON.parse(missing.output)).toEqual(expect.objectContaining({
      error: expect.objectContaining({ kind: "ToolExecutionError", code: "file_not_found" }),
    }))
    expect(JSON.parse(directory.output).error.code).toBe("directory_not_allowed")
    expect(JSON.parse(invalidUtf8.output).error.code).toBe("invalid_utf8")
    expect(missing.isError).toBe(true)
    expect(directory.isError).toBe(true)
    expect(invalidUtf8.isError).toBe(true)
  })

  test("keeps read output within the 120 KB limit and marks truncation", async () => {
    const root = await createTemporaryDirectory()
    await writeFile(path.join(root, "long.txt"), "x".repeat(130_000), "utf8")
    const context = await createContext(root, "yes")

    const result = await executeTool("read_file", { path: "long.txt" }, context)

    expect(result.isError).toBe(false)
    expect(result.output).toMatch(/^1: x+\n\[output truncated[^\n]*\]$/)
    expect(result.output.split("\n[output truncated")[0]!.length).toBeLessThanOrEqual(120_000)
    expect(result.output.length).toBeLessThan(120_100)
  })

  test("rejects traversal and symlinks that resolve outside the project root", async () => {
    const root = await createTemporaryDirectory()
    const outside = await createTemporaryDirectory()
    await writeFile(path.join(outside, "outside.txt"), "outside", "utf8")
    await symlink(path.join(outside, "outside.txt"), path.join(root, "outside-link.txt"))
    const context = await createContext(root, "yes")

    const traversal = await executeTool("read_file", { path: "../outside.txt" }, context)
    const externalLink = await executeTool("read_file", { path: "outside-link.txt" }, context)
    const externalWrite = await executeTool("write_file", { path: "outside-link.txt", content: "replacement" }, context)

    expect(JSON.parse(traversal.output).error.code).toBe("path_outside_root")
    expect(JSON.parse(externalLink.output).error.code).toBe("path_outside_root")
    expect(JSON.parse(externalWrite.output).error.code).toBe("path_outside_root")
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

  test("rejects file targets passed to directory listing", async () => {
    const root = await createTemporaryDirectory()
    await writeFile(path.join(root, "file.txt"), "content", "utf8")
    const result = await executeTool("list_directory", { path: "file.txt" }, await createContext(root, "yes"))

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output).error.code).toBe("directory_required")
  })

  test("limits search results through the public search boundary", async () => {
    const root = await createTemporaryDirectory()
    await writeFile(path.join(root, "one.ts"), "needle one\nneedle two\n", "utf8")
    await writeFile(path.join(root, "two.ts"), "needle three\n", "utf8")

    const result = await executeTool("search_code", { pattern: "needle", max_results: 1 }, await createContext(root, "yes"))

    expect(result.isError).toBe(false)
    expect(result.output.split("\n")).toHaveLength(1)
    expect(result.output).toMatch(/^(one|two)\.ts:1: needle (one|three)$/)
    expect(result.output).not.toContain("/private/")
  })

  test("requires approval before writing and supports empty files", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")
    const result = await executeTool("write_file", { path: "empty.txt", content: "" }, context)

    expect(result.isError).toBe(false)
    expect(await readFile(path.join(root, "empty.txt"), "utf8")).toBe("")
  })

  test("requires edit approval for both new files and overwrites", async () => {
    const root = await createTemporaryDirectory()
    await writeFile(path.join(root, "existing.txt"), "original", "utf8")
    const context = await createContext(root, "no")

    const create = await executeTool("write_file", { path: "new.txt", content: "new" }, context)
    const overwrite = await executeTool("write_file", { path: "existing.txt", content: "replacement" }, context)

    expect(JSON.parse(create.output).error.code).toBe("permission_denied")
    expect(JSON.parse(overwrite.output).error.code).toBe("permission_denied")
    expect(await readFile(path.join(root, "existing.txt"), "utf8")).toBe("original")
    expect(await Bun.file(path.join(root, "new.txt")).exists()).toBe(false)
  })

  test("fails closed when no edit confirmer is configured", async () => {
    const root = await createTemporaryDirectory()
    const context: ToolContext = {
      root,
      logger,
      permissions: new PermissionService(undefined, logger),
    }

    const result = await executeTool("write_file", { path: "new.txt", content: "new" }, context)

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output).error.code).toBe("permission_denied")
    expect(await Bun.file(path.join(root, "new.txt")).exists()).toBe(false)
  })

  test("rejects missing parents, directory targets, and traversal writes", async () => {
    const root = await createTemporaryDirectory()
    await mkdir(path.join(root, "directory"))
    const context = await createContext(root, "yes")

    const missingParent = await executeTool("write_file", { path: "missing/child.txt", content: "x" }, context)
    const directory = await executeTool("write_file", { path: "directory", content: "x" }, context)
    const traversal = await executeTool("write_file", { path: "../outside.txt", content: "x" }, context)

    expect(JSON.parse(missingParent.output).error.code).toBe("parent_directory_missing")
    expect(JSON.parse(directory.output).error.code).toBe("file_type_not_allowed")
    expect(JSON.parse(traversal.output).error.code).toBe("path_outside_root")
  })

  test("rejects writes through an internal symlink", async () => {
    const root = await createTemporaryDirectory()
    await writeFile(path.join(root, "target.txt"), "original", "utf8")
    await symlink("target.txt", path.join(root, "link.txt"))
    const context = await createContext(root, "yes")

    const result = await executeTool("write_file", { path: "link.txt", content: "replacement" }, context)

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output).error.code).toBe("symlink_not_allowed")
    expect(await readFile(path.join(root, "target.txt"), "utf8")).toBe("original")
  })

  test("rejects writes through an external symlinked parent", async () => {
    const root = await createTemporaryDirectory()
    const outside = await createTemporaryDirectory()
    await symlink(outside, path.join(root, "linked-parent"))
    const context = await createContext(root, "yes")

    const result = await executeTool("write_file", { path: "linked-parent/new.txt", content: "nope" }, context)

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output).error.code).toBe("path_outside_root")
    expect(await Bun.file(path.join(outside, "new.txt")).exists()).toBe(false)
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
    expect(details).toEqual([`normal: touch should-not-exist — ${SANDBOX_DISCLAIMER}`])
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
    expect(details).toEqual([`HIGH-RISK: rm -rf important — ${SANDBOX_DISCLAIMER}`])
    expect(isDangerousShell("rm -rf important")).toBe(true)
  })

  test("blocks network-capable commands before execution when denied", async () => {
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

    const result = await executeTool("run_command", { command: "curl https://example.test" }, context)

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output).error.code).toBe("permission_denied")
    expect(details).toEqual([`HIGH-RISK: curl https://example.test — ${SANDBOX_DISCLAIMER}`])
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

  test("passes cancellation to a running shell command", async () => {
    const root = await createTemporaryDirectory()
    const controller = new AbortController()
    const context = {
      ...(await createContext(root, "yes")),
      signal: controller.signal,
    }

    const resultPromise = executeTool("run_command", { command: "sleep 1" }, context)
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    const result = await resultPromise
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(true)
    expect(payload.error.code).toBe("command_cancelled")
    expect(payload.cancelled).toBe(true)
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

  test("does not mark multibyte output as truncated when nothing was dropped", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")

    const result = await executeTool(
      "run_command",
      { command: "printf '漢字テスト'" },
      context,
    )
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(false)
    expect(payload.outputTruncated).toBe(false)
    expect(payload.stdout).toBe("漢字テスト")
    expect(payload.stderr).toBe("")
  })

  test("escalates to SIGKILL when a timed-out command traps SIGTERM", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")

    const result = await executeTool(
      "run_command",
      { command: "trap '' TERM; sleep 1 & wait $!", timeout_ms: 100 },
      context,
    )
    const payload = JSON.parse(result.output)

    expect(result.isError).toBe(true)
    expect(payload.error.code).toBe("command_timeout")
    expect(payload.timedOut).toBe(true)
    expect(payload.exitCode).toBeNull()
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
