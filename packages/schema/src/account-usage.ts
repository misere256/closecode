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
  /** The models a window counts alone, when it doesn't count all of them. */
  model: optional(Schema.String),
  /** How much of the window is used. */
  usedPercent: Percent,
  /** How long the window lasts, when the provider says. */
  windowMinutes: optional(Schema.Finite),
  /** When the window resets, when the provider says. */
  resetsAt: optional(Instant),
}).annotate({ identifier: "AccountUsage.Window" })

/** What is left on a prepaid account, in one currency. */
export interface Balance extends Schema.Schema.Type<typeof Balance> {}
export const Balance = Schema.Struct({
  currency: Schema.String,
  total: Schema.Finite,
}).annotate({ identifier: "AccountUsage.Balance" })

/** What is known of one stored credential's limits. */
export interface Entry extends Schema.Schema.Type<typeof Entry> {}
export const Entry = Schema.Struct({
  credentialID: Credential.ID,
  integrationID: Schema.String,
  /**
   * `subscription`: the 5-hour and weekly windows of a ChatGPT or Claude account; `observed`: the per-minute limits of an API key;
   * `balance`: a prepaid account's balance.
   */
  source: Schema.Literals(["subscription", "observed", "balance"]),
  /** The subscription plan, when the provider names it. */
  plan: optional(Schema.String),
  windows: Schema.Array(Window),
  /** A prepaid account's balance, per currency. */
  balances: optional(Schema.Array(Balance)),
  updatedAt: Instant,
}).annotate({ identifier: "AccountUsage.Entry" })
