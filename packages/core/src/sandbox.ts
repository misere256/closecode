export * as Sandbox from "./sandbox.js"

import { existsSync } from "fs"
import path from "path"
import { ConfigExperimental } from "@opencode/schema/config/experimental"

// Fork (see FORK.md): the agent's shell commands run through closecode-sandbox.exe
// (packages/desktop/apps/sandbox), CloseCode's version of Codex's unelevated Windows sandbox: a write-restricted
// token, capability SIDs with ACEs on the writable roots, and advisory network blocking.

export type Settings = typeof ConfigExperimental.Sandbox.Type

/** Children of a writable root the command may never change, as Codex keeps `.git`, `.codex` and `.agents`. */
export const protectedChildren = [".git", ".opencode", ".agents"]

const EXE = "closecode-sandbox.exe"

/** Whether these settings sandbox commands on this platform. */
export const active = (settings: Settings | undefined) =>
  process.platform === "win32" && settings?.mode !== undefined && settings.mode !== "off"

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
    ...protectedChildren.flatMap((name) => ["--deny", name]),
    "--network",
    input.settings.network ? "on" : "off",
    "--",
    input.shell,
    ...input.args,
  ]
}
