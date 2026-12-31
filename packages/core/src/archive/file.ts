export * as ArchiveFile from "./file.js"

// Fork (see FORK.md): a `.closecode` file. Gzip over one JSON record per line, written and read as a stream so a long
// history or a large project never has to fit in memory: a header that says what it holds, the config items, then the
// files and sessions of each part, and a last record without which the file is cut short.

import { createReadStream, createWriteStream } from "node:fs"
import { open, readFile, rename, rm } from "node:fs/promises"
import { once } from "node:events"
import { finished } from "node:stream/promises"
import { createGunzip, createGzip } from "node:zlib"
import { Schema } from "effect"
import { Archive } from "@opencode/schema/archive"
import { Customize } from "@opencode/schema/customize"

export const FORMAT = "closecode"
export const VERSION = 1
export const EXTENSION = ".closecode"

/** The project a record belongs to, by its key in the header; unset for the rest. */
const owner = { in: Schema.optional(Schema.String) }

export const Header = Schema.Struct({
  type: Schema.Literal("header"),
  format: Schema.Literal(FORMAT),
  version: Schema.Number,
  created: Schema.optional(Schema.String),
  preferences: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** All but the config items, which are read from their own records. */
  entries: Schema.Array(Archive.Entry),
  projects: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      name: Schema.String,
      directory: Schema.String,
      /** Only when the user renamed it or changed its icon. */
      label: Schema.optional(Schema.String),
      color: Schema.optional(Schema.String),
      icon: Schema.optional(Schema.String),
      entries: Schema.Array(Archive.Entry),
    }),
  ),
})
export type Header = typeof Header.Type

const Record = Schema.Union([
  Header,
  Schema.Struct({ type: Schema.Literal("item"), ...owner, item: Customize.TransferItem }),
  Schema.Struct({
    type: Schema.Literal("file"),
    ...owner,
    /** The folder of a session without a project, for its files. */
    scratch: Schema.optional(Schema.String),
    path: Schema.String,
    executable: Schema.optional(Schema.Boolean),
    /** A large file takes several records, one after the other. */
    first: Schema.Boolean,
    last: Schema.Boolean,
    content: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("session"),
    ...owner,
    /** The session the user ticks: itself, or the one that started it. */
    root: Schema.String,
    scratch: Schema.optional(Schema.String),
    /** Its folder inside the project's. */
    folder: Schema.String,
    data: Schema.Unknown,
    instructions: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })),
  }),
  Schema.Struct({ type: Schema.Literal("automation"), ...owner, folder: Schema.String, row: Schema.Unknown }),
  Schema.Struct({
    type: Schema.Literal("permission"),
    ...owner,
    action: Schema.String,
    resource: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("secret"), ...owner, name: Schema.String, value: Schema.String }),
  Schema.Struct({ type: Schema.Literal("startup"), ...owner, command: Schema.String }),
  Schema.Struct({ type: Schema.Literal("end") }),
])
export type Record = typeof Record.Type

const decode = Schema.decodeUnknownSync(Record)

export interface Writer {
  readonly write: (record: Record) => Promise<void>
  readonly close: () => Promise<void>
  readonly abort: () => Promise<void>
}

/** Writes next to `file` and takes its name at the end, so a file with that name is always whole. */
export function writer(file: string): Writer {
  const partial = `${file}.partial`
  const gzip = createGzip({ level: 6 })
  // Only the user can read it: it may hold keys, and always holds their work.
  const output = createWriteStream(partial, { flags: "wx", mode: 0o600 })
  let failure: unknown
  const stop = (error: unknown) => {
    failure ??= error
    gzip.destroy()
    output.destroy()
  }
  gzip.on("error", stop)
  output.on("error", stop)
  gzip.pipe(output)
  const write = async (record: Record) => {
    if (failure) throw failure
    if (gzip.write(JSON.stringify(record) + "\n")) return
    // Whichever comes first: room again, or the error that says there never will be.
    const waiting = new AbortController()
    const { signal } = waiting
    await Promise.race([once(gzip, "drain", { signal }), once(output, "close", { signal })]).catch(() => undefined)
    waiting.abort()
    if (failure) throw failure
  }
  return {
    write,
    close: async () => {
      await write({ type: "end" })
      gzip.end()
      await finished(output).catch((error: unknown) => {
        throw failure ?? error
      })
      await rename(partial, file)
    },
    abort: async () => {
      stop(new Error("aborted"))
      await rm(partial, { force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}

/** Every record of a file, in order. Throws when it isn't one, is from a newer version or is cut short. */
export async function* read(file: string): AsyncGenerator<Record> {
  if (!(await isGzip(file))) {
    yield* backup(await readFile(file, "utf8"))
    return
  }
  const input = createReadStream(file)
  const gunzip = createGunzip()
  input.on("error", (error) => gunzip.destroy(error))
  input.pipe(gunzip)
  let last: Record | undefined
  try {
    for await (const line of lines(gunzip)) {
      const record = parse(line)
      if ((last === undefined) !== (record.type === "header")) throw new Error("invalid")
      if (record.type === "header" && record.version > VERSION) throw new Error("newer")
      last = record
      yield record
    }
  } finally {
    input.destroy()
    gunzip.destroy()
  }
  if (last?.type !== "end") throw new Error("incomplete")
}

function parse(line: string): Record {
  try {
    return decode(JSON.parse(line))
  } catch (cause) {
    throw new Error("invalid", { cause })
  }
}

async function* lines(stream: AsyncIterable<Buffer>) {
  let parts: Buffer[] = []
  for await (const chunk of stream) {
    let from = 0
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
      yield Buffer.concat([...parts, chunk.subarray(from, at)]).toString("utf8")
      parts = []
      from = at + 1
    }
    if (from < chunk.length) parts.push(chunk.subarray(from))
  }
  if (parts.length > 0) yield Buffer.concat(parts).toString("utf8")
}

async function isGzip(file: string) {
  const handle = await open(file)
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(2), 0, 2, 0)
    return bytesRead === 2 && buffer[0] === 0x1f && buffer[1] === 0x8b
  } finally {
    await handle.close()
  }
}

const Backup = Schema.Struct({
  format: Schema.Literal("closecode-config"),
  version: Schema.Number,
  created: Schema.optional(Schema.String),
  scope: Customize.Scope,
  project: Schema.optional(Schema.String),
  preferences: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  items: Schema.Array(Customize.TransferItem),
})

/** The copy an import keeps of the config it replaced: a plain JSON file, which reads as any other. */
function* backup(text: string): Generator<Record> {
  const found = (() => {
    try {
      return Schema.decodeUnknownSync(Backup)(JSON.parse(text.replace(/^\uFEFF/, "")))
    } catch (cause) {
      throw new Error("invalid", { cause })
    }
  })()
  if (found.version > 1) throw new Error("newer")
  const own = found.scope === "project"
  const directory = found.project ?? ""
  const name = directory.split(/[\\/]/).findLast((part) => part) ?? "project"
  yield {
    type: "header",
    format: FORMAT,
    version: VERSION,
    created: found.created,
    preferences: found.preferences,
    entries: [],
    projects: own ? [{ key: "project", name, directory, entries: [] }] : [],
  }
  for (const item of found.items) yield { type: "item", in: own ? "project" : undefined, item }
  yield { type: "end" }
}
