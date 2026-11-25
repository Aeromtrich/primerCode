import { runCli } from "./cli"

try {
  await runCli(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`PrimerCode failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
