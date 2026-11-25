import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import type Anthropic from "@anthropic-ai/sdk"

export type SessionFile = {
  id: string
  root: string
  createdAt: string
  updatedAt: string
  messages: Anthropic.MessageParam[]
}

export class SessionStore {
  readonly directory: string

  constructor(directory: string) {
    this.directory = directory
  }

  async create(id = createSessionID(), root = process.cwd()): Promise<SessionFile> {
    const now = new Date().toISOString()
    const session: SessionFile = {
      id,
      root,
      createdAt: now,
      updatedAt: now,
      messages: [],
    }
    await this.save(session)
    return session
  }

  async latest(root: string): Promise<SessionFile | undefined> {
    await mkdir(this.directory, { recursive: true })
    const names = (await readdir(this.directory)).filter((name) => name.endsWith(".json"))
    const sessions = await Promise.all(
      names.map(async (name) => {
        try {
          return await this.load(name.slice(0, -5))
        } catch {
          return undefined
        }
      }),
    )
    return sessions
      .filter((session): session is SessionFile => session !== undefined && session.root === root)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  }

  async load(id: string): Promise<SessionFile> {
    const file = path.join(this.directory, `${id}.json`)
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"))
    if (!isSessionFile(parsed)) throw new Error(`Invalid session file: ${file}`)
    return parsed
  }

  async save(session: SessionFile): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    const next: SessionFile = {
      ...session,
      updatedAt: new Date().toISOString(),
    }
    const file = path.join(this.directory, `${session.id}.json`)
    const temporary = `${file}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(next, null, 2) + "\n", "utf8")
    await rename(temporary, file)
  }
}

function createSessionID() {
  return `session-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`
}

function isSessionFile(value: unknown): value is SessionFile {
  if (!isRecord(value)) return false
  return (
    typeof value.id === "string" &&
    typeof value.root === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string" &&
    Array.isArray(value.messages)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
