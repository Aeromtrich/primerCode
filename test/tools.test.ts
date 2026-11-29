import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
