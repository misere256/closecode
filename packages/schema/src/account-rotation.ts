export * as AccountRotation from "./account-rotation.js"

// Fork (see FORK.md): the order in which stored accounts take over a Session whose account reached a limit, across
// every provider, and which of them may take over at all.

import { Schema } from "effect"
import { Credential } from "./credential.js"
import { IntegrationID } from "./integration-id.js"
import { Ref } from "./model.js"
import { optional } from "./schema.js"

/** One account's place in the rotation, as the user saved it. The order of the list is the rotation order. */
export interface Setting extends Schema.Schema.Type<typeof Setting> {}
export const Setting = Schema.Struct({
  credentialID: Credential.ID,
  /** Whether the account may take over a Session automatically. */
  enabled: Schema.Boolean,
  /** The model the account serves a Session with when it takes over from another provider's account. */
  model: optional(Ref),
}).annotate({ identifier: "AccountRotation.Setting" })

/** An account an agent works with, and the model it serves that agent with. */
export interface AgentChoice extends Schema.Schema.Type<typeof AgentChoice> {}
export const AgentChoice = Schema.Struct({
  credentialID: Credential.ID,
  model: Ref,
}).annotate({ identifier: "AccountRotation.AgentChoice" })

/**
 * The accounts and models each agent works with, in the order the agent goes through them: by agent ID, or by
 * `<project>#<agent ID>` for an agent a project defines, since two projects can each have an agent of the same name.
 */
export const Agents = Schema.Record(Schema.String, Schema.Array(AgentChoice))
export type Agents = typeof Agents.Type

export interface Settings extends Schema.Schema.Type<typeof Settings> {}
export const Settings = Schema.Struct({
  /** Whether accounts take over from one another at all. An agent with accounts of its own goes through those anyway. */
  enabled: Schema.Boolean,
  entries: Schema.Array(Setting),
  /** An agent left out, or without accounts, follows the general order. */
  agents: optional(Agents),
  /** Whether agents working for another share the work out over the free accounts. On when unset. */
  spread: optional(Schema.Boolean),
  /**
   * Whether a long conversation is summarized shortly before its account's limit, so that the next account reads the
   * summary and the latest messages instead of the whole history. Off when unset.
   */
  handoff: optional(Schema.Boolean),
  /** The models the user hid from the model menus. An account serves with one only when it was chosen for it. */
  hidden: optional(Schema.Array(Ref)),
}).annotate({ identifier: "AccountRotation.Settings" })

/** A change to the settings. Whatever is left out stays as it is. */
export interface Update extends Schema.Schema.Type<typeof Update> {}
export const Update = Schema.Struct({
  enabled: optional(Schema.Boolean),
  /** The accounts in their new order. The accounts saved before and left out come after them. */
  entries: optional(Schema.Array(Setting)),
  /**
   * The accounts of the agents named here; `null` forgets an agent. A project's agent given none follows the general
   * order, where a forgotten one takes the accounts of the user's agent of the same name.
   */
  agents: optional(Schema.Record(Schema.String, Schema.NullOr(Schema.Array(AgentChoice)))),
  spread: optional(Schema.Boolean),
  handoff: optional(Schema.Boolean),
  hidden: optional(Schema.Array(Ref)),
}).annotate({ identifier: "AccountRotation.Update" })

/** A model an account can serve a Session with. */
export interface ModelChoice extends Schema.Schema.Type<typeof ModelChoice> {}
export const ModelChoice = Schema.Struct({
  ref: Ref,
  name: Schema.String,
  /** The reasoning levels the model can be asked for, to save as the `variant` of a `Ref`. */
  variants: Schema.Array(Schema.String),
}).annotate({ identifier: "AccountRotation.ModelChoice" })

/** One stored account in rotation order, with what the settings page shows of it. */
export interface Entry extends Schema.Schema.Type<typeof Entry> {}
export const Entry = Schema.Struct({
  credentialID: Credential.ID,
  integrationID: IntegrationID,
  /** The provider's name, such as "OpenAI" or "Anthropic". */
  provider: Schema.String,
  label: Schema.String,
  /** A subscription sign-in (`oauth`), an API key (`key`), or an account managed outside CloseCode (`external`). */
  method: Schema.Literals(["key", "oauth", "external"]),
  enabled: Schema.Boolean,
  /** The model chosen for the account; unset, it serves with the first model its provider lists. */
  model: optional(Ref),
  /** When the account's limit lifts, in ms since the epoch, while a provider refused it for a limit. */
  limitedUntil: optional(Schema.Finite),
  /** The account waits for the user to sign in again, so it cannot take over. */
  needsAuth: optional(Schema.Boolean),
  /** The account signs in otherwise than its provider's default account, so it serves only once it is that one. */
  needsDefault: optional(Schema.Boolean),
}).annotate({ identifier: "AccountRotation.Entry" })

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  enabled: Schema.Boolean,
  entries: Schema.Array(Entry),
  agents: Agents,
  /** What stands for the open project in the keys of `agents`. */
  project: Schema.String,
  spread: Schema.Boolean,
  handoff: Schema.Boolean,
  hidden: Schema.Array(Ref),
  /** The models each provider's accounts can serve with, per integration ID. */
  models: Schema.Record(Schema.String, Schema.Array(ModelChoice)),
}).annotate({ identifier: "AccountRotation.Info" })
