export * as SessionExternal from "./session-external.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { Session } from "./session.js"

// Fork (see FORK.md): conversations other agents keep on this machine, which CloseCode can take over.

/** `claude-code`: Claude Code's transcripts (`~/.claude/projects`); `codex`: Codex's rollouts (`~/.codex/sessions`). */
export const Source = Schema.Literals(["claude-code", "codex"]).annotate({ identifier: "SessionExternal.Source" })
export type Source = typeof Source.Type

/** One conversation found on disk. */
export interface Entry extends Schema.Schema.Type<typeof Entry> {}
export const Entry = Schema.Struct({
  source: Source,
  /** The conversation's ID in its own agent. */
  id: Schema.String,
  title: Schema.String,
  /** The folder the conversation worked in. */
  directory: Schema.String,
  /** Last change of its file, in milliseconds since the Unix epoch. */
  updated: Schema.Finite,
  /** Size of its file, in bytes. */
  size: Schema.Finite,
  /** The session it was already imported as. */
  sessionID: optional(Session.ID),
}).annotate({ identifier: "SessionExternal.Entry" })

export interface ImportInput extends Schema.Schema.Type<typeof ImportInput> {}
export const ImportInput = Schema.Struct({
  source: Source,
  id: Schema.String,
  /** The folder the session works in, an existing absolute path; the one the conversation worked in when omitted. */
  directory: optional(Schema.String),
}).annotate({ identifier: "SessionExternal.ImportInput" })
