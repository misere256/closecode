export * as Sandbox from "./sandbox.js"

import { existsSync } from "fs"
import path from "path"
import type { Entry } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Global } from "@opencode/util/global"

// Fork (see FORK.md): the agent's shell commands run through closecode-sandbox.exe
// (packages/desktop/apps/sandbox), CloseCode's version of Codex's unelevated Windows sandbox: a write-restricted
// token, capability SIDs with ACEs on the writable roots, and advisory network blocking.

export type Settings = typeof ConfigExperimental.Sandbox.Type

/** Children of a writable root the command may never change, as Codex keeps `.git`, `.codex` and `.agents`. */
const PROTECTED = [".git", "opencode.json", "opencode.jsonc"]
/** Folders of the agent's own settings, which the command may not make either. */
const RESERVED = [".opencode", ".agents"]

const EXE = "closecode-sandbox.exe"

/** Whether these settings sandbox commands on this platform. */
export const active = (settings: Settings | undefined) =>
  process.platform === "win32" && settings?.mode !== undefined && settings.mode !== "off"

/**
 * The settings that apply: the user's own (the global config, or one with no file) once they turn the sandbox on.
 * Otherwise a project may turn it on for itself, but no project can turn off or loosen the one the user chose.
 */
export function settings(
  entries: readonly Entry[],
  globalConfig = process.env.OPENCODE_CONFIG_DIR ?? Global.Path.config,
): Settings | undefined {
  const documents = entries.flatMap((entry) =>
    entry.type === "document" && entry.info.experimental?.sandbox !== undefined
      ? [{ path: entry.path, sandbox: entry.info.experimental.sandbox }]
      : [],
  )
  const own = documents.findLast(
    (document) => document.path === undefined || path.relative(globalConfig, path.dirname(document.path)) === "",
  )?.sandbox
  if (own?.mode !== undefined && own.mode !== "off") return own
  return documents.at(-1)?.sandbox
}

/** The helper: `OPENCODE_SANDBOX_BIN`, else beside the server's executable, where the installer puts it. */
export function helper() {
  const configured = process.env.OPENCODE_SANDBOX_BIN
  if (configured) return existsSync(configured) ? configured : undefined
  const beside = path.join(path.dirname(process.execPath), EXE)
  return existsSync(beside) ? beside : undefined
}

/** The helper's arguments to run `shell args` with these settings. */
export function args(input: {
  readonly settings: Settings
  readonly state: string
  readonly roots: readonly string[]
  readonly shell: string
  readonly args: readonly string[]
}) {
  const roots = [...input.roots, ...(input.settings.writable_roots ?? [])]
  return [
    "--state",
    input.state,
    "--mode",
    input.settings.mode === "read-only" ? "read-only" : "workspace-write",
    "--temp",
    path.join(input.state, "tmp"),
    ...roots.flatMap((root) => ["--write", root]),
    ...PROTECTED.flatMap((name) => ["--deny", name]),
    ...RESERVED.flatMap((name) => ["--reserve", name]),
    "--network",
    input.settings.network ? "on" : "off",
    "--",
    input.shell,
    ...input.args,
  ]
}
