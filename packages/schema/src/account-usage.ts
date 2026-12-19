export * as AccountUsage from "./account-usage.js"

import { Schema } from "effect"
import { Credential } from "./credential.js"
import { optional } from "./schema.js"

const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
const Instant = Schema.Finite.annotate({ description: "Milliseconds since the Unix epoch" })

/** One limit window of an account, as its provider reports it. */
export interface Window extends Schema.Schema.Type<typeof Window> {}
export const Window = Schema.Struct({
  /** What the window counts: `primary` and `secondary` subscription windows, or per-minute `requests` / `tokens`. */
  kind: Schema.String,
  /** How much of the window is used. */
  usedPercent: Percent,
  /** How long the window lasts, when the provider says. */
  windowMinutes: optional(Schema.Finite),
  /** When the window resets, when the provider says. */
  resetsAt: optional(Instant),
}).annotate({ identifier: "AccountUsage.Window" })

/** What is known of one stored credential's limits. */
export interface Entry extends Schema.Schema.Type<typeof Entry> {}
export const Entry = Schema.Struct({
  credentialID: Credential.ID,
  integrationID: Schema.String,
  /** `subscription`: read from the provider's usage endpoint; `observed`: from the headers of the account's last call. */
  source: Schema.Literals(["subscription", "observed"]),
  /** The subscription plan, when the provider names it. */
  plan: optional(Schema.String),
  windows: Schema.Array(Window),
  updatedAt: Instant,
}).annotate({ identifier: "AccountUsage.Entry" })
