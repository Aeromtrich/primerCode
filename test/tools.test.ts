import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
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

  test("keeps read output within the 120 KB limit", async () => {
    const root = await createTemporaryDirectory()
    await writeFile(path.join(root, "long.txt"), "x".repeat(130_000), "utf8")
    const context = await createContext(root, "yes")

    const result = await executeTool("read_file", { path: "long.txt" }, context)

    expect(result.isError).toBe(false)
    expect(result.output.length).toBe(120_000)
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
