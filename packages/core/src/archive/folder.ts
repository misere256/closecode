export * as ArchiveFolder from "./folder.js"

// Fork (see FORK.md): the files of a project or of a session's own folder, on their way to or from an archive.

import { execFile } from "node:child_process"
import { mkdir, open, readdir, readFile, stat, type FileHandle } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

const CHUNK_BYTES = 4_000_000
/** A larger one, such as a database or a build, is left out. */
const MAX_FILE_BYTES = 200_000_000
const MAX_FILES = 200_000
/** Made again by a tool, or meaningless elsewhere; Git's own list leaves out what the project ignores. */
const IGNORED = new Set(["node_modules", ".git", ".hg", ".svn", ".venv", "__pycache__", ".DS_Store"])

export interface File {
  readonly path: string
  readonly bytes: number
  readonly executable: boolean
}

/**
 * A folder's files, by path with `/` between folders. Without `secrets`, those made to hold keys stay out. `config`
 * leaves out what is exported on its own: the instructions, the config file and what goes with it.
 */
export async function list(directory: string, options: { secrets: boolean; config: boolean }) {
  const names = (await tracked(directory)) ?? (await walk(directory))
  if (names.length > MAX_FILES) throw new Error("too-many-files")
  const files: File[] = []
  let skipped = 0
  for (const name of names) {
    if (options.config && isConfig(name)) continue
    if (!options.secrets && (await holdsKeys(directory, name))) {
      skipped++
      continue
    }
    const info = await stat(path.join(directory, name)).catch(() => undefined)
    // Deleted, but still in Git's list.
    if (!info?.isFile()) continue
    if (info.size > MAX_FILE_BYTES || !isAllowed(name)) {
      skipped++
      continue
    }
    files.push({ path: name, bytes: info.size, executable: (info.mode & 0o111) !== 0 && process.platform !== "win32" })
  }
  return { files, skipped }
}

async function tracked(directory: string) {
  const inside = await stat(path.join(directory, ".git")).catch(() => undefined)
  if (!inside) return undefined
  const result = await promisify(execFile)(
    "git",
    ["-C", directory, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { maxBuffer: 512_000_000, windowsHide: true },
  ).catch(() => undefined)
  if (!result) return undefined
  const names = result.stdout.split("\0").filter((name) => name !== "" && !name.endsWith("/"))
  return [...new Set(names)]
}

async function walk(directory: string) {
  const found: string[] = []
  const pending = [""]
  while (pending.length > 0 && found.length <= MAX_FILES) {
    const parent = pending.pop()!
    const entries = await readdir(path.join(directory, parent), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (IGNORED.has(entry.name)) continue
      const name = parent ? `${parent}/${entry.name}` : entry.name
      // A link can lead anywhere, even back up: what it points to stays here.
      if (entry.isDirectory()) pending.push(name)
      else if (entry.isFile()) found.push(name)
    }
  }
  return found.sort()
}

const holdsKeys = async (directory: string, name: string) => {
  const base = name.split("/").at(-1)!.toLowerCase()
  if (/^\.env(\.|$)/.test(base)) return !/\.(example|sample|template|dist)$/.test(base)
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(base)) return true
  if (!/^opencode\.jsonc?$/.test(base)) return false
  // The config of a folder inside the project, unless it is a file of the project that only has the same name.
  const text = await readFile(path.join(directory, name), "utf8").catch(() => "")
  return /"(mcp|providers?|plugins?)"\s*:/.test(text)
}

/** What a project's config items cover. */
export const isConfig = (name: string) =>
  /^agents\.md$/i.test(name) ||
  /^(\.opencode\/)?opencode\.jsonc?$/i.test(name) ||
  /^\.opencode\/(agents?|commands?|skills?|plugins?|themes)\//i.test(name)

/** A path that stays inside its folder on every system, and out of Git's own, whose hooks are programs. */
export const isAllowed = (name: string) =>
  name.length <= 1000 &&
  !/[\\:*?"<>|\u0000-\u001f]/.test(name) &&
  name
    .split("/")
    .every((part) => part !== "" && !/^\.+$/.test(part) && !/[. ]$/.test(part) && !/^(\.git|git~\d+)$/i.test(part))

export async function* chunks(file: string): AsyncGenerator<{ content: string; first: boolean; last: boolean }> {
  const handle = await open(file)
  try {
    let first = true
    let current = await next(handle)
    while (true) {
      const following = current.length < CHUNK_BYTES ? undefined : await next(handle)
      const last = !following || following.length === 0
      yield { content: current.toString("base64"), first, last }
      if (last) return
      first = false
      current = following
    }
  } finally {
    await handle.close()
  }
}

async function next(handle: FileHandle) {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
  let length = 0
  while (length < CHUNK_BYTES) {
    const { bytesRead } = await handle.read(buffer, length, CHUNK_BYTES - length)
    if (bytesRead === 0) break
    length += bytesRead
  }
  return buffer.subarray(0, length)
}

/** Writes files that aren't there yet; one that is stays as it is. */
export function unpacker() {
  let current: { target: string; handle: FileHandle } | undefined
  const close = async () => {
    const open = current
    current = undefined
    await open?.handle.close()
  }
  return {
    close,
    write: async (
      directory: string,
      part: { path: string; first: boolean; last: boolean; content: string; executable?: boolean },
    ): Promise<"written" | "kept" | "more"> => {
      const target = path.join(directory, part.path)
      if (part.first) {
        await close()
        await mkdir(path.dirname(target), { recursive: true })
        const handle = await open(target, "wx", part.executable ? 0o755 : 0o644).catch((error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "EEXIST") return undefined
          throw error
        })
        if (!handle) return "kept"
        current = { target, handle }
      }
      // The rest of a file that was kept.
      if (current?.target !== target) return "more"
      await current.handle.writeFile(Buffer.from(part.content, "base64"))
      if (!part.last) return "more"
      await close()
      return "written"
    },
  }
}
