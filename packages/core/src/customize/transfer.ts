export * as CustomizeTransfer from "./transfer.js"

// CloseCode (see FORK.md): takes a config, or parts of it, to another computer. Every part is an item the user can pick
// on its own: a file or folder of the config directory, or an entry of the config file. Accounts are not part of it, and
// the keys a config file holds are left out unless asked for: `<SECRET>` marks where they were.

import path from "node:path"
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import type { Customize as Schema } from "@opencode/schema/customize"
import { isRecord } from "@opencode/util/record"
import { applyEdits, modify } from "jsonc-parser"
import { ConfigMarkdown } from "../config/markdown.js"
import { ConfigNormalize } from "../config/normalize.js"
import { Customize } from "../customize.js"
import { MemoryNotes } from "../memory-notes.js"
import { CustomizeProviders } from "./providers.js"

export type Item = Schema.TransferItem
type Entry = Schema.TransferEntry
type File = Schema.TransferFile

export const SECRET = "<SECRET>"
const FORMAT = { formattingOptions: { tabSize: 2, insertSpaces: true } }
/** The names a kind's folder can have; new files go to the last. */
const FOLDERS = {
  agent: ["agent", "agents"],
  command: ["command", "commands"],
  skill: ["skill", "skills"],
  plugin: ["plugin", "plugins"],
  theme: ["themes"],
} as const
type FolderKind = keyof typeof FOLDERS
const IGNORED = new Set(["node_modules", ".git", ".DS_Store"])
/** A larger file, such as a model or a video next to a skill, is left out. */
const MAX_FILE_BYTES = 10_000_000
/** In the config file but not a setting: each entry is an item of its own, or means nothing elsewhere. */
const NOT_SETTINGS = new Set(["$schema", "providers", "plugins", "mcp"])

/** Everything a scope holds, as it is on disk: with its keys. */
export async function collect(roots: Customize.Roots, scope: Schema.Scope): Promise<Item[]> {
  const directory = Customize.configDirectory(roots, scope)
  const instructions = await Customize.readText(Customize.instructionsPath(roots, scope))
  const memory = roots.memory?.[scope]
  const notes = memory ? await MemoryNotes.copies(memory, scope === "global") : []
  return [
    ...(instructions?.trim()
      ? [{ kind: "instructions" as const, name: "AGENTS.md", files: [{ path: "AGENTS.md", content: instructions }] }]
      : []),
    ...(await markdown(directory, "agent")),
    ...(await folders(directory, "skill")),
    ...(await markdown(directory, "command")),
    ...notes.map((note) => ({
      kind: "memory" as const,
      name: note.name,
      files: [{ path: note.name, content: note.text }],
      value: { title: note.title, line: note.line },
    })),
    ...configItems((await Customize.readConfig(await Customize.configPath(roots, scope))).value),
    ...(await folders(directory, "plugin")),
    ...(await folders(directory, "theme")),
  ]
}

export async function list(roots: Customize.Roots, scope: Schema.Scope): Promise<Entry[]> {
  return (await collect(roots, scope)).map((item) => ({ ...describe(item), secrets: hidden(item) !== item }))
}

export async function exported(
  roots: Customize.Roots,
  input: { scope: Schema.Scope; items?: readonly { kind: string; name: string }[]; secrets?: boolean },
): Promise<Item[]> {
  const wanted = input.items && new Set(input.items.map(key))
  const items = (await collect(roots, input.scope)).filter((item) => !wanted || wanted.has(key(item)))
  return input.secrets ? items : items.map(hidden)
}

/** Says what each item would change here and, with `apply`, writes them after copying what they replace to `backups`. */
export async function imported(
  roots: Customize.Roots,
  input: { scope: Schema.Scope; items: readonly Item[]; apply: boolean },
  backups: string,
): Promise<{ entries: Entry[]; backup?: string }> {
  const current = new Map((await collect(roots, input.scope)).map((item) => [key(item), item]))
  const found = input.items.map((given) => check(given, current.get(key(given)), roots, input.scope))
  if (!input.apply) return { entries: found.map((item) => item.entry) }

  const replaced = found.flatMap((item) => (item.entry.status === "different" && item.current ? [item.current] : []))
  const backup = replaced.length > 0 ? await save(backups, input.scope, replaced, input.scope === "project" ? roots.project : undefined) : undefined
  const changes = found.filter((item) => item.entry.status === "new" || item.entry.status === "different")
  const config = changes.filter((item) => inConfig(item.item))
  const failures = new Map<Item, string>()
  const attempt = async (items: readonly Item[], run: () => Promise<void>) => {
    await run().catch((cause: unknown) => {
      for (const item of items) failures.set(item, cause instanceof Error ? cause.message : String(cause))
    })
  }
  // One write for the config file, so the server reloads it once.
  if (config.length > 0)
    await attempt(
      config.map((item) => item.item),
      async () =>
        Customize.editConfig(await Customize.configPath(roots, input.scope), (text) =>
          config.reduce((next, item) => writeEntry(next, item.item), text),
        ),
    )
  for (const { item } of changes) if (!inConfig(item)) await attempt([item], () => writeFiles(roots, input.scope, item))
  return {
    entries: found.map(({ item, entry }): Entry => {
      const error = failures.get(item)
      return error === undefined ? entry : { ...entry, status: "failed", error }
    }),
    ...(backup ? { backup } : {}),
  }
}

const key = (item: { kind: string; name: string }) => `${item.kind}:${item.name}`

/** Whether the item is an entry of the config file; the others are files. */
const inConfig = (item: Item) => item.files === undefined

async function save(directory: string, scope: Schema.Scope, items: Item[], project?: string) {
  const now = new Date()
  const file = path.join(directory, `config-${now.toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 4)}.json`)
  await mkdir(directory, { recursive: true })
  // It has the keys the config file had: only the user can read it.
  await writeFile(
    file,
    JSON.stringify({ format: "closecode-config", version: 1, created: now.toISOString(), scope, project, items }, null, 2),
    { mode: 0o600 },
  )
  return file
}

/** An item from a file, made ready to write, against what is here under its name. */
function check(
  given: Item,
  current: Item | undefined,
  roots: Customize.Roots,
  scope: Schema.Scope,
): { item: Item; current: Item | undefined; entry: Entry } {
  const failed = (error: string) => ({
    item: given,
    current,
    entry: { ...describe(given), secrets: false, status: "failed" as const, error },
  })
  if (given.kind === "memory" && !roots.memory?.[scope]) return failed("memory-off")
  const item = inConfig(given) ? readEntry(given, current) : isSafe(given) ? given : undefined
  if (!item) return failed("invalid")
  const status = !current ? "new" : covers(current, item) ? "same" : "different"
  return { item, current, entry: { ...describe(item), secrets: marked(item.value), status } }
}

/** Whether what is here already has all the item brings. */
function covers(current: Item, item: Item) {
  if (inConfig(current) !== inConfig(item)) return false
  if (!item.files) return isDeepStrictEqual(plain(merged(current.value, item)), plain(current.value))
  const here = new Map(current.files?.map((file) => [file.path, file]))
  return item.files.every((file) => {
    const other = here.get(file.path)
    return !!other && !!other.binary === !!file.binary && sameText(other.content, file.content)
  })
}

const sameText = (a: string, b: string) => a.replace(/\r\n/g, "\n").trimEnd() === b.replace(/\r\n/g, "\n").trimEnd()

const plain = (value: unknown): unknown => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

// ---- Files ----

/** The Markdown files of a kind, named by their path without its extension, as OpenCode names them. */
async function markdown(directory: string, kind: "agent" | "command"): Promise<Item[]> {
  const found = await Promise.all(
    FOLDERS[kind].map(async (folder) => {
      const files = await readFolder(path.join(directory, folder))
      return files
        .filter((file) => file.path.endsWith(".md") && !file.binary)
        .map((file) => ({ kind, name: file.path.slice(0, -".md".length), files: [file] }))
    }),
  )
  return byName(found.flat())
}

/** What a kind's folder holds, one item for each file or folder in it. */
async function folders(directory: string, kind: "skill" | "plugin" | "theme"): Promise<Item[]> {
  const found = await Promise.all(
    FOLDERS[kind].map(async (folder) => {
      const base = path.join(directory, folder)
      const entries = await readdir(base, { withFileTypes: true }).catch(() => [])
      const items = await Promise.all(
        entries
          .filter((entry) => !IGNORED.has(entry.name))
          .map(async (entry): Promise<Item[]> => {
            const target = path.join(base, entry.name)
            const directory = await stat(target).then(
              (info) => info.isDirectory(),
              () => undefined,
            )
            if (directory === undefined || (kind === "plugin" ? false : directory !== (kind === "skill"))) return []
            const files = directory ? await readFolder(target) : await readOne(target, entry.name)
            return files.length > 0 ? [{ kind, name: entry.name, files }] : []
          }),
      )
      return items.flat()
    }),
  )
  return byName(found.flat())
}

/** The last of two folders with the same name wins, as when they are loaded. */
function byName(items: Item[]) {
  return [...new Map(items.map((item) => [item.name, item])).values()].sort((a, b) => a.name.localeCompare(b.name))
}

async function readFolder(directory: string, parent = ""): Promise<File[]> {
  const entries = await readdir(path.join(directory, parent), { withFileTypes: true }).catch(() => [])
  const files = await Promise.all(
    entries
      .filter((entry) => !IGNORED.has(entry.name))
      .map(async (entry) => {
        const relative = parent ? `${parent}/${entry.name}` : entry.name
        if (entry.isDirectory()) return readFolder(directory, relative)
        // A link inside a folder can lead anywhere, even back up: what it points to stays here.
        return entry.isFile() ? readOne(path.join(directory, relative), relative) : []
      }),
  )
  return files.flat()
}

async function readOne(file: string, name: string): Promise<File[]> {
  if ((await stat(file)).size > MAX_FILE_BYTES) return []
  const bytes = await readFile(file)
  const content = bytes.toString("utf8")
  return Buffer.from(content, "utf8").equals(bytes)
    ? [{ path: name, content }]
    : [{ path: name, binary: true, content: bytes.toString("base64") }]
}

/** A path from a file someone else may have written: it has to stay inside its folder, on every system. */
function isInside(name: string) {
  return (
    name.length <= 400 &&
    !/[\\:*?"<>|\u0000-\u001f]/.test(name) &&
    name.split("/").every((part) => part !== "" && !/^\.+$/.test(part) && !/[. ]$/.test(part))
  )
}

function isSafe(item: Item) {
  const files = item.files ?? []
  if (files.length === 0 || !isInside(item.name) || !files.every((file) => isInside(file.path))) return false
  if (item.kind === "instructions") return files.length === 1
  if (item.kind === "memory") return files.length === 1 && item.name.endsWith(".md") && !files[0]!.binary
  if (item.kind === "agent" || item.kind === "command")
    return files.length === 1 && files[0]!.path === `${item.name}.md` && !files[0]!.binary
  if (item.kind === "theme") return files.length === 1 && files[0]!.path === item.name
  return (item.kind === "skill" || item.kind === "plugin") && !item.name.includes("/")
}

async function writeFiles(roots: Customize.Roots, scope: Schema.Scope, item: Item) {
  const files = item.files ?? []
  if (item.kind === "memory") {
    const line = isRecord(item.value) && typeof item.value.line === "string" ? item.value.line : undefined
    await MemoryNotes.put(Customize.memoryDirectory(roots, scope), { name: item.name, text: files[0]!.content, line })
    return
  }
  const base = item.kind === "instructions" ? undefined : await folderOf(roots, scope, item)
  for (const file of files) {
    const target = base ? path.join(base, file.path) : Customize.instructionsPath(roots, scope)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, file.binary ? Buffer.from(file.content, "base64") : file.content)
  }
}

/** Where an item's files go: the folder that has it already, else the one new files go to. */
async function folderOf(roots: Customize.Roots, scope: Schema.Scope, item: Item) {
  const names = FOLDERS[item.kind as FolderKind]
  const directory = Customize.configDirectory(roots, scope)
  const own = item.kind === "skill" || (item.kind === "plugin" && item.files![0]!.path !== item.name)
  const has = await Promise.all(
    names.map((name) =>
      stat(path.join(directory, name, own ? item.name : item.files![0]!.path)).then(
        () => true,
        () => false,
      ),
    ),
  )
  const base = path.join(directory, has.includes(true) ? names[has.lastIndexOf(true)]! : names[names.length - 1]!)
  return own ? path.join(base, item.name) : base
}

// ---- Entries of the config file ----

/** The entries of a config file, in the format OpenCode writes now whatever the file is in. */
function configItems(raw: Record<string, unknown>): Item[] {
  const normalized = ConfigNormalize.normalize(raw)
  if (normalized.type === "rejected") return []
  const value = normalized.encoded
  const mcp = isRecord(value.mcp) ? value.mcp : {}
  return [
    ...records(mcp.servers).map(([name, entry]) => ({ kind: "server" as const, name, value: entry })),
    ...(Array.isArray(value.plugins) ? value.plugins : []).flatMap((entry) => {
      const name = Customize.pluginName(entry)
      return name ? [{ kind: "plugin" as const, name, value: entry }] : []
    }),
    ...records(value.providers).map(([name, entry]) => ({ kind: "provider" as const, name, value: entry })),
    ...Object.entries(value)
      .filter(([name, entry]) => !NOT_SETTINGS.has(name) && entry !== undefined && !isEmpty(entry))
      .map(([name, entry]) => ({ kind: "setting" as const, name, value: entry })),
    ...(isRecord(mcp.timeout) ? [{ kind: "setting" as const, name: "mcp", value: { timeout: mcp.timeout } }] : []),
  ]
}

const records = (value: unknown) => Object.entries(isRecord(value) ? value : {})
const isEmpty = (value: unknown) => isRecord(value) && Object.keys(value).length === 0

/** An entry of a file to import, with the keys this computer has, when OpenCode can read it. */
function readEntry(item: Item, current: Item | undefined): Item | undefined {
  const restored = restore(item.value, current && inConfig(current) ? current.value : undefined)
  // A provider's key belongs to its account: a mark in its place would hide it.
  const value = item.kind === "provider" ? unmarked(restored) : restored
  const found = configItems(wrap(item, value)).filter((other) => key(other) === key(item))
  return found.length === 1 ? found[0] : undefined
}

function wrap(item: Item, value: unknown): Record<string, unknown> {
  if (item.kind === "server") return { mcp: { servers: { [item.name]: value } } }
  if (item.kind === "provider") return { providers: { [item.name]: value } }
  if (item.kind === "plugin") return { plugins: [value] }
  return item.kind === "setting" && !NOT_SETTINGS.has(item.name)
    ? { [item.name]: value }
    : item.name === "mcp"
      ? { mcp: value }
      : {}
}

/** What a setting becomes: a group of settings keeps those the item doesn't have. */
function merged(current: unknown, item: Item) {
  return item.kind === "setting" && isRecord(current) && isRecord(item.value)
    ? { ...current, ...item.value }
    : item.value
}

function writeEntry(text: string, item: Item) {
  // Several items are written one after the other: what the file has is read from the text each time.
  const value = Customize.parseConfig(text)
  const set = (from: string, target: (string | number)[], entry: unknown) =>
    applyEdits(from, modify(from, target, entry, FORMAT))
  if (item.kind === "server") return set(text, ["mcp", "servers", item.name], item.value)
  if (item.kind === "provider")
    return set(CustomizeProviders.remove(text, value, item.name), ["providers", item.name], item.value)
  if (item.kind === "plugin") {
    const plugins = Array.isArray(value.plugins) ? value.plugins : []
    const at = plugins.findIndex((entry) => Customize.pluginName(entry) === item.name)
    return set(text, ["plugins"], at === -1 ? [...plugins, item.value] : plugins.with(at, item.value))
  }
  if (!isRecord(item.value)) return set(text, [item.name], item.value)
  if (!isRecord(value[item.name])) return set(text, [item.name], item.value)
  return Object.entries(item.value).reduce((next, [name, entry]) => set(next, [item.name, name], entry), text)
}

// ---- What the user reads ----

const MAX_DETAIL = 200

function describe(given: Item) {
  const item = hidden(given)
  return { kind: item.kind, name: item.name, detail: clip(detail(item)), runs: runs(item) }
}

function detail(item: Item): string {
  const value = isRecord(item.value) ? item.value : {}
  if (item.kind === "server")
    return Array.isArray(value.command) ? value.command.join(" ") : typeof value.url === "string" ? value.url : ""
  if (item.kind === "provider") {
    const settings = isRecord(value.settings) ? value.settings : {}
    return typeof settings.baseURL === "string" ? settings.baseURL : ""
  }
  if (item.kind === "setting") return typeof item.value === "string" ? item.value : (JSON.stringify(item.value) ?? "")
  if (item.kind === "memory") return typeof value.title === "string" ? value.title : ""
  if (item.kind === "plugin" || item.kind === "theme") return ""
  const main = item.files?.find((file) => file.path === "SKILL.md") ?? item.files?.[0]
  if (!main || main.binary) return ""
  const content = item.kind === "instructions" ? undefined : ConfigMarkdown.parseOption(main.content)
  if (typeof content?.data.description === "string") return content.data.description
  return (content?.content ?? main.content).trim()
}

function runs(item: Item) {
  if (item.kind === "server" || item.kind === "plugin") return true
  if (item.kind !== "setting") return false
  return item.name === "shell" || commands(item.value)
}

/** Whether a setting names a program to start: a formatter, a language server or a way to sign in. */
function commands(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(commands)
  return isRecord(value) && Object.entries(value).some(([name, entry]) => name === "command" || commands(entry))
}

const clip = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL)}…` : line
}

// ---- Keys and passwords ----

const SECRET_NAME = /(?:key|token|secret|password|passwd|passphrase|authorization|credentials?|cookie)$/i
/** Groups whose values are often secret, whatever their names. */
const SECRET_GROUP = /^(?:headers|env|environment)$/
/** Read from the environment or a file: it says where the key is, not what it is. */
const REFERENCE = /^(?:Bearer |Basic )?\{(?:env|file):[^}]*\}$/
const SECRET_FLAG = /^--?[\w-]*(?:key|token|secret|password)$/i
const INLINE: readonly [RegExp, string][] = [
  [/(:\/\/)[^/?#\s@{]+@/g, `$1${SECRET}@`],
  [/([?&][\w-]*(?:key|token|secret|password|auth|sig|signature)=)(?!\{)[^&#\s]+/gi, `$1${SECRET}`],
  [/((?:^|\s)--?[\w-]*(?:key|token|secret|password)[= ])(?!\{)\S+/gi, `$1${SECRET}`],
  [/\b((?:Bearer|Basic) )(?!\{)[\w.~+/=-]{8,}/g, `$1${SECRET}`],
  [/\b(?:sk-|ghp_|gho_|github_pat_|glpat-|xox[abps]-|AIza|hf_|npm_)[\w-]{10,}/g, SECRET],
]

/** The same item without its keys, or the item itself when it has none. */
function hidden(item: Item): Item {
  if (item.kind === "memory" || !inConfig(item)) return item
  const value = hide(item.value)
  return isDeepStrictEqual(value, item.value) ? item : { ...item, value }
}

function hide(value: unknown, name = "", grouped = false): unknown {
  if (Array.isArray(value))
    return value.map((entry, at) =>
      typeof entry === "string" && typeof value[at - 1] === "string" && SECRET_FLAG.test(value[at - 1])
        ? hide(entry, "key")
        : hide(entry),
    )
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([field, entry]) => [field, hide(entry, field, SECRET_GROUP.test(name))]),
    )
  if (typeof value !== "string" || value === "" || REFERENCE.test(value)) return value
  if (grouped || SECRET_NAME.test(name)) return SECRET
  return INLINE.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), value)
}

/** Puts back the keys this computer has where the file has a mark for the same thing. */
function restore(value: unknown, current: unknown): unknown {
  if (typeof value === "string") {
    if (!value.includes(SECRET) || typeof current !== "string") return value
    return value === SECRET || hide(current) === value ? current : value
  }
  if (Array.isArray(value))
    return value.map((entry, at) => restore(entry, Array.isArray(current) ? current[at] : undefined))
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [name, restore(entry, isRecord(current) ? current[name] : undefined)]),
  )
}

function unmarked(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unmarked)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, entry]) => (entry === SECRET ? [] : [[name, unmarked(entry)]])),
  )
}

function marked(value: unknown): boolean {
  if (typeof value === "string") return value.includes(SECRET)
  if (Array.isArray(value)) return value.some(marked)
  return isRecord(value) && Object.values(value).some(marked)
}
