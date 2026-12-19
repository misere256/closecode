export * as Customize from "./customize.js"

// CloseCode (see FORK.md): what Settings › Personalization edits. Instructions (AGENTS.md), skills
// (skills/<name>/SKILL.md), MCP servers and plugins, each either global (the config directory, for
// every project and account) or for the open project (its root and its .opencode directory).
// The server reloads these files as they change, so an edit applies to the next step.

import { Schema } from "effect"
import { Mcp } from "./mcp.js"

/** Where a setting lives: for every project, or for the open one only. */
export const Scope = Schema.Literals(["global", "project"])
export type Scope = typeof Scope.Type

/** A skill's name: its folder's name, as `/name` calls it. */
export const SkillName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/))

/** An MCP server's name: its key in the config. */
export const ServerName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/))

export class Instructions extends Schema.Class<Instructions>("Customize.Instructions")({
  scope: Scope,
  /** The AGENTS.md file, whether or not it exists yet. */
  path: Schema.String,
  /** Its text; empty when there is none. */
  text: Schema.String,
}) {}

export class Skill extends Schema.Class<Skill>("Customize.Skill")({
  scope: Scope,
  name: Schema.String,
  description: Schema.String,
  /** The instructions after its front matter. */
  body: Schema.String,
  path: Schema.String,
}) {}

export class Server extends Schema.Class<Server>("Customize.Server")({
  scope: Scope,
  name: Schema.String,
  /** Its entry as the config file holds it. */
  config: Schema.Unknown,
}) {}

export class Plugin extends Schema.Class<Plugin>("Customize.Plugin")({
  scope: Scope,
  /** The npm package (with an optional version or tag) or the file it loads. */
  package: Schema.String,
}) {}

export class Snapshot extends Schema.Class<Snapshot>("Customize.Snapshot")({
  /** False when the server runs elsewhere than its files (a remote workspace): nothing can be edited. */
  editable: Schema.Boolean,
  /** The open project's root, when the location has one apart from the home folder. */
  project: Schema.NullOr(Schema.String),
  instructions: Schema.Array(Instructions),
  skills: Schema.Array(Skill),
  servers: Schema.Array(Server),
  plugins: Schema.Array(Plugin),
  /** The config file each scope writes to. */
  configPaths: Schema.Struct({ global: Schema.String, project: Schema.NullOr(Schema.String) }),
}) {}

export const InstructionsInput = Schema.Struct({ scope: Scope, text: Schema.String })
export const SkillInput = Schema.Struct({
  scope: Scope,
  name: SkillName,
  description: Schema.String,
  body: Schema.String,
})
export const SkillRef = Schema.Struct({ scope: Scope, name: SkillName })
export const ServerInput = Schema.Struct({ scope: Scope, name: ServerName, config: Mcp.ServerConfig })
export const ServerRef = Schema.Struct({ scope: Scope, name: ServerName })
export const PluginRef = Schema.Struct({ scope: Scope, package: Schema.String.check(Schema.isNonEmpty()) })
