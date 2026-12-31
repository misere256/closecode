export * as AccountLimits from "./account-limits.js"

// Fork (see FORK.md): automatic account rotation, process-wide state. When a provider refuses a stored credential for
// a limit (a rate limit or a used-up quota), the credential is set aside until the limit lifts; `AccountRotation` then
// hands the Session to the next account of the user's rotation order. What is set aside is shared by every Location of
// the process and kept in the state folder of the app, so a restart does not send a request to be refused again just to
// learn it. The rotation order and switches the user saved live here too.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { AIError } from "@opencode/ai/effect"
import { AccountRotation } from "@opencode/schema/account-rotation"
import { Credential } from "@opencode/schema/credential"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"

/** A limit the provider gave no reset time for is assumed to last this long. */
export const DEFAULT_MS = 60 * 60 * 1000
/**
 * The shortest time a credential is set aside. A per-minute throttle often asks for a few seconds only, and setting the
 * credential aside for that little would bounce the next steps back onto it while its window is still nearly full.
 */
export const MINIMUM_MS = 60 * 1000

export const DEFAULT_SETTINGS: AccountRotation.Settings = { enabled: true, entries: [] }

export interface Interface {
  /** Sets the credential aside until the limit the provider refused it for lifts. */
  readonly mark: (credentialID: Credential.ID, reason: AIError["reason"]) => Effect.Effect<void>
  /** The credential works again before its limit was to lift. With `end`, only while its limit is still that one. */
  readonly clear: (credentialID: Credential.ID, end?: number) => Effect.Effect<void>
  /** When the credential was last cleared, in ms since the epoch. */
  readonly cleared: (credentialID: Credential.ID) => number | undefined
  /** When the credential's limit lifts, in ms since the epoch, or undefined when it is not set aside. */
  readonly until: (credentialID: Credential.ID) => Effect.Effect<number | undefined>
  /** The rotation order and switches the user saved. */
  readonly settings: () => Effect.Effect<AccountRotation.Settings>
  readonly save: (settings: AccountRotation.Settings) => Effect.Effect<void>
  /** Sessions using the computer now: an account whose model cannot see images never takes one over. */
  readonly needImages: Set<string>
  /** What served each Session's last step, by Session ID. See `AccountRotation.route`. */
  readonly served: Map<string, Served>
}

/** The account and model that served a Session's last step. */
export interface Served {
  readonly credentialID: Credential.ID
  /** The Session's own account, which another one may have stood in for. */
  readonly own?: Credential.ID
  readonly model: string
  /** What the Session asked for then: another model or account picked since makes this record void. */
  readonly basis: string
  readonly at: number
  /** How long the provider said it keeps the conversation cached, in ms; unset until it says so. */
  readonly ttl?: number
  /** The turn the step belonged to is over. */
  readonly done?: boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AccountLimits") {}

/** Settings are kept in `file` and limits in `limitsFile`; both stay in memory without one. */
export const make = (file?: string, limitsFile?: string): Interface => {
  const limited = new Map<string, number>(limitsFile === undefined ? [] : readLimits(limitsFile))
  const cleared = new Map<string, number>()
  let saved: AccountRotation.Settings | undefined
  const read = () => {
    if (saved) return saved
    saved = file === undefined ? DEFAULT_SETTINGS : (readSettings(file) ?? DEFAULT_SETTINGS)
    return saved
  }
  const persist = (now: number) => {
    if (limitsFile !== undefined) write(limitsFile, Object.fromEntries([...limited].filter((item) => item[1] > now)))
  }
  return {
    needImages: new Set(),
    served: new Map(),
    mark: Effect.fn("AccountLimits.mark")(function* (credentialID, reason) {
      const now = yield* Clock.currentTimeMillis
      const end = Math.max(limitEnd(reason, now), limited.get(credentialID) ?? 0)
      limited.set(credentialID, end)
      persist(now)
      yield* Effect.logInfo("account set aside until its limit lifts", { credentialID, until: new Date(end) })
    }),
    clear: Effect.fn("AccountLimits.clear")(function* (credentialID, end) {
      if (end !== undefined && limited.get(credentialID) !== end) return
      const now = yield* Clock.currentTimeMillis
      cleared.set(credentialID, now)
      if (!limited.delete(credentialID)) return
      persist(now)
      yield* Effect.logInfo("account available before its limit was to lift", { credentialID })
    }),
    cleared: (credentialID) => cleared.get(credentialID),
    until: Effect.fn("AccountLimits.until")(function* (credentialID) {
      const now = yield* Clock.currentTimeMillis
      const end = limited.get(credentialID)
      if (end === undefined) return undefined
      if (end > now) return end
      limited.delete(credentialID)
      return undefined
    }),
    settings: () => Effect.sync(read),
    save: (settings) =>
      Effect.sync(() => {
        saved = settings
        if (file === undefined) return
        write(file, settings)
      }),
  }
}

export const layer = Layer.sync(Service, () =>
  Service.of(
    make(path.join(Global.Path.state, "account-rotation.json"), path.join(Global.Path.state, "account-limits.json")),
  ),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [],
})

/** Whether the provider refused the call for a limit another account may not have reached. */
export const isLimit = (reason: AIError["reason"]): boolean =>
  reason._tag === "RateLimit" || reason._tag === "QuotaExceeded"

/**
 * When the limit lifts: the delay the provider asked for, else the reset time its error body names (ChatGPT's
 * `resets_in_seconds` or `resets_at`), else an hour from now. Never sooner than `MINIMUM_MS`.
 */
export function limitEnd(reason: AIError["reason"], now: number) {
  return Math.max(asked(reason, now) ?? now + DEFAULT_MS, now + MINIMUM_MS)
}

/** When the limit lifts as the provider says it, or undefined when it does not. */
export function asked(reason: AIError["reason"], now: number) {
  if ((reason._tag === "RateLimit" || reason._tag === "QuotaExceeded") && reason.retryAfterMs !== undefined)
    return now + reason.retryAfterMs
  return bodyReset("body" in reason ? reason.body : undefined, now)
}

/** Whether waiting is no answer: a used-up quota, or a limit known to outlast a per-minute throttle. */
export const isLasting = (reason: AIError["reason"]) =>
  reason._tag === "QuotaExceeded" || (isLimit(reason) && (asked(reason, 0) ?? 0) > MINIMUM_MS)

function bodyReset(body: string | undefined, now: number) {
  if (!body) return undefined
  const seconds = /"resets_in_seconds"\s*:\s*(\d+)/.exec(body)?.[1]
  if (seconds !== undefined) return now + Number(seconds) * 1000
  const at = /"resets_at"\s*:\s*(\d+)/.exec(body)?.[1]
  if (at === undefined) return undefined
  // Seconds since the epoch, as ChatGPT sends it; a value already in milliseconds is taken as it is.
  const value = Number(at)
  return value < 1e12 ? value * 1000 : value
}

const decodeSettings = Schema.decodeUnknownOption(Schema.fromJsonString(AccountRotation.Settings))

const decodeLimits = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Credential.ID, Schema.Finite)))

function readLimits(file: string) {
  if (!existsSync(file)) return []
  return Object.entries(Option.getOrElse(decodeLimits(readFileSync(file, "utf8")), () => ({})))
}

function write(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}

// A missing or malformed file means the defaults; it is replaced at the next save.
function readSettings(file: string) {
  if (!existsSync(file)) return undefined
  return Option.getOrUndefined(decodeSettings(readFileSync(file, "utf8")))
}
