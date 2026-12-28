export * as AccountUsage from "./account-usage.js"

// Fork (see FORK.md): what each stored account has used of its provider's limits, for the sidebar's account meters.
// Providers report it with the answers they give anyway: Codex and Anthropic in a response's headers, Codex in a frame
// of its WebSocket. The last report of each account is kept, and nothing is asked on the app's own initiative: a provider
// sees the requests of an ordinary OpenCode. Only `read`, the user's own request, asks a provider, for a ChatGPT
// account's 5-hour and weekly windows or a DeepSeek key's prepaid balance. It changes nothing on the account.

import { AccountUsage } from "@opencode/schema/account-usage"
import type { Credential } from "@opencode/schema/credential"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Clock, Context, Duration, Effect, Layer, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Integration } from "./integration.js"
import { KV } from "./kv.js"

export type Entry = AccountUsage.Entry
export type Window = AccountUsage.Window

export interface Interface {
  /** Records the limits a provider reported in the headers of a call the credential served. */
  readonly observe: (credentialID: Credential.ID, headers: Readonly<Record<string, string>>) => Effect.Effect<void>
  /** Records the limits Codex reports in a frame of the WebSocket the credential serves; other frames do nothing. */
  readonly observeFrame: (credentialID: Credential.ID, frame: string) => Effect.Effect<void>
  /** What is known of every stored credential's limits; credentials nothing is known of are left out. Asks no provider. */
  readonly list: () => Effect.Effect<Entry[]>
  /** Asks the credential's provider what it has used, when the provider has a way to. */
  readonly read: (credentialID: Credential.ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AccountUsage") {}

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
// https://api-docs.deepseek.com/api/get-user-balance
const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance"
const PREFIX = "account-usage:"

const Known = Schema.Struct({
  plan: AccountUsage.Entry.fields.plan,
  windows: AccountUsage.Entry.fields.windows,
  balances: AccountUsage.Entry.fields.balances,
  updatedAt: AccountUsage.Entry.fields.updatedAt,
})
const decodeKnown = Schema.decodeUnknownOption(Known)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const http = yield* HttpClient.HttpClient
    const kv = yield* KV.Service

    // A report without a plan or a balance keeps the one known.
    const record = Effect.fnUntraced(function* (credentialID: Credential.ID, report: Partial<typeof Known.Type>) {
      const known = Option.getOrUndefined(decodeKnown(yield* kv.get(PREFIX + credentialID)))
      yield* kv.set(PREFIX + credentialID, {
        windows: [],
        ...known,
        ...report,
        updatedAt: yield* Clock.currentTimeMillis,
      })
    })

    const ask = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
      return yield* http.execute(request.pipe(HttpClientRequest.acceptJson)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.scoped,
        Effect.timeout(Duration.seconds(10)),
        Effect.orElseSucceed(() => undefined),
      )
    })

    const connections = Effect.fnUntraced(function* () {
      return (yield* integrations.list()).flatMap((integration) =>
        integration.connections.flatMap((connection) =>
          connection.type === "credential"
            ? [{ integrationID: integration.id as string, credentialID: connection.id as Credential.ID, connection }]
            : [],
        ),
      )
    })

    return Service.of({
      observe: Effect.fn("AccountUsage.observe")(function* (credentialID, headers) {
        const windows = parseHeaders(headers, yield* Clock.currentTimeMillis)
        if (windows.length > 0) yield* record(credentialID, { windows })
      }),
      observeFrame: Effect.fn("AccountUsage.observeFrame")(function* (credentialID, frame) {
        const report = parseFrame(frame)
        if (report) yield* record(credentialID, report)
      }),
      list: Effect.fn("AccountUsage.list")(function* () {
        const now = yield* Clock.currentTimeMillis
        const entries = yield* Effect.forEach(yield* connections(), ({ integrationID, credentialID }) =>
          Effect.gen(function* () {
            const known = Option.getOrUndefined(decodeKnown(yield* kv.get(PREFIX + credentialID)))
            if (!known) return []
            const windows = known.windows.map((window) => current(window, now))
            return [{ ...known, credentialID, integrationID, source: sourceOf(known), windows }]
          }),
        )
        return entries.flat()
      }),
      read: Effect.fn("AccountUsage.read")(function* (credentialID) {
        const found = (yield* connections()).find((item) => item.credentialID === credentialID)
        if (!found) return
        const value = yield* integrations.connection
          .resolve(found.connection)
          .pipe(Effect.orElseSucceed(() => undefined))
        const account = value?.type === "oauth" ? value.metadata?.accountID : undefined
        if (value?.type === "oauth" && typeof account === "string" && account !== "") {
          const body = yield* ask(
            HttpClientRequest.get(USAGE_URL).pipe(
              HttpClientRequest.bearerToken(value.access),
              HttpClientRequest.setHeaders({ "chatgpt-account-id": account, originator: "opencode" }),
            ),
          )
          const report = parseUsage(body, yield* Clock.currentTimeMillis)
          if (report) yield* record(credentialID, report)
        }
        if (value?.type === "key" && found.integrationID === "deepseek") {
          const body = yield* ask(
            HttpClientRequest.get(DEEPSEEK_BALANCE_URL).pipe(HttpClientRequest.bearerToken(value.key)),
          )
          const balances = parseBalance(body)
          if (balances) yield* record(credentialID, { balances })
        }
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Integration.node, KV.node, httpClient],
})

const sourceOf = (known: typeof Known.Type): Entry["source"] => {
  if (known.balances) return "balance"
  return known.windows.some((window) => window.kind === "primary" || window.kind === "secondary")
    ? "subscription"
    : "observed"
}

// A window that ended since the last report started again from nothing.
const current = (window: Window, now: number): Window => {
  if (window.resetsAt === undefined || window.resetsAt > now) return window
  return { kind: window.kind, usedPercent: 0, windowMinutes: window.windowMinutes }
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const percent = (value: number) => Math.min(100, Math.max(0, value))
const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))
      ? Number(value)
      : undefined
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/** The windows of a ChatGPT usage response (`rate_limit.primary_window` / `secondary_window`). */
export function parseUsage(body: unknown, now: number): { plan?: string; windows: Window[] } | undefined {
  const root = object(body)
  const limits = object(root?.rate_limit)
  if (!limits) return undefined
  const windows = (["primary", "secondary"] as const).flatMap((kind): Window[] => {
    const window = object(limits[`${kind}_window`])
    const used = finite(window?.used_percent)
    if (!window || used === undefined) return []
    const seconds = finite(window.limit_window_seconds)
    const resetAt = finite(window.reset_at)
    const resetAfter = finite(window.reset_after_seconds)
    const resetsAt =
      resetAt !== undefined ? resetAt * 1000 : resetAfter !== undefined ? now + resetAfter * 1000 : undefined
    return [
      {
        kind,
        usedPercent: percent(used),
        ...(seconds === undefined ? {} : { windowMinutes: Math.round(seconds / 60) }),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      },
    ]
  })
  if (windows.length === 0) return undefined
  const plan = root?.plan_type
  return { ...(typeof plan === "string" && plan !== "" ? { plan } : {}), windows }
}

/** What Codex reports of the account's limits over its WebSocket, in a `codex.rate_limits` frame. */
export function parseFrame(frame: string): { plan?: string; windows: Window[] } | undefined {
  // Read on every frame of an answer: only this kind is worth parsing.
  if (!frame.includes('"codex.rate_limits"')) return undefined
  const root = object(Option.getOrUndefined(decodeJson(frame)))
  const limits = object(root?.rate_limits)
  if (root?.type !== "codex.rate_limits" || !limits) return undefined
  // Some models have a limit of their own, named here, next to the account's.
  if (typeof root.metered_limit_name === "string" && root.metered_limit_name !== "codex") return undefined
  const windows = (["primary", "secondary"] as const).flatMap((kind): Window[] => {
    const window = object(limits[kind])
    const used = finite(window?.used_percent)
    if (!window || used === undefined) return []
    const minutes = finite(window.window_minutes)
    const resetAt = finite(window.reset_at)
    return [
      {
        kind,
        usedPercent: percent(used),
        ...(minutes === undefined ? {} : { windowMinutes: minutes }),
        ...(resetAt === undefined ? {} : { resetsAt: resetAt * 1000 }),
      },
    ]
  })
  if (windows.length === 0) return undefined
  return { ...(typeof root.plan_type === "string" && root.plan_type !== "" ? { plan: root.plan_type } : {}), windows }
}

/** The balances of a DeepSeek balance response (`balance_infos[].{currency,total_balance}`). */
export function parseBalance(body: unknown): AccountUsage.Balance[] | undefined {
  const infos = object(body)?.balance_infos
  if (!Array.isArray(infos)) return undefined
  const balances = infos.flatMap((info): AccountUsage.Balance[] => {
    const item = object(info)
    const total = finite(item?.total_balance)
    const currency = item?.currency
    return typeof currency === "string" && currency !== "" && total !== undefined ? [{ currency, total }] : []
  })
  return balances
}

/** The windows a provider reported in a response's headers: Codex `x-codex-*` and Anthropic `anthropic-ratelimit-*`. */
export function parseHeaders(raw: Readonly<Record<string, string>>, now: number): Window[] {
  const headers = new Map(Object.entries(raw).map(([name, value]) => [name.toLowerCase(), value]))
  const windows: Window[] = []
  for (const kind of ["primary", "secondary"] as const) {
    const used = finite(headers.get(`x-codex-${kind}-used-percent`))
    if (used === undefined) continue
    const minutes = finite(headers.get(`x-codex-${kind}-window-minutes`))
    const resetAt = finite(headers.get(`x-codex-${kind}-reset-at`))
    const resetAfter = finite(headers.get(`x-codex-${kind}-reset-after-seconds`))
    const resetsAt =
      resetAt !== undefined ? resetAt * 1000 : resetAfter !== undefined ? now + resetAfter * 1000 : undefined
    windows.push({
      kind,
      usedPercent: percent(used),
      ...(minutes === undefined ? {} : { windowMinutes: minutes }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    })
  }
  for (const kind of ["requests", "tokens", "input-tokens", "output-tokens"] as const) {
    const limit = finite(headers.get(`anthropic-ratelimit-${kind}-limit`))
    const remaining = finite(headers.get(`anthropic-ratelimit-${kind}-remaining`))
    if (limit === undefined || remaining === undefined || limit <= 0) continue
    const reset = headers.get(`anthropic-ratelimit-${kind}-reset`)
    const resetsAt = reset ? Date.parse(reset) : Number.NaN
    windows.push({
      kind,
      usedPercent: percent(((limit - remaining) / limit) * 100),
      windowMinutes: 1,
      ...(Number.isNaN(resetsAt) ? {} : { resetsAt }),
    })
  }
  return windows
}
