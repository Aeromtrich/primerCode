import path from "node:path"

export type Config = {
  root: string
  dataDirectory: string
  model: string
  maxTokens: number
  maxSteps: number
  maxRetries: number
}

export function createConfig(options: { directory?: string; model?: string } = {}): Config {
  const root = path.resolve(options.directory ?? process.cwd())
  const maxSteps = readPositiveInteger(process.env.PRIMERCODE_MAX_STEPS, 20)
  const maxRetries = readPositiveInteger(process.env.PRIMERCODE_MAX_RETRIES, 2)

  return {
    root,
    dataDirectory: path.join(root, ".primercode"),
    model: options.model ?? process.env.PRIMERCODE_MODEL ?? "claude-opus-5-5",
    maxTokens: 64_000,
    maxSteps,
    maxRetries,
  }
}

function readPositiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value ?? "", 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}
