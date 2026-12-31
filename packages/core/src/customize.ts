export * as Customize from "./customize.js"

// CloseCode (see FORK.md): reads and writes what Settings › Personalization edits, in the same files OpenCode
// reads: AGENTS.md, skills/<name>/SKILL.md and the opencode.json(c) config, global (the config directory) or for the
// open project (its root, and its .opencode directory for skills and agents). Config edits go through jsonc-parser so comments
// and unrelated keys stay as they were. The server watches these files, so nothing here needs a reload.

import path from "node:path"
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { Effect } from "effect"
import matter from "gray-matter"
import { applyEdits, modify, parse } from "jsonc-parser"
import { Customize as Schema } from "@opencode/schema/customize"
import type { Mcp } from "@opencode/schema/mcp"
import { Config } from "./config.js"
import { ConfigMarkdown } from "./config/markdown.js"
import { CustomizeAgents } from "./customize/agents.js"
import { CustomizeProviders } from "./customize/providers.js"
import { MemoryNotes } from "./memory-notes.js"

export interface Roots {
  /** The global config directory (`~/.config/opencode`). */
  readonly global: string
  /** The open project's root, or none. */
  readonly project: string | undefined
  /** The folders agents keep notes in; none while memory is off. */
  readonly memory?: { readonly global: string; readonly project: string | undefined }
}

const CONFIG_NAMES = ["opencode.json", "opencode.jsonc"]
const FORMAT = { formattingOptions: { tabSize: 2, insertSpaces: true } }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

async function isFile(file: string) {
  return stat(file).then(
    (info) => info.isFile(),
    () => false,
  )
}

export async function readText(file: string) {
  return readFile(file, "utf8").catch((error: unknown) => {
    if (isRecord(error) && error.code === "ENOENT") return undefined
    throw error
  })
}

function root(roots: Roots, scope: Schema.Scope) {
  if (scope === "global") return roots.global
  if (!roots.project) throw new Error("No project is open")
  return roots.project
}

/** The config file a scope writes to: the last existing one OpenCode reads there (it wins), else opencode.json. */
export async function configPath(roots: Roots, scope: Schema.Scope) {
  const base = root(roots, scope)
  const directories = scope === "global" ? [base] : [base, path.join(base, ".opencode")]
  const candidates = directories.flatMap((directory) => CONFIG_NAMES.map((name) => path.join(directory, name)))
  const existing: string[] = []
  for (const candidate of candidates) if (await isFile(candidate)) existing.push(candidate)
  return existing.at(-1) ?? path.join(base, "opencode.json")
}

/** The directory OpenCode reads a scope's skills and agents from. */
export function configDirectory(roots: Roots, scope: Schema.Scope) {
  return scope === "global" ? roots.global : path.join(root(roots, scope), ".opencode")
}

export function memoryDirectory(roots: Roots, scope: Schema.Scope) {
  const directory = roots.memory?.[scope]
  if (!directory) throw new Error("No memory is kept here")
  return directory
}

export function instructionsPath(roots: Roots, scope: Schema.Scope) {
  return path.join(root(roots, scope), "AGENTS.md")
}

function skillsDir(roots: Roots, scope: Schema.Scope) {
  return path.join(configDirectory(roots, scope), "skills")
}

export async function readConfig(file: string) {
  const text = (await readText(file)) ?? "{}\n"
  return { text, value: parseConfig(text) }
}

export function parseConfig(text: string) {
  const value: unknown = parse(text, [], { allowTrailingComma: true })
  return isRecord(value) ? value : {}
}

export function editConfig(file: string, edit: (text: string, value: Record<string, unknown>) => string) {
  const write = async () => {
    const { text, value } = await readConfig(file)
    const updated = edit(text, value)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, updated.endsWith("\n") ? updated : `${updated}\n`)
  }
  return Effect.runPromise(Config.writing.withLock(path.dirname(file))(Effect.promise(write)))
}

export const pluginName = (entry: unknown) =>
  typeof entry === "string" ? entry : isRecord(entry) && typeof entry.package === "string" ? entry.package : undefined

async function readSkills(roots: Roots, scope: Schema.Scope) {
  const directory = skillsDir(roots, scope)
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const skills: Schema.Skill[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = path.join(directory, entry.name, "SKILL.md")
    const text = await readText(file)
    if (text === undefined) continue
    const content = ConfigMarkdown.parseOption(text)
    skills.push(
      Schema.Skill.make({
        scope,
        // Its folder names it, as for the skills agents load.
        name: entry.name,
        description: typeof content?.data.description === "string" ? content.data.description.trim() : "",
        body: content ? content.content.replace(/^\r?\n/, "") : text,
        path: file,
      }),
    )
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

async function readScope(roots: Roots, scope: Schema.Scope) {
  const file = await configPath(roots, scope)
  const { value } = await readConfig(file)
  const mcp = isRecord(value.mcp) ? value.mcp : {}
  const servers = isRecord(mcp.servers) ? mcp.servers : {}
  const plugins = [
    ...(Array.isArray(value.plugins) ? value.plugins : []),
    ...(Array.isArray(value.plugin) ? value.plugin : []),
  ]
  const instructions = instructionsPath(roots, scope)
  return {
    file,
    instructions: Schema.Instructions.make({ scope, path: instructions, text: (await readText(instructions)) ?? "" }),
    skills: await readSkills(roots, scope),
    agents: await CustomizeAgents.read(scope, configDirectory(roots, scope)),
    memory: roots.memory?.[scope] ? [await MemoryNotes.read(scope, roots.memory[scope])] : [],
    servers: Object.entries(servers).map(([name, config]) => Schema.Server.make({ scope, name, config })),
    plugins: plugins.flatMap((entry) => {
      const name = pluginName(entry)
      return name ? [Schema.Plugin.make({ scope, package: name })] : []
    }),
  }
}

export async function snapshot(roots: Roots, editable: boolean) {
  const scopes: Schema.Scope[] = roots.project ? ["global", "project"] : ["global"]
  const read = await Promise.all(scopes.map((scope) => readScope(roots, scope)))
  return Schema.Snapshot.make({
    editable,
    project: roots.project ?? null,
    instructions: read.map((item) => item.instructions),
    skills: read.flatMap((item) => item.skills),
    agents: read.flatMap((item) => item.agents),
    memory: read.flatMap((item) => item.memory),
    servers: read.flatMap((item) => item.servers),
    plugins: read.flatMap((item) => item.plugins),
    configPaths: { global: read[0]!.file, project: read[1]?.file ?? null },
  })
}

export async function saveInstructions(roots: Roots, input: typeof Schema.InstructionsInput.Type) {
  const file = instructionsPath(roots, input.scope)
  if (input.text.trim() === "") {
    // An empty AGENTS.md adds nothing; remove it rather than leave an empty file behind.
    await rm(file, { force: true })
    return
  }
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, input.text.endsWith("\n") ? input.text : `${input.text}\n`)
}

export async function saveSkill(roots: Roots, input: typeof Schema.SkillInput.Type) {
  const file = path.join(skillsDir(roots, input.scope), input.name, "SKILL.md")
  const current = await readText(file)
  const kept = current === undefined ? { data: { name: input.name } } : ConfigMarkdown.parse(current)
  const data = { ...kept.data, description: input.description.replace(/\s+/g, " ").trim() }
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, matter.stringify(`\n${input.body.trim()}\n`, data))
}

export async function removeSkill(roots: Roots, input: typeof Schema.SkillRef.Type) {
  const directory = skillsDir(roots, input.scope)
  const target = path.join(directory, input.name)
  // The name is checked against a plain folder-name pattern; this keeps the removal inside the skills folder anyway.
  if (path.dirname(target) !== directory) throw new Error("Invalid skill name")
  await rm(target, { recursive: true, force: true })
}

/** `taken` holds the ids agents already have, so a new one never changes a built-in agent or a plugin's. */
export async function saveAgent(roots: Roots, input: typeof Schema.AgentInput.Type, taken: ReadonlySet<string>) {
  await CustomizeAgents.save(configDirectory(roots, input.scope), input, taken)
}

export async function removeAgent(roots: Roots, input: typeof Schema.AgentRef.Type) {
  await CustomizeAgents.remove(configDirectory(roots, input.scope), input.id)
}

export async function saveNote(roots: Roots, input: typeof Schema.NoteInput.Type) {
  await MemoryNotes.save(memoryDirectory(roots, input.scope), input)
}

export async function removeNote(roots: Roots, input: typeof Schema.NoteRef.Type) {
  await MemoryNotes.remove(memoryDirectory(roots, input.scope), input.name)
}

export async function saveServer(roots: Roots, input: { scope: Schema.Scope; name: string; config: Mcp.ServerConfig }) {
  const file = await configPath(roots, input.scope)
  // Drop keys left undefined by decoding so the file only holds what the user set.
  const config: unknown = JSON.parse(JSON.stringify(input.config))
  await editConfig(file, (text) => applyEdits(text, modify(text, ["mcp", "servers", input.name], config, FORMAT)))
}

export async function removeServer(roots: Roots, input: typeof Schema.ServerRef.Type) {
  const file = await configPath(roots, input.scope)
  await editConfig(file, (text, value) => {
    const mcp = isRecord(value.mcp) ? value.mcp : {}
    if (!isRecord(mcp.servers) || !(input.name in mcp.servers)) return text
    return applyEdits(text, modify(text, ["mcp", "servers", input.name], undefined, FORMAT))
  })
}

export async function providers(roots: Roots) {
  const scopes: Schema.Scope[] = roots.project ? ["global", "project"] : ["global"]
  const read = await Promise.all(
    scopes.map(async (scope) =>
      CustomizeProviders.read(scope, (await readConfig(await configPath(roots, scope))).value),
    ),
  )
  return read.flat()
}

/** Writes a provider's settings, without its key, under `id`. */
export async function saveProvider(roots: Roots, id: string, input: typeof Schema.ProviderInput.Type) {
  await editConfig(await configPath(roots, input.scope), (text, value) =>
    CustomizeProviders.save(text, value, id, input),
  )
}

export async function removeProvider(roots: Roots, input: typeof Schema.ProviderRef.Type) {
  await editConfig(await configPath(roots, input.scope), (text, value) =>
    CustomizeProviders.remove(text, value, input.id),
  )
}

export async function addPlugin(roots: Roots, input: typeof Schema.PluginRef.Type) {
  const file = await configPath(roots, input.scope)
  const name = input.package.trim()
  await editConfig(file, (text, value) => {
    const current = Array.isArray(value.plugins) ? value.plugins : []
    if (current.some((entry) => pluginName(entry) === name)) return text
    return applyEdits(text, modify(text, ["plugins"], [...current, name], FORMAT))
  })
}

export async function removePlugin(roots: Roots, input: typeof Schema.PluginRef.Type) {
  const file = await configPath(roots, input.scope)
  await editConfig(file, (text, value) => {
    let updated = text
    for (const key of ["plugins", "plugin"]) {
      const current = value[key]
      if (!Array.isArray(current)) continue
      const kept = current.filter((entry) => pluginName(entry) !== input.package)
      if (kept.length !== current.length) updated = applyEdits(updated, modify(updated, [key], kept, FORMAT))
    }
    return updated
  })
}
