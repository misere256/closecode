export * as AccountUsage from "./account-usage.js"

// Fork (see FORK.md): what each stored account has used of its provider's limits, for the sidebar's account meters.
// ChatGPT accounts are read from the usage endpoint the Codex client reads for its own meters (the 5-hour and weekly
// windows). Other accounts are known from the rate-limit headers of their last call (Anthropic API keys: requests and
// tokens per minute). DeepSeek API keys also show their prepaid balance, read from DeepSeek's balance endpoint.
// Reading usage changes nothing on the account.

import { AccountUsage as Schema } from "@opencode/schema/account-usage"
import type { Credential } from "@opencode/schema/credential"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Clock, Context, Duration, Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Integration } from "./integration.js"

export type Entry = Schema.Entry
export type Window = Schema.Window

export interface Interface {
  /** Records the limits a provider reported in the headers of a call the credential served. */
  readonly observe: (credentialID: Credential.ID, headers: Readonly<Record<string, string>>) => Effect.Effect<void>
  /** What is known of every stored credential's limits; credentials nothing is known of are left out. */
  readonly list: () => Effect.Effect<Entry[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AccountUsage") {}

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
// https://api-docs.deepseek.com/api/get-user-balance
const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance"
// The sidebar reads every account's usage whenever it is shown: a minute between reads of one account keeps a hundred
// accounts from turning into a hundred requests per redraw.
const READ_EVERY = Duration.minutes(1)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const http = yield* HttpClient.HttpClient
    const observed = new Map<string, Omit<Entry, "integrationID">>()
    const subscription = new Map<string, Omit<Entry, "integrationID">>()
    const balance = new Map<string, Omit<Entry, "integrationID">>()

    const observe = Effect.fn("AccountUsage.observe")(function* (
      credentialID: Credential.ID,
      headers: Readonly<Record<string, string>>,
    ) {
      const now = yield* Clock.currentTimeMillis
      const windows = parseHeaders(headers, now)
      if (windows.length === 0) return
      observed.set(credentialID, { credentialID, source: "observed", windows, updatedAt: now })
    })

    const readSubscription = Effect.fnUntraced(function* (credentialID: Credential.ID, access: string, account: string) {
      const now = yield* Clock.currentTimeMillis
      const known = subscription.get(credentialID)
      if (known && now - known.updatedAt < Duration.toMillis(READ_EVERY)) return known
      const body = yield* HttpClientRequest.get(USAGE_URL).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(access),
        HttpClientRequest.setHeaders({ "chatgpt-account-id": account, originator: "opencode" }),
        http.execute,
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.scoped,
        Effect.timeout(Duration.seconds(10)),
        Effect.orElseSucceed(() => undefined),
      )
      const parsed = parseUsage(body, now)
      if (!parsed) return known
      const entry = { credentialID, source: "subscription" as const, ...parsed, updatedAt: now }
      subscription.set(credentialID, entry)
      return entry
    })

    // A DeepSeek API key's prepaid balance, from DeepSeek's documented balance endpoint.
    const readBalance = Effect.fnUntraced(function* (credentialID: Credential.ID, key: string) {
      const now = yield* Clock.currentTimeMillis
      const known = balance.get(credentialID)
      if (known && now - known.updatedAt < Duration.toMillis(READ_EVERY)) return known
      const body = yield* HttpClientRequest.get(DEEPSEEK_BALANCE_URL).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(key),
        http.execute,
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.scoped,
        Effect.timeout(Duration.seconds(10)),
        Effect.orElseSucceed(() => undefined),
      )
      const balances = parseBalance(body)
      if (!balances) return known ?? observed.get(credentialID)
      const entry = {
        credentialID,
        source: "balance" as const,
        windows: observed.get(credentialID)?.windows ?? [],
        balances,
        updatedAt: now,
      }
      balance.set(credentialID, entry)
      return entry
    })

    const list = Effect.fn("AccountUsage.list")(function* () {
      const all = yield* integrations.list()
      const credentials = all.flatMap((integration) =>
        integration.connections.flatMap((connection) =>
          connection.type === "credential" ? [{ integrationID: integration.id as string, connection }] : [],
        ),
      )
      const entries = yield* Effect.forEach(
        credentials,
        ({ integrationID, connection }) =>
          Effect.gen(function* () {
            const id = connection.id as Credential.ID
            const value = yield* integrations.connection.resolve(connection).pipe(Effect.orElseSucceed(() => undefined))
            const account = value?.type === "oauth" ? value.metadata?.accountID : undefined
            const read =
              value?.type === "oauth" && typeof account === "string" && account !== ""
                ? yield* readSubscription(id, value.access, account)
                : value?.type === "key" && integrationID === "deepseek"
                  ? yield* readBalance(id, value.key)
                  : undefined
            const entry = read ?? observed.get(id)
            return entry ? [{ ...entry, integrationID }] : []
          }),
        { concurrency: 4 },
      )
      return entries.flat()
    })

    return Service.of({ observe, list })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Integration.node, httpClient],
})

const percent = (value: number) => Math.min(100, Math.max(0, value))
const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))
      ? Number(value)
      : undefined
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/** The windows of a ChatGPT usage response (`rate_limit.primary_window` / `secondary_window`). */
export function parseUsage(body: unknown, now: number): { plan?: string; windows: Window[] } | undefined {
  const root = record(body)
  const limits = record(root?.rate_limit)
  if (!limits) return undefined
  const windows = (["primary", "secondary"] as const).flatMap((kind): Window[] => {
    const window = record(limits[`${kind}_window`])
    const used = finite(window?.used_percent)
    if (!window || used === undefined) return []
    const seconds = finite(window.limit_window_seconds)
    const resetAt = finite(window.reset_at)
    const resetAfter = finite(window.reset_after_seconds)
    const resetsAt = resetAt !== undefined ? resetAt * 1000 : resetAfter !== undefined ? now + resetAfter * 1000 : undefined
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

/** The balances of a DeepSeek balance response (`balance_infos[].{currency,total_balance}`). */
export function parseBalance(body: unknown): Schema.Balance[] | undefined {
  const infos = record(body)?.balance_infos
  if (!Array.isArray(infos)) return undefined
  const balances = infos.flatMap((info): Schema.Balance[] => {
    const item = record(info)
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
    const resetsAt = resetAt !== undefined ? resetAt * 1000 : resetAfter !== undefined ? now + resetAfter * 1000 : undefined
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
