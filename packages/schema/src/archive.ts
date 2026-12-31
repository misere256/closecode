export * as Archive from "./archive.js"

// Fork (see FORK.md): what Settings › Import and export puts in a file, and takes back from one.

import { Schema } from "effect"
import { Customize } from "./customize.js"
import { optional } from "./schema.js"

export const Kind = Schema.Union([
  Customize.TransferKind,
  Schema.Literals(["project", "session", "automation", "permission", "secret", "startup", "files"]),
])
export type Kind = typeof Kind.Type

/** Something the user can tick on its own. */
export const Entry = Schema.Struct({
  kind: Kind,
  /** What tells it apart from the others of its kind: a name, or an ID. */
  name: Schema.String,
  /** What the user knows it as, when it isn't its name. */
  title: optional(Schema.String),
  detail: Schema.String,
  /** Whether it starts a program, or loads code, by itself. */
  runs: Schema.Boolean,
  /** Whether it has keys or passwords; in a file to import, whether some are missing and have to be filled in. */
  secrets: Schema.Boolean,
  status: optional(Schema.Literals(["new", "same", "different", "failed"])),
  error: optional(Schema.String),
  /** When a session was last used, in epoch milliseconds. */
  updated: optional(Schema.Number),
  /** How many sessions a project holds, or how many agents a session started. */
  sessions: optional(Schema.Number),
  files: optional(Schema.Number),
  bytes: optional(Schema.Number),
}).annotate({ identifier: "Archive.Entry" })
export interface Entry extends Schema.Schema.Type<typeof Entry> {}

export const Ref = Schema.Struct({ kind: Kind, name: Schema.String }).annotate({ identifier: "Archive.Ref" })
export interface Ref extends Schema.Schema.Type<typeof Ref> {}

export const List = Schema.Struct({
  entries: Schema.Array(Entry),
  /** Where the file goes when no folder is chosen. */
  folder: Schema.String,
}).annotate({ identifier: "Archive.List" })
export interface List extends Schema.Schema.Type<typeof List> {}

export const ExportInput = Schema.Struct({
  /** The project the entries are from; unset, they are what every project shares, whole projects and loose sessions. */
  project: optional(Schema.String),
  entries: Schema.Array(Ref),
  /** The files of the whole projects among the entries. */
  files: Schema.Boolean,
  secrets: Schema.Boolean,
  /** The app's own preferences, kept as they are. */
  preferences: optional(Schema.Record(Schema.String, Schema.Unknown)),
  folder: optional(Schema.String),
}).annotate({ identifier: "Archive.ExportInput" })
export interface ExportInput extends Schema.Schema.Type<typeof ExportInput> {}

/** A project of a file. */
export const OpenedProject = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  /** Where it was on the computer it comes from. */
  source: Schema.String,
  /** Where it would go here. */
  target: Schema.String,
  /** Whether the target is a project already. */
  known: Schema.Boolean,
  entries: Schema.Array(Entry),
}).annotate({ identifier: "Archive.OpenedProject" })
export interface OpenedProject extends Schema.Schema.Type<typeof OpenedProject> {}

export const OpenInput = Schema.Struct({
  path: Schema.String,
  /** Where its projects go, by key; unset, the server proposes a folder. */
  targets: optional(Schema.Record(Schema.String, Schema.String)),
}).annotate({ identifier: "Archive.OpenInput" })
export interface OpenInput extends Schema.Schema.Type<typeof OpenInput> {}

export const Opened = Schema.Struct({
  created: optional(Schema.String),
  preferences: optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** What isn't part of a project. */
  entries: Schema.Array(Entry),
  projects: Schema.Array(OpenedProject),
}).annotate({ identifier: "Archive.Opened" })
export interface Opened extends Schema.Schema.Type<typeof Opened> {}

export const ImportInput = Schema.Struct({
  path: Schema.String,
  entries: Schema.Array(Ref),
  projects: Schema.Array(Schema.Struct({ key: Schema.String, target: Schema.String, entries: Schema.Array(Ref) })),
}).annotate({ identifier: "Archive.ImportInput" })
export interface ImportInput extends Schema.Schema.Type<typeof ImportInput> {}

/** The export or import under way, or the last one: there is one at a time. */
export const Job = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["export", "import"]),
  status: Schema.Literals(["running", "done", "failed"]),
  done: Schema.Number,
  total: Schema.Number,
  error: optional(Schema.String),
  /** The file written. */
  path: optional(Schema.String),
  /** What couldn't be exported or imported, each with its reason. */
  failed: Schema.Array(Schema.Struct({ name: Schema.String, error: Schema.String })),
  /** What the config needs a key typed in for. */
  missing: Schema.Array(Schema.String),
  /** Files left out of an export for their size or name, or kept as they are here by an import. */
  skipped: Schema.Number,
  /** The files that keep what an import replaced. */
  backups: Schema.Array(Schema.String),
}).annotate({ identifier: "Archive.Job" })
export interface Job extends Schema.Schema.Type<typeof Job> {}
