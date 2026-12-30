import { describe, expect, test } from "bun:test"
import { SessionTransfer } from "@opencode/schema/session-transfer"
import { Schema } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { SessionExternal } from "../src/session/external"

const lines = (...items: unknown[]) => items.map((item) => JSON.stringify(item)).join("\n")

const claude = lines(
  { type: "user", uuid: "u1", sessionId: "c1", cwd: "/work/app", timestamp: "2026-01-01T10:00:00Z", message: { role: "user", content: "Fix the build<system-reminder>ignore</system-reminder>" } },
  { type: "assistant", uuid: "a1", timestamp: "2026-01-01T10:00:01Z", message: { id: "m1", model: "claude-x", content: [{ type: "thinking", thinking: "Look first" }] } },
  { type: "assistant", uuid: "a2", timestamp: "2026-01-01T10:00:02Z", message: { id: "m1", model: "claude-x", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make" } }] } },
  { type: "user", uuid: "r1", timestamp: "2026-01-01T10:00:03Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
  { type: "assistant", uuid: "a3", timestamp: "2026-01-01T10:00:04Z", message: { id: "m2", model: "claude-x", content: [{ type: "text", text: "Fixed." }] } },
  { type: "user", uuid: "s1", isSidechain: true, timestamp: "2026-01-01T10:00:05Z", message: { role: "user", content: "subagent" } },
  { type: "custom-title", customTitle: "Build fix", sessionId: "c1" },
)

const codex = lines(
  { type: "session_meta", timestamp: "2026-01-01T10:00:00Z", payload: { id: "x1", cwd: "/work/api" } },
  { type: "turn_context", timestamp: "2026-01-01T10:00:00Z", payload: { model: "gpt-test", cwd: "/work/api" } },
  { type: "response_item", timestamp: "2026-01-01T10:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
  { type: "response_item", timestamp: "2026-01-01T10:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "List the files" }] } },
  { type: "response_item", timestamp: "2026-01-01T10:00:02Z", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Use ls" }] } },
  { type: "response_item", timestamp: "2026-01-01T10:00:03Z", payload: { type: "function_call", name: "shell", arguments: '{"command":["ls"]}', call_id: "c1" } },
  { type: "response_item", timestamp: "2026-01-01T10:00:04Z", payload: { type: "function_call_output", call_id: "c1", output: '{"output":"a.txt","metadata":{}}' } },
  { type: "response_item", timestamp: "2026-01-01T10:00:05Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "One file." }] } },
)

const decode = (source: SessionExternal.Source, id: string, transcript: SessionExternal.Transcript) =>
  Schema.decodeUnknownSync(SessionTransfer.Data)({
    info: {
      id: SessionExternal.sessionID(source, id),
      projectID: "global",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: transcript.created, updated: transcript.updated },
      title: transcript.title,
      location: { directory: transcript.directory },
    },
    messages: transcript.messages,
  })

describe("SessionExternal", () => {
  test("places a conversation that moved folders in the last one it worked in", () => {
    const moved = lines(
      { type: "user", uuid: "u1", cwd: "/scratch/one", timestamp: "2026-01-01T10:00:00Z", message: { role: "user", content: "Start" } },
      { type: "user", uuid: "u2", cwd: "/work/app", timestamp: "2026-01-01T11:00:00Z", message: { role: "user", content: "Go on" } },
    )
    expect(SessionExternal.fromClaudeCode(moved, "c2").directory).toBe("/work/app")
  })

  test("keeps the project folder when the shell went into its subfolders or the home folder", () => {
    const wandered = lines(
      { type: "user", uuid: "u1", cwd: "/work/app", timestamp: "2026-01-01T10:00:00Z", message: { role: "user", content: "Start" } },
      { type: "assistant", uuid: "a1", cwd: "/work/app", timestamp: "2026-01-01T10:00:01Z", message: { id: "m1", content: [{ type: "text", text: "On it" }] } },
      { type: "assistant", uuid: "a2", cwd: "/work", timestamp: "2026-01-01T10:00:02Z", message: { id: "m2", content: [{ type: "text", text: "Up" }] } },
      { type: "assistant", uuid: "a3", cwd: "/work/app/packages/core", timestamp: "2026-01-01T10:00:03Z", message: { id: "m3", content: [{ type: "text", text: "Down" }] } },
    )
    expect(SessionExternal.fromClaudeCode(wandered, "c3").directory).toBe("/work/app")
  })

  test.skipIf(process.platform !== "win32")("reads Git Bash folders as Windows ones", () => {
    const bash = lines(
      { type: "user", uuid: "u1", cwd: "C:\\work\\app", timestamp: "2026-01-01T10:00:00Z", message: { role: "user", content: "Start" } },
      { type: "user", uuid: "u2", cwd: "/c/work/app", timestamp: "2026-01-01T10:00:01Z", message: { role: "user", content: "Go on" } },
      { type: "user", uuid: "u3", cwd: "/c/work/app/src", timestamp: "2026-01-01T10:00:02Z", message: { role: "user", content: "Deeper" } },
    )
    expect(SessionExternal.fromClaudeCode(bash, "c4").directory).toBe("C:\\work\\app")
  })

  test("reads a Claude Code transcript as one step per API message, with tool results in their calls", () => {
    const transcript = SessionExternal.fromClaudeCode(claude, "c1")
    expect(transcript.title).toBe("Build fix")
    expect(transcript.directory).toBe("/work/app")
    expect(decode("claude-code", "c1", transcript).messages).toMatchObject([
      { type: "user", text: "Fix the build" },
      {
        type: "assistant",
        model: { id: "claude-x", providerID: "anthropic" },
        content: [
          { type: "reasoning", text: "Look first" },
          { type: "tool", name: "Bash", state: { status: "completed", input: { command: "make" }, content: [{ text: "ok" }] } },
        ],
      },
      { type: "assistant", content: [{ type: "text", text: "Fixed." }] },
    ])
  })

  test("reads a Codex rollout, leaving out the context Codex adds and starting a step after tool results", () => {
    const transcript = SessionExternal.fromCodex(codex, "x1")
    expect(transcript.title).toBe("List the files")
    expect(transcript.directory).toBe("/work/api")
    expect(decode("codex", "x1", transcript).messages).toMatchObject([
      { type: "user", text: "List the files" },
      {
        type: "assistant",
        model: { id: "gpt-test", providerID: "openai" },
        content: [
          { type: "reasoning", text: "Use ls" },
          { type: "tool", name: "shell", state: { input: { command: ["ls"] }, content: [{ text: "a.txt" }] } },
        ],
      },
      { type: "assistant", content: [{ type: "text", text: "One file." }] },
    ])
  })

  test("finds both agents' conversations on disk, newest first", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "external-"))
    const roots = { claude: path.join(root, "claude"), codex: path.join(root, "codex") }
    await mkdir(path.join(roots.claude, "projects", "-work-app"), { recursive: true })
    await mkdir(path.join(roots.codex, "sessions", "2026", "01", "01"), { recursive: true })
    await writeFile(path.join(roots.claude, "projects", "-work-app", "c1.jsonl"), claude)
    await writeFile(path.join(roots.codex, "sessions", "2026", "01", "01", "rollout-2026-01-01T10-00-00-x1.jsonl"), codex)
    const found = await SessionExternal.discover(roots)
    await rm(root, { recursive: true, force: true })
    expect(found.map((entry) => [entry.source, entry.id, entry.title, entry.directory]).toSorted()).toEqual([
      ["claude-code", "c1", "Build fix", "/work/app"],
      ["codex", "x1", "List the files", "/work/api"],
    ])
  })

  test("finds a conversation whose first message holds a large image", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "external-"))
    const folder = path.join(root, "claude", "projects", "-work-app")
    await mkdir(folder, { recursive: true })
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(700_000) } }
    const first = {
      type: "user",
      uuid: "u1",
      sessionId: "c1",
      cwd: "/work/app",
      timestamp: "2026-01-01T10:00:00Z",
      message: { role: "user", content: [image, { type: "text", text: "What is on this screenshot?" }] },
    }
    await writeFile(path.join(folder, "c1.jsonl"), lines(first, { type: "summary", summary: "Screenshot" }))
    const found = await SessionExternal.discover({ claude: path.join(root, "claude"), codex: path.join(root, "codex") })
    await rm(root, { recursive: true, force: true })
    expect(found.map((entry) => [entry.id, entry.directory])).toEqual([["c1", "/work/app"]])
  })
})
