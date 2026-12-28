export * as Customize from "./customize.js"

// CloseCode (see FORK.md): what Settings › Personalization edits. Instructions (AGENTS.md), skills
// (skills/<name>/SKILL.md), agents (agents/<id>.md), MCP servers and plugins, each either global (the config
// directory, for every project and account) or for the open project (its root and its .opencode directory), and
// the notes agents keep, which stay in the app's data folder for a project too.
// The server reloads these files as they change, so an edit applies to the next step.

import { Schema } from "effect"
import { ConfigAgent } from "./config/agent.js"
import { Mcp } from "./mcp.js"
import { Permission } from "./permission.js"
import { optional } from "./schema.js"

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

export class Agent extends Schema.Class<Agent>("Customize.Agent")({
  scope: Scope,
  /** What sessions and permission rules call it. */
  id: Schema.String,
  /** The name people see. */
  name: Schema.String,
  /** When to pick it: other agents read this to decide whether to hand it a task. */
  description: Schema.String,
  /** What it knows and how it works. */
  brief: Schema.String,
  /** Whether the brief takes the place of the default prompt instead of adding to it. */
  replaces: Schema.Boolean,
  mode: ConfigAgent.Mode,
  /** `provider/model`, with `#variant` when it has one; null when none is set. */
  model: Schema.NullOr(Schema.String),
  disabled: Schema.Boolean,
  permissions: Permission.Ruleset,
  /** The agents it leads as a team, by ID. */
  team: Schema.Array(Schema.String),
  path: Schema.String,
}) {}

/** A note's path in its memory folder, such as `preferences.md` or `people/lea.md`. */
export const NoteName = Schema.String.check(
  Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\\:*?"<>|\u0000-\u001f]{1,200}\.md$/u),
)

export class Note extends Schema.Class<Note>("Customize.Note")({
  name: Schema.String,
  title: Schema.String,
  /** Null when it is too large to edit here. */
  text: Schema.NullOr(Schema.String),
}) {}

/** The notes agents keep, about the user everywhere (`global`) or about one project. */
export class Memory extends Schema.Class<Memory>("Customize.Memory")({
  scope: Scope,
  directory: Schema.String,
  notes: Schema.Array(Note),
}) {}

export class Snapshot extends Schema.Class<Snapshot>("Customize.Snapshot")({
  /** False when the server runs elsewhere than its files (a remote workspace): nothing can be edited. */
  editable: Schema.Boolean,
  /** The open project's root, when the location has one apart from the home folder. */
  project: Schema.NullOr(Schema.String),
  instructions: Schema.Array(Instructions),
  skills: Schema.Array(Skill),
  agents: Schema.Array(Agent),
  /** Empty while memory is switched off. */
  memory: Schema.Array(Memory),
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
export const AgentInput = Schema.Struct({
  scope: Scope,
  /** The agent to change; a new one gets an id made from its name. */
  id: optional(Schema.String),
  name: Schema.String.check(Schema.isPattern(/\S/u)),
  description: Schema.String,
  brief: Schema.String,
  mode: ConfigAgent.Mode,
  model: Schema.NullOr(Schema.String),
  disabled: Schema.Boolean,
  permissions: Permission.Ruleset,
  /** Unset, the agent keeps the team its file has. */
  team: optional(Schema.Array(Schema.String)),
})
export const AgentRef = Schema.Struct({ scope: Scope, id: Schema.String })
export const NoteInput = Schema.Struct({
  scope: Scope,
  /** The note to change; a new one gets a file named after its title. */
  name: optional(NoteName),
  title: Schema.String.check(Schema.isPattern(/\S/u)),
  text: Schema.String,
})
export const NoteRef = Schema.Struct({ scope: Scope, name: NoteName })
