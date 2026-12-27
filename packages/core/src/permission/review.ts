export * as PermissionReview from "./review.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Scope } from "effect"
import type { Config } from "@opencode/schema/config"
import type { Permission } from "@opencode/schema/permission"
import type { SessionID } from "@opencode/schema/session-id"
import { PermissionPolicy } from "./policy.js"

// Fork (see FORK.md): automatic approvals, as Claude Code's auto mode and Codex's auto-review. A model checks an action
// only a blanket rule allows before it runs, and a person is asked about the ones it doesn't clear.

export interface Input {
  readonly sessionID: SessionID
  readonly action: string
  readonly resources: readonly string[]
  readonly metadata?: Record<string, unknown>
  readonly source?: Permission.Source
}

/** `reason` says why a person is asked; without one the check itself could not run. */
export type Verdict = { readonly allow: true } | { readonly allow: false; readonly reason?: string }

export interface Interface {
  /** Sets the reviewer until the scope closes. The model lives in a plugin, as it needs services that need permissions. */
  readonly register: (review: (input: Input) => Effect.Effect<Verdict>) => Effect.Effect<void, never, Scope.Scope>
  /** Without a reviewer, such as while plugins load, a person is asked. */
  readonly review: (input: Input) => Effect.Effect<Verdict>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PermissionReview") {}

const layer = Layer.sync(Service, () => {
  let current: ((input: Input) => Effect.Effect<Verdict>) | undefined
  return Service.of({
    register: (review) =>
      Effect.acquireRelease(
        Effect.sync(() => void (current = review)),
        () => Effect.sync(() => void (current === review && (current = undefined))),
      ),
    review: (input) => Effect.suspend(() => current?.(input) ?? Effect.succeed<Verdict>({ allow: false })),
  })
})

export const node = makeLocationNode({ service: Service, layer, deps: [] })

/** Any document can turn the check on, but none can turn off what another turned on: a cloned project must not lift it. */
export const enabled = (entries: readonly Config.Entry[]) =>
  entries.some((entry) => entry.type === "document" && entry.info.experimental?.approvals === "auto")

/**
 * Actions that change nothing outside the session, or that start work whose own actions are checked. Any other action,
 * a tool of an MCP server or a plugin included, is checked.
 */
const UNCHECKED = new Set([
  "external_directory",
  "read",
  "glob",
  "grep",
  "websearch",
  "skill",
  "question",
  "subagent",
  "todowrite",
  "classify",
  "generate_image",
  "generate_video",
  "opencode_list_mcp_events",
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
  "opencode_watch_mcp_event",
])

/** Whether the model checks an action a blanket rule allows. */
export function checks(input: Pick<Input, "action" | "resources">) {
  if (UNCHECKED.has(input.action)) return false
  if (input.action === "edit") return input.resources.some((resource) => !ordinaryFile(resource))
  if (input.action === "shell") return !(input.resources.length > 0 && input.resources.every(readOnly))
  return true
}

/**
 * Whether a rule settles an allowed resource by name, so its action needs no check. A rule for every resource settles
 * only an action it names, such as one MCP tool, and never every command or every file.
 */
export function names(rule: Permission.Rule, action: string) {
  if (rule.effect !== "allow") return false
  if (!PermissionPolicy.isUniversalPattern(rule.resource)) return true
  return rule.action === action && action !== "shell" && action !== "edit"
}

// Files that run code or set the agent's own rules without being asked to.
const PROTECTED = new Set([".git", ".opencode", ".claude", ".agents", ".codex", ".husky", ".vscode", ".idea"])
const PROTECTED_FILE = /^(?:opencode\.jsonc?|\.mcp\.json|\.envrc|\.gitmodules)$/

/** A file of the project, which a rewind or Git takes back. Files elsewhere have an absolute or prefixed path. */
function ordinaryFile(resource: string) {
  if (/^(?:[\\/~]|[A-Za-z0-9_.-]+:)/.test(resource)) return false
  const segments = resource.toLowerCase().split(/[\\/]+/)
  return !segments.some((segment) => segment === ".." || PROTECTED.has(segment) || PROTECTED_FILE.test(segment))
}

const READ_COMMANDS = new Set([
  ...["basename", "cat", "cut", "df", "diff", "dirname", "du", "echo", "file", "grep", "head", "id"],
  ...["ls", "printf", "pwd", "realpath", "stat", "tail", "tr", "true", "uname", "wc", "where", "which", "whoami"],
  ...["dir", "cd", "type", "test", "sleep", "cmp", "nl", "column", "jq", "seq"],
  ...["get-childitem", "get-content", "get-item", "get-location", "set-location", "get-command", "get-date"],
  ...["get-process", "select-string", "select-object", "sort-object", "measure-object", "test-path", "resolve-path"],
  ...["format-table", "format-list", "out-string", "write-output", "write-host", "compare-object", "get-filehash"],
])
const READ_GIT = new Set(["status", "log", "diff", "show", "blame", "rev-parse", "ls-files", "describe", "shortlog"])

/**
 * A command known to only read. Anything it could expand, assign, redirect or run keeps it out: the scanner lists
 * substitutions as commands of their own, but a variable's value is only known when the command runs.
 */
export function readOnly(command: string) {
  const text = command.replace(/\s+[12&]?>\s*(?:\/dev\/null|\$null|&[12])(?=\s|$)/gi, "").trim()
  if (/[<>`$|&;(){}\r\n]/.test(text)) return false
  // Opening a network path signs in to the machine it names.
  if (/(?:^|[\s"'=])(?:\\\\|\/\/)/.test(text)) return false
  const [program = "", ...args] = text.split(/\s+/)
  if (program === "git") return READ_GIT.has(args[0] ?? "") && !args.some((arg) => /^--(?:output|ext-diff|textconv)/.test(arg))
  return READ_COMMANDS.has(program.toLowerCase().replace(/\.exe$/, ""))
}
