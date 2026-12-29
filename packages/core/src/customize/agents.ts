export * as CustomizeAgents from "./agents.js"

// CloseCode (see FORK.md): the agents Settings › Personalization creates and edits, as the agents/<id>.md files
// OpenCode reads. A file someone wrote keeps every setting the page doesn't show. OpenCode v1 files are left alone:
// adding a rule to one would change how the rest of it is read.

import path from "node:path"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import matter from "gray-matter"
import { Option, Schema } from "effect"
import { ConfigAgent } from "@opencode/schema/config/agent"
import { Customize } from "@opencode/schema/customize"
import { ConfigMarkdown } from "../config/markdown.js"
import { bodyField, fileAgentID, isLegacyFile } from "../config/plugin/agent.js"
import { Slug } from "../util/slug.js"

const FOLDERS = ["agent", "agents"]
const decode = Schema.decodeUnknownOption(ConfigAgent.Info)

export async function read(scope: Customize.Scope, directory: string) {
  return (await files(directory))
    .flatMap((file) => {
      if (isLegacyFile(file.data)) return []
      const info = Option.getOrUndefined(decode(ConfigMarkdown.joinLegacyVariant(file.data)))
      if (!info) return []
      return [
        Customize.Agent.make({
          scope,
          id: file.id,
          name: info.title ?? file.id,
          description: info.description ?? "",
          brief: file.body,
          replaces: bodyField(file.data) === "system",
          mode: info.mode ?? "primary",
          model: info.model
            ? `${info.model.providerID}/${info.model.model}${info.model.variant ? `#${info.model.variant}` : ""}`
            : null,
          disabled: info.disabled ?? false,
          permissions: info.permissions ?? [],
          team: info.team ?? [],
          path: file.path,
        }),
      ]
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

export async function save(directory: string, input: typeof Customize.AgentInput.Type, taken: ReadonlySet<string>) {
  const existing = await files(directory)
  const current = input.id === undefined ? undefined : existing.find((file) => file.id === input.id)
  if (input.id !== undefined && !current) throw new Error(`Agent not found: ${input.id}`)
  const id =
    current?.id ??
    Slug.unique(Slug.make(input.name, "agent"), (slug) => taken.has(slug) || existing.some((file) => file.id === slug))
  const description = input.description.replace(/\s+/g, " ").trim()
  const { variant: _, ...kept }: Record<string, unknown> = current?.data ?? { body: "instructions" }
  const data: Record<string, unknown> = {
    ...kept,
    title: input.name.trim(),
    description,
    mode: input.mode,
    model: input.model,
    disabled: input.disabled,
    permissions: input.permissions,
    ...(input.team === undefined ? {} : { team: input.team }),
  }
  // The file only holds what was chosen: no empty value.
  if (description === "") delete data.description
  if (input.model === null) delete data.model
  if (!input.disabled) delete data.disabled
  if (input.permissions.length === 0) delete data.permissions
  if (input.team?.length === 0) delete data.team
  // What the page shows for a field the file leaves out isn't a choice: a built-in agent keeps its own name and mode.
  if (current && kept.mode === undefined && input.mode === "primary") delete data.mode
  if (current && kept.title === undefined && data.title === current.id) delete data.title
  const file = current?.path ?? path.join(directory, "agents", `${id}.md`)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, matter.stringify(`\n${input.brief.trim()}\n`, data))
}

export async function remove(directory: string, id: string) {
  const file = (await files(directory)).find((item) => item.id === id)
  if (file) await rm(file.path, { force: true })
}

/** Every agent file OpenCode reads in a config directory, with what it holds. */
async function files(directory: string) {
  const found = await Promise.all(
    FOLDERS.map(async (folder) => {
      const entries = await readdir(path.join(directory, folder), { withFileTypes: true, recursive: true }).catch(
        () => [],
      )
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => path.join(entry.parentPath, entry.name))
    }),
  )
  const parsed = await Promise.all(
    found.flat().map(async (file) => {
      const content = ConfigMarkdown.parseOption(await readFile(file, "utf8").catch(() => ""))
      if (!content) return []
      return [
        {
          id: fileAgentID(directory, file, content.data),
          path: file,
          data: content.data,
          body: content.content.trim(),
        },
      ]
    }),
  )
  return parsed.flat()
}
