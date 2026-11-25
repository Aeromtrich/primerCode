import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"

export type Logger = {
  debug(message: string, fields?: Record<string, unknown>): Promise<void>
  info(message: string, fields?: Record<string, unknown>): Promise<void>
  warn(message: string, fields?: Record<string, unknown>): Promise<void>
  error(message: string, fields?: Record<string, unknown>): Promise<void>
}

export async function createLogger(directory: string): Promise<Logger> {
  await mkdir(directory, { recursive: true })
  const file = path.join(directory, "app.log")

  async function write(level: string, message: string, fields?: Record<string, unknown>) {
    const entry = {
      time: new Date().toISOString(),
      level,
      message,
      ...(fields ?? {}),
    }
    await appendFile(file, JSON.stringify(entry) + "\n", "utf8")
  }

  return {
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  }
}
