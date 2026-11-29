import { describe, expect, test } from "bun:test"
import { renderAgentEvent } from "../src/cli"
import { ModelError } from "../src/errors"

describe("CLI Agent event rendering", () => {
  test("renders normalized text, tool, pause, cancellation, and error events", () => {
    const output: string[] = []
    const write = (text: string) => output.push(text)

    renderAgentEvent({ _tag: "TextDelta", text: "Hello" }, write)
    renderAgentEvent({ _tag: "ToolCall", id: "tool-1", name: "read_file", input: {} }, write)
    renderAgentEvent({ _tag: "ToolResult", id: "tool-1", name: "read_file", output: "line 1\nline 2", isError: false }, write)
    renderAgentEvent({ _tag: "Paused", reason: "pause_turn" }, write)
    renderAgentEvent({ _tag: "Cancelled" }, write)
    renderAgentEvent({ _tag: "Error", error: new ModelError({ message: "model unavailable" }) }, write)

    expect(output.join("")).toBe(
      "Hello\n[tool] read_file\n[tool done] line 1 line 2\n\n[paused] The model paused this turn.\n" +
        "\n[interrupted] The current turn was cancelled. The session history was saved.\n" +
        "\n[error] model unavailable\n",
    )
  })
})
