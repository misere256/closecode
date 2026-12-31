export * as MemoryNotes from "./memory-notes.js"

// CloseCode (see FORK.md): where the notes agents keep live, and how Settings › Personalization reads and edits them.
// `<data>/files/memory` holds what is true everywhere (the user, their preferences). Each project has a folder of its
// own under `projects/`, loaded only in that project's sessions, so one project's notes never fill another's context.
// Every folder has a MEMORY.md index, one line per note.

import path from "node:path"
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { Customize } from "@opencode/schema/customize"
import { Hash } from "@opencode/util/hash"
import { Slug } from "./util/slug.js"

/** Marks the daily maintenance session, which nobody sees, so nothing in it may wait for an answer. */
export const MAINTENANCE_KEY = "homeMemoryMaintenance"

export const isMaintenance = (metadata: Readonly<Record<string, unknown>> | undefined) =>
  metadata?.[MAINTENANCE_KEY] === true

export const INDEX = "MEMORY.md"
const PROJECTS = "projects"
/** Beyond this a note is listed but not sent to the settings page. */
const EDITABLE_BYTES = 256_000

export const general = (data: string) => path.join(data, "files", "memory")

/**
 * A project's own folder. Named after its main checkout, so worktrees share it and turning a folder into a Git
 * repository later doesn't lose it; the hash keeps two projects with the same folder name apart. None for sessions
 * without a project: they start in the home folder or in a scratch folder of the app.
 */
export function project(input: { readonly data: string; readonly home: string; readonly canonical: string }) {
  const canonical = path.resolve(input.canonical)
  if (canonical === path.resolve(input.home) || inside(path.join(input.data, "scratch"), canonical)) return undefined
  const identity = process.platform === "win32" ? canonical.toLowerCase() : canonical
  return path.join(
    general(input.data),
    PROJECTS,
    `${Slug.make(path.basename(canonical), "project")}-${Hash.fast(identity).slice(0, 8)}`,
  )
}

export async function read(scope: Customize.Scope, directory: string) {
  const files = await list(directory, scope === "global")
  const index = await text(path.join(directory, INDEX))
  const notes = await Promise.all(
    files.map(async (name) => {
      const file = path.join(directory, name)
      const small = await stat(file).then(
        (info) => info.size <= EDITABLE_BYTES,
        () => false,
      )
      const content = small ? await text(file) : null
      return Customize.Note.make({ name, title: title(name, index, content ?? ""), text: content })
    }),
  )
  return Customize.Memory.make({
    scope,
    directory,
    notes: notes.sort((a, b) => a.title.localeCompare(b.title)),
  })
}

/** Writes a note and lists it in the folder's index, without which agents would not know it exists. */
export async function save(directory: string, input: Omit<typeof Customize.NoteInput.Type, "scope">) {
  const name = input.name ?? (await freeName(directory, input.title))
  const file = resolve(directory, name)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${input.text.trimEnd()}\n`)
  const index = await text(path.join(directory, INDEX))
  const label = input.title.replace(/\s+/g, " ").replace(/[[\]]/g, "").trim()
  const lines = index.split(/\r?\n/)
  const existing = lines.findIndex((line) => linked(line, name))
  const updated =
    existing === -1
      ? `${index.trimEnd()}${index.trim() === "" ? "" : "\n"}${entry(label, name, input.text)}`
      : lines
          .map((line, at) => (at === existing ? line.replace(/\[[^\]]*\](?=\()/, () => `[${label}]`) : line))
          .join("\n")
          .trimEnd()
  await writeFile(path.join(directory, INDEX), `${updated}\n`)
}

/** Every note as it is on disk, with its line of the index: what another computer needs to list it the same way. */
export async function copies(directory: string, skipProjects: boolean) {
  const index = await text(path.join(directory, INDEX))
  return Promise.all(
    (await list(directory, skipProjects)).map(async (name) => {
      const content = await text(path.join(directory, name))
      const line = index.split(/\r?\n/).find((item) => linked(item, name))
      return { name, title: title(name, index, content), text: content, line }
    }),
  )
}

/** Writes a note from elsewhere under its own name. Its line joins the index, unless the note is listed already. */
export async function put(directory: string, input: { name: string; text: string; line: string | undefined }) {
  const file = resolve(directory, input.name)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, input.text)
  const index = await text(path.join(directory, INDEX))
  if (index.split(/\r?\n/).some((line) => linked(line, input.name))) return
  const given = input.line?.replace(/\s+/g, " ").trim()
  const line =
    given && linked(given, input.name) ? given : entry(title(input.name, "", input.text), input.name, input.text)
  await writeFile(path.join(directory, INDEX), `${index.trimEnd()}${index.trim() === "" ? "" : "\n"}${line}\n`)
}

export async function remove(directory: string, name: string) {
  await rm(resolve(directory, name), { force: true })
  const index = await text(path.join(directory, INDEX))
  if (index === "") return
  const kept = index.split(/\r?\n/).filter((line) => !linked(line, name))
  await writeFile(path.join(directory, INDEX), `${kept.join("\n").trimEnd()}\n`)
}

/** Where a note is, refusing the index itself and anything outside the folder. */
function resolve(directory: string, name: string) {
  const file = path.resolve(directory, name)
  if (!inside(directory, file) || file.toLowerCase() === path.join(directory, INDEX).toLowerCase())
    throw new Error("Invalid note name")
  return file
}

function inside(parent: string, child: string) {
  const relative = path.relative(parent, child)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/** The Markdown notes of a folder, `/` between folders. The general memory leaves the projects' own out. */
async function list(directory: string, skipProjects: boolean) {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true }).catch(() => [])
  return entries.flatMap((item) => {
    if (!item.isFile() || !item.name.endsWith(".md")) return []
    const name = path.relative(directory, path.join(item.parentPath, item.name)).replaceAll("\\", "/")
    return name === INDEX || (skipProjects && name.startsWith(`${PROJECTS}/`)) ? [] : [name]
  })
}

const text = (file: string) => readFile(file, "utf8").catch(() => "")

/** Whether an index line links to the note. */
function linked(line: string, name: string) {
  return [...line.matchAll(/\]\(\s*<?([^)>]+)>?\s*\)/g)].some((match) => {
    const target = match[1]!.trim().replaceAll("\\", "/").replace(/^\.\//, "")
    return target === name || target === encodeURI(name)
  })
}

function title(name: string, index: string, content: string) {
  const line = index.split(/\r?\n/).find((item) => linked(item, name))
  const label = line && /\[([^\]]+)\]\(/.exec(line)?.[1]
  if (label) return label
  return /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? name.replace(/\.md$/, "")
}

const SUMMARY = 120

/** A new note's index line: its title, its file, and its first words so agents can tell when to read it. */
function entry(label: string, name: string, content: string) {
  const first = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, "").trim())
    .find((line) => line !== "" && line !== label)
  if (!first) return `- [${label}](${name})`
  return `- [${label}](${name}): ${first.length > SUMMARY ? `${first.slice(0, SUMMARY)}…` : first}`
}

async function freeName(directory: string, label: string) {
  const taken = new Set((await list(directory, false)).map((name) => name.toLowerCase()))
  return `${Slug.unique(Slug.make(label, "note"), (slug) => taken.has(`${slug}.md`) || `${slug}.md` === INDEX.toLowerCase())}.md`
}
