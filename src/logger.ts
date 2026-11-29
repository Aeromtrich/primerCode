import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"

export type Logger = {
  debug(message: string, fields?: Record<string, unknown>): Promise<void>
  info(message: string, fields?: Record<string, unknown>): Promise<void>
  warn(message: string, fields?: Record<string, unknown>): Promise<void>
  error(message: string, fields?: Record<string, unknown>): Promise<void>
}

const SAFE_FIELD_KEYS = new Set([
  "sessionID",
  "step",
  "stopReason",
  "duration_ms",
  "tool",
  "toolCallID",
  "outcome",
  "error",
  "model",
  "inputTokens",
  "outputTokens",
  "attempt",
  "delay",
  "kind",
  "approved",
  "code",
  "bytes",
  "length",
  "risk",
  "exitCode",
  "timedOut",
  "outputTruncated",
  "path",
  "cancelled",
])

type SafeField = string | number | boolean | null

export async function createLogger(directory: string): Promise<Logger> {
  await mkdir(directory, { recursive: true })
  const file = path.join(directory, "app.log")

  async function write(level: string, message: string, fields?: Record<string, unknown>) {
    const entry = {
      time: new Date().toISOString(),
      level,
      message,
      ...safeFields(fields),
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

function safeFields(fields: Record<string, unknown> | undefined): Record<string, SafeField> {
  if (fields === undefined) return {}
  const result: Record<string, SafeField> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (!SAFE_FIELD_KEYS.has(key)) continue
    if (value === null || typeof value === "boolean") {
      result[key] = value
    } else if (typeof value === "number" && Number.isFinite(value)) {
      result[key] = value
    } else if (typeof value === "string") {
      result[key] = safeString(value)
    }
  }
  return result
}

function safeString(value: string): string {
  return value
    .replace(/\bsk-ant-[A-Za-z0-9_-]+\b/g, "[redacted]")
    .replace(/\b(api[_-]?key|authorization|token|secret|password|credential)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500)
}
