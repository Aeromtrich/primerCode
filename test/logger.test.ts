import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { createLogger } from "../src/logger"

describe("operational logger", () => {
  test("keeps metadata while dropping sensitive and full-content fields", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "primercode-logger-"))
    try {
      const logger = await createLogger(directory)
      await logger.info("agent step completed", {
        sessionID: "session-test",
        step: 1,
        stopReason: "end_turn",
        duration_ms: 12,
        output: "full file contents",
        thinking: "private model reasoning",
        command: "printf secret",
        apiKey: "sk-ant-api-key",
      })

      const line = await readFile(path.join(directory, "app.log"), "utf8")
      const entry = JSON.parse(line) as Record<string, unknown>

      expect(entry).toEqual(expect.objectContaining({
        sessionID: "session-test",
        step: 1,
        stopReason: "end_turn",
        duration_ms: 12,
      }))
      expect(line).not.toContain("full file contents")
      expect(line).not.toContain("private model reasoning")
      expect(line).not.toContain("printf secret")
      expect(line).not.toContain("sk-ant-api-key")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
