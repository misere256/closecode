export * as ClaudeIO from "./io.js"

import type { Options } from "@anthropic-ai/claude-agent-sdk"
import { execFile, spawn } from "node:child_process"
import { globSync } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { which } from "../../../../util/which.js"
import { ClaudeFork } from "./fork.js"
import { ClaudeSDK } from "./sdk.js"

// Everything that reaches outside opencode. Tests swap it for a fake `claude`.
export interface Interface {
  // Undefined uses the SDK's own spawn
  readonly spawn?: Options["spawnClaudeCodeProcess"]
  readonly which: () => string | undefined
  /** Fork (see FORK.md): installs Claude Code with Anthropic's installer, where `which` finds it. */
  readonly install: () => Promise<void>
  // Before our isolation settings
  readonly env: () => Record<string, string | undefined>
  readonly sessionExists: (sessionID: string, configDir?: string) => Promise<boolean>
  readonly fork: (sessionID: string, messageID: string, configDir?: string) => Promise<ClaudeFork.Result | undefined>
  readonly remove: (sessionID: string, configDir?: string) => Promise<void>
}

// Fork: where Claude Code's installers put it. The native one leaves PATH alone on Windows, and a server that was
// already running does not see a changed PATH.
const PLACES = [
  path.join(os.homedir(), ".local", "bin"),
  ...(process.platform === "win32" && process.env.LOCALAPPDATA
    ? [path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links")]
    : []),
].join(path.delimiter)

// Fork: Claude's desktop app and the editor extensions bring a Claude Code of their own, so next to them there is
// nothing to install. Only the program is shared: the desktop app hands its login to the sessions it starts and to
// nothing else, so an account still signs in here.
const COPIES =
  process.platform === "win32"
    ? [
        [process.env.LOCALAPPDATA, "Claude-Data/claude_*/claude-code/*/*/claude.exe"],
        [process.env.APPDATA, "Claude/claude-code/*/claude.exe"],
        ...[".vscode", ".cursor", ".windsurf"].map((editor) => [
          os.homedir(),
          `${editor}/extensions/anthropic.claude-code-*/resources/native-binary/claude.exe`,
        ]),
      ]
    : []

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
    : { command: "bash", args: ["-c", "curl -fsSL https://claude.ai/install.sh | bash"] }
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
