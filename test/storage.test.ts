import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { SessionStore } from "../src/storage"

describe("session storage", () => {
  test("saves, loads, and finds the latest session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "primercode-storage-root-"))
    const directory = await mkdtemp(path.join(os.tmpdir(), "primercode-storage-data-"))
    try {
      const store = new SessionStore(directory)
      const session = await store.create("session-test", root)
      session.messages.push({ role: "user", content: "remember this" })
      await store.save(session)

      const loaded = await store.load("session-test")
      const latest = await store.latest(root)

      expect(loaded.messages).toEqual([{ role: "user", content: "remember this" }])
      expect(latest?.id).toBe("session-test")
      expect(latest?.root).toBe(root)
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(directory, { recursive: true, force: true }),
      ])
    }
  })
})
