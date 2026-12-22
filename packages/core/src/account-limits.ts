export * as AccountLimits from "./account-limits.js"

// Fork (see FORK.md): automatic account rotation. When a provider refuses a stored credential for a limit (a rate limit
// or a used-up quota), the credential is set aside until the limit lifts, and the next call of its integration is
// served by another stored credential of the same kind instead. The Session is not touched: its pinned account stays
// pinned and serves it again once its limit has lifted. What is set aside lives in memory only, shared by every
// Location of the process: a restart forgets it, and the next refusal sets the credential aside again.

import type { AIError } from "@opencode/ai/effect"
import type { Credential } from "@opencode/schema/credential"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Clock, Context, Effect, Layer } from "effect"
import type { IntegrationConnection } from "./integration/connection.js"

/** A limit the provider gave no reset time for is assumed to last this long. */
export const DEFAULT_MS = 60 * 60 * 1000
/**
 * The shortest time a credential is set aside. A per-minute throttle often asks for a few seconds only, and setting the
 * credential aside for that little would bounce the next steps back onto it while its window is still nearly full.
 */
export const MINIMUM_MS = 60 * 1000

export interface Interface {
  /** Sets the credential aside until the limit the provider refused it for lifts. */
  readonly mark: (credentialID: Credential.ID, reason: AIError["reason"]) => Effect.Effect<void>
  /** When the credential's limit lifts, in ms since the epoch, or undefined when it is not set aside. */
  readonly until: (credentialID: Credential.ID) => Effect.Effect<number | undefined>
  /** The connection that should serve a call meant for `preferred`, among the integration's connections. */
  readonly choose: <C extends IntegrationConnection.Info>(
    connections: ReadonlyArray<C>,
    preferred: C | undefined,
  ) => Effect.Effect<C | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AccountLimits") {}

export const layer = Layer.sync(Service, () => {
  const limited = new Map<string, number>()
  const until = Effect.fn("AccountLimits.until")(function* (credentialID: Credential.ID) {
    const now = yield* Clock.currentTimeMillis
    const end = limited.get(credentialID)
    if (end === undefined) return undefined
    if (end > now) return end
    limited.delete(credentialID)
    return undefined
  })
  return Service.of({
    mark: Effect.fn("AccountLimits.mark")(function* (credentialID, reason) {
      const now = yield* Clock.currentTimeMillis
      const end = Math.max(limitEnd(reason, now), limited.get(credentialID) ?? 0)
      limited.set(credentialID, end)
      yield* Effect.logInfo("account set aside until its limit lifts", { credentialID, until: new Date(end) })
    }),
    until,
    choose: (connections, preferred) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        return pick(connections, preferred, (id) => {
          const end = limited.get(id)
          return end !== undefined && end > now
        })
      }),
  })
})

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [],
})

/** Whether the provider refused the call for a limit another account of the same provider may not have reached. */
export const isLimit = (reason: AIError["reason"]): boolean => reason._tag === "RateLimit" || reason._tag === "QuotaExceeded"

/**
 * When the limit lifts: the delay the provider asked for, else the reset time its error body names (ChatGPT's
 * `resets_in_seconds` or `resets_at`), else an hour from now. Never sooner than `MINIMUM_MS`.
 */
export function limitEnd(reason: AIError["reason"], now: number) {
  const asked =
    (reason._tag === "RateLimit" || reason._tag === "QuotaExceeded") && reason.retryAfterMs !== undefined
      ? now + reason.retryAfterMs
      : bodyReset("body" in reason ? reason.body : undefined, now)
  return Math.max(asked ?? now + DEFAULT_MS, now + MINIMUM_MS)
}

/**
 * The connection to use instead of `preferred` when it is set aside: the first other credential of the same kind (an
 * OAuth sign-in for an OAuth sign-in, a key for a key) that is neither set aside nor waiting for a new sign-in. A
 * subscription is never replaced by a paid key. External credential sources rotate on their own and are kept.
 * When nothing else is free, `preferred` is kept and its own limit decides what happens.
 */
export function pick<C extends IntegrationConnection.Info>(
  connections: ReadonlyArray<C>,
  preferred: C | undefined,
  isLimited: (credentialID: Credential.ID) => boolean,
) {
  if (preferred?.type !== "credential" || preferred.method === "external" || !isLimited(preferred.id)) return preferred
  return (
    connections.find(
      (connection) =>
        connection.type === "credential" &&
        connection.id !== preferred.id &&
        connection.method === preferred.method &&
        connection.status === undefined &&
        !isLimited(connection.id),
    ) ?? preferred
  )
}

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
