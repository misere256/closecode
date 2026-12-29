export * as ClaudeIO from "./io.js"

import type { Options } from "@anthropic-ai/claude-agent-sdk"
import { execFile, spawn } from "node:child_process"
import { existsSync, globSync, readFileSync, watch } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Option, Schema } from "effect"
import { which } from "../../../../util/which.js"
import { ClaudeFork } from "./fork.js"
import { ClaudeQueryOptions } from "./query-options.js"
import { ClaudeSDK } from "./sdk.js"

export interface Computer {
  /** Undefined when Claude Code gave no answer. */
  readonly signedIn: boolean | undefined
  readonly email?: string
}

// Everything that reaches outside opencode. Tests swap it for a fake `claude`.
export interface Interface {
  // Undefined uses the SDK's own spawn
  readonly spawn?: Options["spawnClaudeCodeProcess"]
  readonly which: () => string | undefined
  /** Fork (see FORK.md): installs Claude Code with Anthropic's installer, where `which` finds it. */
  readonly install: () => Promise<void>
  /** Fork: whether somebody is signed in to this computer's own Claude Code, and the address of its account. */
  readonly computer: (executable: string | undefined, connection: Record<string, string>) => Promise<Computer>
  /** Fork: calls `changed` when somebody signs in to this computer's Claude Code or out of it, until stopped. */
  readonly watch: (connection: Record<string, string>, changed: () => void) => () => void
  /** Fork: forgets the login of an account's folder that is about to be deleted, where it is not kept in that folder. */
  readonly signOut: (configDir: string) => Promise<void>
  // Before our isolation settings
  readonly env: () => Record<string, string | undefined>
  readonly sessionExists: (sessionID: string, configDir?: string) => Promise<boolean>
  readonly fork: (sessionID: string, messageID: string, configDir?: string) => Promise<ClaudeFork.Result | undefined>
  readonly remove: (sessionID: string, configDir?: string) => Promise<void>
}

// Fork: where Claude Code's installers put it. The native one leaves PATH alone on Windows, a server that was already
// running does not see a changed PATH, and an app opened from the Finder starts with a short one.
const PLACES = [
  path.join(os.homedir(), ".local", "bin"),
  ...(process.platform === "win32" && process.env.LOCALAPPDATA
    ? [path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links")]
    : []),
  ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
  ...(process.platform === "win32" ? [] : ["/usr/local/bin"]),
].join(path.delimiter)

// Fork: Claude's desktop app and the editor extensions bring a Claude Code of their own, so next to them there is
// nothing to install. Only the program is shared: the desktop app hands its login to the sessions it starts and to
// nothing else, so an account still signs in here.
// Anthropic does not document where the desktop app keeps its copy: a folder that is not there finds nothing.
const DESKTOP_COPIES: Partial<Record<NodeJS.Platform, (string | undefined)[][]>> = {
  win32: [
    [process.env.LOCALAPPDATA, "Claude-Data/claude_*/claude-code/*/*/claude.exe"],
    [process.env.APPDATA, "Claude/claude-code/*/claude.exe"],
  ],
  darwin: [
    [os.homedir(), "Library/Application Support/Claude/claude-code/*/claude.app/Contents/MacOS/claude"],
    [os.homedir(), "Library/Application Support/Claude/claude-code/*/claude"],
  ],
  linux: [[process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "Claude/claude-code/*/claude"]],
}
const COPIES = [
  ...(DESKTOP_COPIES[process.platform] ?? []),
  ...[".vscode", ".cursor", ".windsurf"].map((editor) => [
    os.homedir(),
    `${editor}/extensions/anthropic.claude-code-*/resources/native-binary/claude${process.platform === "win32" ? ".exe" : ""}`,
  ]),
]

// The newest version of the first one found. Read each time: an update replaces the folder.
function copy() {
  for (const [root, pattern] of COPIES) {
    if (!root || !pattern) continue
    const newest = globSync(pattern, { cwd: root })
      .toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }))
      .at(-1)
    if (newest) return path.join(root, newest)
  }
}

// The commands of https://code.claude.com/docs/en/setup. Its script checks the download against a published checksum.
const INSTALLER =
  process.platform === "win32"
    ? {
        command: "powershell.exe",
        args: [
          ...["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"],
          "-Command",
          // Only the error's own words, in an encoding this process reads.
          "[Console]::OutputEncoding = [Text.Encoding]::UTF8; try { irm https://claude.ai/install.ps1 | iex } catch { $_.Exception.Message; exit 1 }",
        ],
      }
    : { command: "bash", args: ["-c", "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash"] }
// Together under the ten minutes an app waits for a sign-in to start.
const INSTALL_TIMEOUT_MS = 8 * 60 * 1000
const FIRST_START_TIMEOUT_MS = 90 * 1000
// Two windows asking at once share one install.
const installing: { current?: Promise<void> } = {}

function install() {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(INSTALLER.command, INSTALLER.args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: INSTALL_TIMEOUT_MS,
    })
    const output: string[] = []
    child.stdout.on("data", (chunk) => output.push(String(chunk)))
    child.stderr.on("data", (chunk) => output.push(String(chunk)))
    child.once("error", reject)
    child.once("close", (code) => {
      if (code === 0) return resolve()
      const said = output.join("").trim().slice(-300)
      reject(
        new Error(said || (code === null ? "its installer took too long" : `its installer ended with code ${code}`)),
      )
    })
  })
}

// Windows scans a new program of this size the first time it starts, and holds the process that starts it until then:
// half a minute with this whole server stopped, and longer than a login check waits. So another process starts it first.
// A failure here shows up again, explained, in the sign-in that follows.
function firstStart() {
  const executable = real.which()
  if (!executable || process.platform !== "win32") return Promise.resolve()
  return new Promise<void>((resolve) => {
    execFile(
      INSTALLER.command,
      ["-NoProfile", "-NonInteractive", "-Command", "& $env:FIRST_START --version"],
      { windowsHide: true, timeout: FIRST_START_TIMEOUT_MS, env: { ...process.env, FIRST_START: executable } },
      () => resolve(),
    )
  })
}

const decodeStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ loggedIn: Schema.Boolean, email: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
)
const decodeSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ oauthAccount: Schema.Struct({ emailAddress: Schema.String }) })),
)

// Claude Code answers for its own login, wherever it keeps it. Its settings, which the desktop app shares, hold no
// login but still name the account.
async function computer(executable: string | undefined, connection: Record<string, string>): Promise<Computer> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...ClaudeQueryOptions.PRIVACY_ENV,
    ...connection,
  }
  const status = executable
    ? await new Promise<string>((resolve) => {
        // Signed out ends with code 1, and says so all the same.
        execFile(executable, ["auth", "status"], { windowsHide: true, timeout: 15_000, env }, (_, out) => resolve(out))
      }).then(decodeStatus)
    : Option.none()
  if (Option.isSome(status) && status.value.loggedIn)
    return { signedIn: true, ...(status.value.email ? { email: status.value.email } : {}) }
  const settings = await readFile(path.join(env.CLAUDE_CONFIG_DIR ?? os.homedir(), ".claude.json"), "utf8")
    .then(decodeSettings)
    .catch(() => Option.none())
  return {
    signedIn: Option.isSome(status) ? false : undefined,
    ...(Option.isSome(settings) ? { email: settings.value.oauthAccount.emailAddress } : {}),
  }
}

export const real: Interface = {
  which: () => process.env.OPENCODE_CLAUDE_PATH || which("claude", undefined, PLACES) || copy(),
  install: () => {
    installing.current ??= install()
      .then(firstStart)
      .finally(() => {
        installing.current = undefined
      })
    return installing.current
  },
  computer,
  watch: (connection, changed) => {
    const own = connection.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR
    if (process.platform === "darwin") return watchAccount(own ?? os.homedir(), changed)
    return watchFile(own ?? path.join(os.homedir(), ".claude"), ".credentials.json", changed)
  },
  signOut: async (configDir) => {
    const executable = real.which()
    if (process.platform !== "darwin" || !executable) return
    const env = { ...process.env, ...ClaudeQueryOptions.PRIVACY_ENV, CLAUDE_CONFIG_DIR: configDir }
    await new Promise<void>((resolve) =>
      execFile(executable, ["auth", "logout"], { timeout: 15_000, env }, () => resolve()),
    )
  },
  env: () => process.env,
  sessionExists: async (sessionID, configDir) => {
    if (configDir) {
      // Look for the transcript the way the SDK does. Loading the SDK in a worker for this would slow every resume.
      const projects = path.join(configDir, "projects")
      const folders = await readdir(projects).catch(() => [])
      for (const folder of folders) {
        const file = await stat(path.join(projects, folder, `${sessionID}.jsonl`)).catch(() => undefined)
        if (file && file.size > 0) return true
      }
      return false
    }
    const { getSessionInfo } = await ClaudeSDK.load()
    return (await getSessionInfo(sessionID)) !== undefined
  },
  fork: async (sessionID, messageID, configDir) => {
    if (!configDir) return helpers.fork(sessionID, messageID)
    try {
      return await inFolder(configDir, "fork", [sessionID, messageID])
    } catch (error) {
      // Without the worker, a fresh Claude session replays the history instead.
      if (error instanceof WorkerUnavailableError) return undefined
      throw error
    }
  },
  remove: (sessionID, configDir) =>
    configDir ? inFolder(configDir, "remove", [sessionID]) : helpers.remove(sessionID),
}

function watchFile(dir: string, name: string, changed: () => void) {
  if (!existsSync(dir)) return () => {}
  const watcher = watch(dir, { persistent: false }, (_, file) => {
    if (file === name) changed()
  })
  // The folder went away: the next start of the app looks again.
  watcher.on("error", () => watcher.close())
  return () => watcher.close()
}

// macOS keeps the login in the Keychain, which no file shows. The settings name the account, but Claude Code rewrites
// them all the time: only another account counts.
function watchAccount(dir: string, changed: () => void) {
  const read = () => {
    try {
      return {
        email: Option.getOrUndefined(decodeSettings(readFileSync(path.join(dir, ".claude.json"), "utf8")))?.oauthAccount
          .emailAddress,
      }
    } catch {
      return { email: undefined }
    }
  }
  const seen = read()
  return watchFile(dir, ".claude.json", () => {
    const email = read().email
    if (email === seen.email) return
    seen.email = email
    changed()
  })
}

class WorkerUnavailableError extends Error {}

export const helpers = {
  fork: ClaudeFork.create,
  remove: async (sessionID: string) => {
    const { deleteSession } = await ClaudeSDK.load()
    await deleteSession(sessionID)
  },
}

type HelperResult<Name extends keyof typeof helpers> = Awaited<ReturnType<(typeof helpers)[Name]>>

// The SDK's session helpers take no folder and read CLAUDE_CONFIG_DIR from process.env. A worker has its own, so they
// see another folder without changing it for other sessions.
async function inFolder<Name extends keyof typeof helpers>(
  configDir: string,
  name: Name,
  args: Parameters<(typeof helpers)[Name]>,
): Promise<HelperResult<Name>> {
  const { Worker } = await import("node:worker_threads")
  const worker = new Worker(new URL("./claude-folder-worker.js", import.meta.url), {
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    workerData: { name, args },
  })
  return new Promise<HelperResult<Name>>((resolve, reject) => {
    worker.once("message", (reply) => {
      if ("error" in reply) return reject(reply.error)
      resolve(reply.value)
    })
    // The worker reports helper failures as messages, so an error here means it could not start.
    worker.once("error", (cause) =>
      reject(new WorkerUnavailableError("Claude folder worker failed to start", { cause })),
    )
    worker.once("exit", () => reject(new Error(`Claude session helper ${name} exited without a result`)))
  }).finally(() => worker.terminate())
}
