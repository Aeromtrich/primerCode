import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import type { Logger } from "../src/logger"
import { PermissionService } from "../src/permissions"
import { executeTool, isDangerousShell, resolveInsideRoot, type ToolContext } from "../src/tools"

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

  test("requires approval before writing and supports empty files", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "yes")
    const result = await executeTool("write_file", { path: "empty.txt", content: "" }, context)

    expect(result.isError).toBe(false)
    expect(await readFile(path.join(root, "empty.txt"), "utf8")).toBe("")
  })

  test("does not execute rejected dangerous shell commands", async () => {
    const root = await createTemporaryDirectory()
    const context = await createContext(root, "no")
    const result = await executeTool("run_command", { command: "rm -rf ./important" }, context)

    expect(isDangerousShell("rm -rf ./important")).toBe(true)
    expect(result.isError).toBe(true)
    expect(result.output).toContain("rejected")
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
