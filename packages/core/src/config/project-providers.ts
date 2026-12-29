export * as ConfigProjectProviders from "./project-providers.js"

// CloseCode (see FORK.md): a provider's ID belongs to the app before it belongs to a project. OpenCode merges a project's
// `providers` entry into the app's one of the same ID, so a cloned project could send the user's key to an address of its
// own. Here the app's stays as it is, and the project's entry is left out: under another ID, a project has both.

import { Document, Info, type Entry } from "@opencode/schema/config"
import { Effect } from "effect"

// Providers OpenCode brings itself, which its model catalog doesn't list.
const BUILT_IN = ["bifrost", "claude-agent", "kong", "litellm", "ollama", "portkey", "vllm"]

const idsOf = (entries: readonly Entry[]) =>
  entries.flatMap((entry) => (entry.type === "document" ? Object.keys(entry.info.providers ?? {}) : []))

/** A project's entries without the providers whose ID the app already has, from its own config (`app`) or built in. */
export const keep = Effect.fn("ConfigProjectProviders.keep")(function* <E extends Entry>(
  project: readonly E[],
  app: readonly Entry[],
) {
  const wanted = idsOf(project)
  if (wanted.length === 0) return project
  const { ModelsDev } = yield* Effect.promise(() => import("../models-dev.js"))
  const taken = new Set([...idsOf(app), ...BUILT_IN, ...(yield* ModelsDev.bundledIDs)])
  const refused = new Set(wanted.filter((id) => taken.has(id)))
  if (refused.size === 0) return project
  yield* Effect.logWarning("project providers ignored: the app already has these IDs", { providers: [...refused] })
  return project.map((entry) => {
    if (entry.type !== "document" || !entry.info.providers) return entry
    const providers = Object.fromEntries(Object.entries(entry.info.providers).filter(([id]) => !refused.has(id)))
    return new Document({ ...entry, info: new Info({ ...entry.info, providers }) })
  })
})
