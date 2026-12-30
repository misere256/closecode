export * as SessionExternal from "./external.js"

// Fork (see FORK.md): takes over the conversations Claude Code and Codex keep on this machine. Each one is read from
// its agent's own files, turned into a session transcript and imported like an OpenCode export, in the folder it
// worked in. Nothing is copied anywhere else: the session lands in the server's database, as any other.

import { SessionExternal as Schema } from "@opencode/schema/session-external"
import { SessionTransfer as TransferSchema } from "@opencode/schema/session-transfer"
import { inArray } from "drizzle-orm"
import { Context, Effect, Layer, Schema as EffectSchema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { open, readFile, readdir, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Database } from "../database/database.js"
import { Session } from "../session.js"
import { SessionTable } from "./sql.js"
import { SessionTransfer } from "./transfer.js"

export const Source = Schema.Source
export type Source = Schema.Source
export const Entry = Schema.Entry
export type Entry = Schema.Entry

export class NotFoundError extends EffectSchema.TaggedError<NotFoundError>()("SessionExternal.NotFoundError", {
  source: Schema.Source,
  id: EffectSchema.String,
}) {}

/** The folder chosen for an import is not an existing absolute directory. */
export class DirectoryNotFoundError extends EffectSchema.TaggedError<DirectoryNotFoundError>()(
  "SessionExternal.DirectoryNotFoundError",
  { directory: EffectSchema.String },
) {}

/** Where each agent keeps its conversations. */
export interface Roots {
  readonly claude: string
  readonly codex: string
}

export interface Interface {
  readonly list: () => Effect.Effect<ReadonlyArray<Entry>>
  /** Imports a conversation, or returns the session it was already imported as. */
  readonly import: (
    input: Schema.ImportInput,
  ) => Effect.Effect<
    Session.Info,
    NotFoundError | DirectoryNotFoundError | SessionTransfer.ImportConflictError | SessionTransfer.MessageConflictError
  >
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionExternal") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const sessions = yield* Session.Service
    const transfer = yield* SessionTransfer.Service
    const roots = defaultRoots()

    return Service.of({
      list: Effect.fn("SessionExternal.list")(function* () {
        const found = yield* Effect.promise(() => discover(roots))
        const ids = found.map((entry) => sessionID(entry.source, entry.id))
        const imported = new Set<string>()
        for (const batch of chunks(ids, 500)) {
          const rows = yield* db
            .select({ id: SessionTable.id })
            .from(SessionTable)
            .where(inArray(SessionTable.id, batch))
            .all()
            .pipe(Effect.orDie)
          rows.forEach((row) => imported.add(row.id))
        }
        return found.map((entry, index) =>
          imported.has(ids[index]!) ? { ...entry, sessionID: ids[index]! } : entry,
        )
      }),
      import: Effect.fn("SessionExternal.import")(function* (input) {
        const existing = yield* sessions.get(sessionID(input.source, input.id)).pipe(Effect.option)
        if (existing._tag === "Some") return existing.value
        const chosen = input.directory
        if (chosen !== undefined && !(yield* Effect.promise(() => isDirectory(chosen))))
          return yield* new DirectoryNotFoundError({ directory: chosen })
        const file = yield* Effect.promise(() => locate(roots, input))
        if (!file) return yield* new NotFoundError({ source: input.source, id: input.id })
        const text = yield* Effect.promise(() => readFile(file, "utf8"))
        const transcript = input.source === "claude-code" ? fromClaudeCode(text, input.id) : fromCodex(text, input.id)
        // The folder chosen for it, else its own. A folder deleted since keeps the conversation readable: it lands in
        // the home folder instead.
        const directory =
          chosen ??
          ((yield* Effect.promise(() => isDirectory(transcript.directory))) ? transcript.directory : os.homedir())
        const data = yield* EffectSchema.decodeUnknownEffect(TransferSchema.Data)(
          encodeTranscript(input, transcript, directory),
        ).pipe(Effect.orDie)
        // An imported conversation has no parent session, the only thing the transfer looks up.
        return yield* transfer
          .import({ data, location: data.info.location })
          .pipe(Effect.catchTag("Session.NotFoundError", Effect.die))
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Session.node, SessionTransfer.node],
})

export function defaultRoots(): Roots {
  return {
    claude: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    codex: process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  }
}

/** The ID a conversation is imported as, so importing it again finds the same session. */
export function sessionID(source: Source, id: string) {
  return Session.ID.make(`ses_${source === "claude-code" ? "claude" : "codex"}_${id.replace(/[^A-Za-z0-9-]/g, "")}`)
}

/** Every conversation both agents keep, newest first, read from the head and tail of each file only. */
export async function discover(roots: Roots): Promise<Entry[]> {
  const [claude, codex] = await Promise.all([claudeFiles(roots), codexFiles(roots)])
  const entries = await Promise.all([
    ...claude.map((file) => summarize("claude-code", file)),
    ...codex.map((file) => summarize("codex", file)),
  ])
  return entries.filter((entry): entry is Entry => entry !== undefined).sort((a, b) => b.updated - a.updated)
}

// ---- Transcripts ----

/** A conversation read from its agent's file, as encoded session messages. */
export interface Transcript {
  readonly title: string | undefined
  readonly directory: string
  readonly created: number
  readonly updated: number
  readonly messages: ReadonlyArray<Encoded>
}

type Encoded = Record<string, unknown>
type Json = Record<string, unknown>

/** Claude Code: one line per content block, grouped back into one step per API message; tool results fill calls. */
export function fromClaudeCode(text: string, id: string): Transcript {
  const lines = jsonLines(text)
  const messages: Encoded[] = []
  const calls = new Map<string, { part: Encoded; step: Encoded }>()
  let step: { apiID: string; message: Encoded } | undefined
  const folders: string[] = []
  let created = 0
  let updated = 0
  let firstPrompt: string | undefined
  for (const line of lines) {
    if (line.isSidechain === true) continue
    const at = time(line.timestamp) ?? updated
    if (typeof line.cwd === "string" && line.cwd) folders.push(line.cwd)
    if (line.type !== "user" && line.type !== "assistant") continue
    created = created || at
    updated = Math.max(updated, at)
    const message = record(line.message)
    if (!message) continue
    const content = message.content
    if (line.type === "user") {
      const results = Array.isArray(content) ? content.map(record).filter((block) => block?.type === "tool_result") : []
      for (const block of results) {
        const call = calls.get(String(block!.tool_use_id))
        if (!call) continue
        settle(call.part, toolResultText(block!.content), at)
        stepTime(call.step).completed = at
      }
      if (results.length > 0 || line.isMeta === true || line.isCompactSummary === true) continue
      const prompt = promptText(content)
      if (!prompt) continue
      firstPrompt ??= prompt
      step = undefined
      messages.push({ id: messageID("claude", id, line.uuid, messages.length), type: "user", text: prompt, time: { created: at } })
      continue
    }
    if (message.model === "<synthetic>") continue
    const apiID = typeof message.id === "string" ? message.id : String(line.uuid)
    if (!step || step.apiID !== apiID) {
      step = {
        apiID,
        message: {
          id: messageID("claude", id, line.uuid, messages.length),
          type: "assistant",
          agent: "build",
          model: { id: typeof message.model === "string" ? message.model : "claude", providerID: "anthropic" },
          content: [],
          time: { created: at, completed: at },
        },
      }
      messages.push(step.message)
    }
    const parts = step.message.content as Encoded[]
    stepTime(step.message).completed = at
    for (const block of Array.isArray(content) ? content.map(record) : []) {
      if (block?.type === "text" && typeof block.text === "string" && block.text.trim())
        parts.push({ type: "text", text: block.text })
      if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim())
        parts.push({ type: "reasoning", text: block.thinking })
      if (block?.type === "tool_use" && typeof block.id === "string") {
        const part = toolCall(block.id, String(block.name ?? "tool"), record(block.input) ?? {}, at)
        parts.push(part)
        calls.set(block.id, { part, step: step.message })
      }
    }
  }
  const titled = lines.findLast((line) => typeof line.customTitle === "string" || line.type === "summary")
  return {
    title: claudeTitle(titled) ?? clip(firstPrompt),
    directory: rootFolder(folders),
    created,
    updated,
    messages: messages.filter(nonEmpty),
  }
}

/** Codex: response items in order; a step ends where tool results came back and the model spoke again. */
export function fromCodex(text: string, id: string): Transcript {
  const lines = jsonLines(text)
  const messages: Encoded[] = []
  const calls = new Map<string, { part: Encoded; step: Encoded }>()
  let step: { message: Encoded; answered: boolean } | undefined
  const folders: string[] = []
  let model = "gpt-5-codex"
  let created = 0
  let updated = 0
  let firstPrompt: string | undefined
  const assistant = (at: number) => {
    if (step && !step.answered) return step.message
    const message = {
      id: messageID("codex", id, undefined, messages.length),
      type: "assistant",
      agent: "build",
      model: { id: model, providerID: "openai" },
      content: [],
      time: { created: at, completed: at },
    }
    messages.push(message)
    step = { message, answered: false }
    return message
  }
  for (const line of lines) {
    const at = time(line.timestamp) ?? updated
    const payload = record(line.payload)
    if (line.type === "session_meta" && payload) {
      if (typeof payload.cwd === "string" && payload.cwd) folders.push(payload.cwd)
      continue
    }
    if (line.type === "turn_context" && payload) {
      if (typeof payload.model === "string") model = payload.model
      if (typeof payload.cwd === "string" && payload.cwd) folders.push(payload.cwd)
      continue
    }
    // Rollouts written before Codex wrapped its items carry them bare.
    const item = line.type === "response_item" ? payload : line.payload === undefined ? line : undefined
    if (!item || typeof item.type !== "string") continue
    created = created || at
    updated = Math.max(updated, at)
    if (item.type === "message") {
      const said = codexText(item.content)
      if (item.role === "user") {
        if (!said || isCodexContext(said)) continue
        firstPrompt ??= said
        step = undefined
        messages.push({ id: messageID("codex", id, undefined, messages.length), type: "user", text: said, time: { created: at } })
      }
      if (item.role === "assistant" && said) {
        const message = assistant(at)
        ;(message.content as Encoded[]).push({ type: "text", text: said })
        stepTime(message).completed = at
      }
      continue
    }
    if (item.type === "reasoning") {
      const summary = (Array.isArray(item.summary) ? item.summary.map(record) : [])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .filter(Boolean)
        .join("\n\n")
      if (summary) (assistant(at).content as Encoded[]).push({ type: "reasoning", text: summary })
      continue
    }
    const call = codexCall(item)
    if (call) {
      const message = assistant(at)
      const part = toolCall(call.id, call.name, call.input, at)
      ;(message.content as Encoded[]).push(part)
      calls.set(call.id, { part, step: message })
      continue
    }
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      const done = calls.get(String(item.call_id))
      if (!done) continue
      settle(done.part, codexOutput(item.output), at)
      stepTime(done.step).completed = at
      if (step && step.message === done.step) step.answered = true
    }
  }
  return { title: clip(firstPrompt), directory: rootFolder(folders), created, updated, messages: messages.filter(nonEmpty) }
}

function encodeTranscript(input: Schema.ImportInput, transcript: Transcript, directory: string) {
  const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  const updated = transcript.updated || Date.now()
  return {
    info: {
      id: sessionID(input.source, input.id),
      projectID: "global",
      cost: 0,
      tokens: zero,
      // The app lists a session at the end of its last run, and marks one nobody has seen.
      time: { created: transcript.created || Date.now(), updated, idle: updated, viewed: updated },
      title: transcript.title,
      location: { directory },
      metadata: { "closecode.import": { source: input.source, id: input.id, directory: transcript.directory } },
    },
    messages: transcript.messages,
  }
}

// ---- Files ----

async function claudeFiles(roots: Roots) {
  const projects = path.join(roots.claude, "projects")
  const folders = await readdir(projects, { withFileTypes: true }).catch(() => [])
  const lists = await Promise.all(
    folders
      .filter((folder) => folder.isDirectory())
      .map(async (folder) => {
        const dir = path.join(projects, folder.name)
        const files = await readdir(dir, { withFileTypes: true }).catch(() => [])
        return files.filter((file) => file.isFile() && file.name.endsWith(".jsonl")).map((file) => path.join(dir, file.name))
      }),
  )
  return lists.flat()
}

async function codexFiles(roots: Roots) {
  const lists = await Promise.all(
    ["sessions", "archived_sessions"].map((name) =>
      readdir(path.join(roots.codex, name), { recursive: true, withFileTypes: true })
        .then((files) =>
          files
            .filter((file) => file.isFile() && file.name.startsWith("rollout-") && file.name.endsWith(".jsonl"))
            .map((file) => path.join(file.parentPath, file.name)),
        )
        .catch(() => []),
    ),
  )
  return lists.flat()
}

/** The file of one conversation: Claude Code names it after the session, Codex ends its name with it. */
async function locate(roots: Roots, input: Schema.ImportInput) {
  const files = input.source === "claude-code" ? await claudeFiles(roots) : await codexFiles(roots)
  const name = `${input.id}.jsonl`
  return files.find((file) => path.basename(file) === name || path.basename(file).endsWith(`-${name}`))
}

const HEAD = 256 * 1024
// A first message with a pasted image is a single line of several megabytes.
const LONG_HEAD = 32 * 1024 * 1024
const TAIL = 64 * 1024

async function summarize(source: Source, file: string): Promise<Entry | undefined> {
  const info = await stat(file).catch(() => undefined)
  if (!info) return undefined
  const handle = await open(file, "r").catch(() => undefined)
  if (!handle) return undefined
  const read = async (start: number, length: number) => {
    const buffer = Buffer.alloc(Math.max(0, Math.min(length, info.size - start)))
    await handle.read(buffer, 0, buffer.length, start)
    return buffer.toString("utf8")
  }
  const fallback = path.basename(file, ".jsonl").replace(/^rollout-.*?-(?=[0-9a-f]{8}-)/, "")
  // Whole lines only: the head's last and the tail's first may be cut.
  const begin = async (length: number) => {
    const text = await read(0, length)
    const headText = info.size > length ? text.slice(0, text.lastIndexOf("\n") + 1) : text
    const transcript = source === "claude-code" ? fromClaudeCode(headText, fallback) : fromCodex(headText, fallback)
    if (!transcript.directory || !transcript.messages.some((message) => message.type === "user")) return undefined
    return { headText, transcript }
  }
  const begun = (await begin(HEAD)) ?? (info.size > HEAD ? await begin(LONG_HEAD) : undefined)
  const tail = info.size > HEAD ? await read(info.size - TAIL, TAIL) : ""
  await handle.close()
  if (!begun) return undefined
  const { headText, transcript } = begun
  const tailText = tail.slice(tail.indexOf("\n") + 1)
  const lines = jsonLines(headText)
  const id =
    source === "claude-code"
      ? (lines.find((line) => typeof line.sessionId === "string")?.sessionId as string | undefined) ?? fallback
      : (record(lines.find((line) => line.type === "session_meta")?.payload)?.id as string | undefined) ?? fallback
  const titled =
    source === "claude-code"
      ? jsonLines(tailText).findLast((line) => typeof line.customTitle === "string" || line.type === "summary")
      : undefined
  return {
    source,
    id,
    title: claudeTitle(titled) ?? transcript.title ?? id,
    // The head gives the folder it started in; the folders named near the end say where it went on.
    directory: rootFolder([transcript.directory, ...tailFolders(source, tailText)]),
    updated: info.mtimeMs,
    size: info.size,
  }
}

/**
 * The folder a conversation works in, from every folder its lines name, oldest first. The last one wins (a
 * conversation moved out of a scratch folder goes on where it moved), raised to the parent the conversation stood
 * in most often: a shell that went `cd packages/core` doesn't make that subfolder the project, and a passing `cd ~`
 * doesn't make it the home folder.
 * Git Bash spells `C:\x` as `/c/x`; it is read back as Windows' own.
 */
function rootFolder(folders: ReadonlyArray<string>) {
  const native = folders.map(nativeFolder)
  const last = native.at(-1)
  if (!last) return ""
  const key = (folder: string) => {
    const slashed = folder.replaceAll("\\", "/").replace(/\/+$/, "")
    return process.platform === "win32" ? slashed.toLowerCase() : slashed
  }
  const end = key(last)
  const counts = new Map<string, { folder: string; count: number }>()
  for (const folder of native) {
    const k = key(folder)
    if (end !== k && !end.startsWith(k + "/")) continue
    const seen = counts.get(k)
    counts.set(k, { folder: seen?.folder ?? folder, count: (seen?.count ?? 0) + 1 })
  }
  // Ties go to the higher folder.
  return [...counts.values()].reduce((top, item) =>
    item.count > top.count || (item.count === top.count && key(item.folder).length < key(top.folder).length) ? item : top,
  ).folder
}

function nativeFolder(folder: string) {
  if (process.platform !== "win32") return folder
  const bash = /^\/([a-zA-Z])(\/.*)?$/.exec(folder)
  return bash ? `${bash[1]!.toUpperCase()}:${(bash[2] ?? "/").replaceAll("/", "\\")}` : folder
}

async function isDirectory(directory: string) {
  if (!directory || !path.isAbsolute(directory)) return false
  return stat(directory)
    .then((info) => info.isDirectory())
    .catch(() => false)
}

// ---- Helpers ----

const decodeLine = EffectSchema.decodeUnknownOption(EffectSchema.fromJsonString(EffectSchema.Unknown))

function jsonLines(text: string): Json[] {
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return []
    const value = decodeLine(line)
    const parsed = value._tag === "Some" ? record(value.value) : undefined
    return parsed ? [parsed] : []
  })
}

function record(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined
}

function time(value: unknown) {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN
  return Number.isFinite(at) ? at : undefined
}

function stepTime(message: Encoded) {
  return message.time as { created: number; completed: number }
}

// Message IDs only need to be unique; a conversation's own line IDs keep a re-import's IDs stable.
function messageID(prefix: string, conversation: string, line: unknown, index: number) {
  const tail = typeof line === "string" && line ? line : String(index)
  return `msg_${prefix}_${conversation}_${tail}`.replace(/[^A-Za-z0-9_-]/g, "")
}

// A tool result is kept up to this size: past it, a replayed transcript would fill the model's context.
const RESULT_LIMIT = 30_000

function toolCall(id: string, name: string, input: Json, at: number): Encoded {
  return {
    type: "tool",
    id,
    name,
    state: { status: "completed", input, content: [{ type: "text", text: "(no result recorded)" }] },
    time: { created: at, completed: at },
  }
}

function settle(part: Encoded, result: string, at: number) {
  const state = part.state as Json
  const text = result.length > RESULT_LIMIT ? `${result.slice(0, RESULT_LIMIT)}\n… (truncated on import)` : result
  part.state = { status: "completed", input: state.input, content: [{ type: "text", text: text || "(empty)" }] }
  ;(part.time as Json).completed = at
}

function nonEmpty(message: Encoded) {
  return message.type !== "assistant" || (message.content as unknown[]).length > 0
}

function clip(text: string | undefined) {
  if (!text) return undefined
  const line = text.trim().split("\n")[0]!.trim()
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

function claudeTitle(line: Json | undefined) {
  if (!line) return undefined
  if (typeof line.customTitle === "string" && line.customTitle.trim()) return line.customTitle.trim()
  if (typeof line.summary === "string" && line.summary.trim()) return line.summary.trim()
  return undefined
}

// What Claude Code puts in a user turn besides the person's words: slash command echoes, local command output and
// reminders it adds for the model.
const CLAUDE_NOISE = /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr)>/
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g

function promptText(content: unknown) {
  const parts = typeof content === "string" ? [content] : Array.isArray(content) ? content.map(blockText) : []
  const text = parts
    .filter((part) => !CLAUDE_NOISE.test(part))
    .map((part) => part.replace(REMINDER, "").trim())
    .filter(Boolean)
    .join("\n\n")
  return text.startsWith("Caveat: The messages below were generated") ? "" : text
}

function blockText(block: unknown) {
  const value = record(block)
  if (value?.type === "text" && typeof value.text === "string") return value.text
  if (value?.type === "image") return "[image]"
  return ""
}

function toolResultText(content: unknown) {
  if (typeof content === "string") return content
  return (Array.isArray(content) ? content.map(blockText) : []).filter(Boolean).join("\n")
}

function codexText(content: unknown) {
  return (Array.isArray(content) ? content.map(record) : [])
    .map((part) => (typeof part?.text === "string" ? part.text : part?.type === "input_image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n\n")
    .trim()
}

// What Codex adds to a user turn for the model: the environment, the instructions files and the sandbox rules.
function isCodexContext(text: string) {
  return (
    /^<(environment_context|user_instructions|permissions instructions|developer_instructions|turn_aborted|user_shell_command)\b/.test(text) ||
    text.startsWith("# AGENTS.md instructions")
  )
}

function codexCall(item: Json): { id: string; name: string; input: Json } | undefined {
  if (typeof item.call_id !== "string") return undefined
  if (item.type === "function_call") {
    const args = typeof item.arguments === "string" ? jsonLines(item.arguments)[0] : record(item.arguments)
    return { id: item.call_id, name: String(item.name ?? "tool"), input: args ?? { arguments: item.arguments } }
  }
  if (item.type === "custom_tool_call")
    return { id: item.call_id, name: String(item.name ?? "tool"), input: { input: item.input } }
  if (item.type === "local_shell_call")
    return { id: item.call_id, name: "shell", input: { command: record(item.action)?.command } }
  return undefined
}

// Older Codex releases wrapped a function's output as JSON with an `output` field.
function codexOutput(output: unknown) {
  if (typeof output !== "string") return toolResultText(record(output)?.content ?? "")
  const wrapped = output.startsWith("{") ? record(jsonLines(output)[0]) : undefined
  return typeof wrapped?.output === "string" ? wrapped.output : output
}

function chunks<T>(items: T[], size: number) {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))
}

function tailFolders(source: Source, text: string) {
  return jsonLines(text).flatMap((line) => {
    const cwd = source === "claude-code" ? line.cwd : line.type === "turn_context" ? record(line.payload)?.cwd : undefined
    return typeof cwd === "string" && cwd ? [cwd] : []
  })
}
