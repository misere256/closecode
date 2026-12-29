export * as AccountUsage from "./account-usage.js"

// Fork (see FORK.md): what each stored account has used of its provider's limits, for the sidebar's account meters.
// Providers report it with the answers they give anyway: Codex and Anthropic in a response's headers, Codex in a frame
// of its WebSocket. What an answer leaves out is asked for: a DeepSeek key's prepaid balance, a Claude subscription's
// windows (through Claude Code, see `reader`), and a ChatGPT account's when its answer did not say. That happens after a
// call the account served, never twice within its delay, once for an account nothing is known of, and when the user asks.
// It changes nothing on the account. The last report of each account is kept.

import { AccountUsage } from "@opencode/schema/account-usage"
import { Credential } from "@opencode/schema/credential"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Clock, Context, Duration, Effect, Fiber, Layer, Option, Schema, Scope } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { AccountLimits } from "./account-limits.js"
import { Integration } from "./integration.js"
import { KV } from "./kv.js"

export type Entry = AccountUsage.Entry
export type Window = AccountUsage.Window

/** What a provider said of an account. A part it left out keeps the one known. */
export type Report = Partial<Pick<Entry, "plan" | "windows" | "balances">>

export interface Interface {
  /** Records the limits a provider reported in the headers of a call the credential served. */
  readonly observe: (credentialID: Credential.ID, headers: Readonly<Record<string, string>>) => Effect.Effect<void>
  /** Records the limits Codex reports in a frame of the WebSocket the credential serves; other frames do nothing. */
  readonly observeFrame: (credentialID: Credential.ID, frame: string) => Effect.Effect<void>
  /** A call the credential served ended: asks its provider, in the background, for what the answer did not report. */
  readonly served: (credentialID: Credential.ID) => Effect.Effect<void>
  /** What is known of every stored credential's limits; credentials nothing is known of are left out. Asks no provider. */
  readonly list: () => Effect.Effect<Entry[]>
  /** Asks about the credentials nothing is known of, once, and waits a moment for the answers still on their way. */
  readonly settle: () => Effect.Effect<void>
  /**
   * Asks the credential's provider what it has used, when the provider has a way to. The user asked: an answer that
   * shows room ends the limit the credential was set aside for.
   */
  readonly read: (credentialID: Credential.ID) => Effect.Effect<void>
  /** Lets a plugin ask for the accounts of an integration, at most once per `every` after their calls. */
  readonly reader: (
    integrationID: string,
    reader: { readonly every: Duration.Input; readonly read: Reader },
  ) => Effect.Effect<void, never, Scope.Scope>
}

export type Reader = (value: Credential.Value) => Effect.Effect<Report | undefined>

export class Service extends Context.Service<Service, Interface>()("@opencode/AccountUsage") {}

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
// https://api-docs.deepseek.com/api/get-user-balance
const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance"
const PREFIX = "account-usage:"
// How long an answer to `settle` waits for a provider before giving what is known already.
const SETTLE = Duration.seconds(5)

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
    const limits = yield* AccountLimits.Service
    const integrations = yield* Integration.Service
    const http = yield* HttpClient.HttpClient
    const kv = yield* KV.Service
    const scope = yield* Scope.Scope
    const readers = new Map<string, { readonly every: Duration.Duration; readonly read: Reader }>()
    // The accounts whose last answer said what they used, those asked about and when, and the questions still open.
    const reported = new Set<Credential.ID>()
    const asked = new Map<Credential.ID, number>()
    const open = new Map<Credential.ID, Fiber.Fiber<void>>()

    // A report without a plan or a balance keeps the one known.
    const record = Effect.fnUntraced(function* (credentialID: Credential.ID, report: Report) {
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

    readers.set("openai", {
      every: Duration.minutes(1),
      read: Effect.fnUntraced(function* (value) {
        const account = value.type === "oauth" ? value.metadata?.accountID : undefined
        if (value.type !== "oauth" || typeof account !== "string" || account === "") return undefined
        const body = yield* ask(
          HttpClientRequest.get(USAGE_URL).pipe(
            HttpClientRequest.bearerToken(value.access),
            HttpClientRequest.setHeaders({ "chatgpt-account-id": account, originator: "opencode" }),
          ),
        )
        return parseUsage(body, yield* Clock.currentTimeMillis)
      }),
    })
    readers.set("deepseek", {
      every: Duration.seconds(15),
      read: Effect.fnUntraced(function* (value) {
        if (value.type !== "key") return undefined
        const body = yield* ask(
          HttpClientRequest.get(DEEPSEEK_BALANCE_URL).pipe(HttpClientRequest.bearerToken(value.key)),
        )
        const balances = parseBalance(body)
        return balances && { balances }
      }),
    })

    const update = Effect.fn("AccountUsage.update")(function* (credentialID: Credential.ID) {
      const found = (yield* connections()).find((item) => item.credentialID === credentialID)
      const reader = found && readers.get(found.integrationID)
      if (!found || !reader) return
      asked.set(credentialID, yield* Clock.currentTimeMillis)
      const value = yield* integrations.connection.resolve(found.connection).pipe(Effect.orElseSucceed(() => undefined))
      const report = value && (yield* reader.read(value))
      if (report) yield* record(credentialID, report)
      return report
    })

    // One question at a time for each account, answered whether or not what asked it is still there.
    const start = Effect.fnUntraced(function* (credentialID: Credential.ID) {
      if (open.has(credentialID)) return
      const fiber = yield* update(credentialID).pipe(Effect.asVoid, Effect.forkIn(scope))
      open.set(credentialID, fiber)
      fiber.addObserver(() => open.delete(credentialID))
    }, Effect.uninterruptible)

    return Service.of({
      observe: Effect.fn("AccountUsage.observe")(function* (credentialID, headers) {
        const windows = parseHeaders(headers, yield* Clock.currentTimeMillis)
        if (windows.length === 0) return
        reported.add(credentialID)
        yield* record(credentialID, { windows })
      }),
      observeFrame: Effect.fn("AccountUsage.observeFrame")(function* (credentialID, frame) {
        const report = parseFrame(frame)
        if (!report) return
        reported.add(credentialID)
        yield* record(credentialID, report)
      }),
      served: Effect.fn("AccountUsage.served")(function* (credentialID) {
        if (reported.delete(credentialID)) return
        const integrationID = (yield* connections()).find((item) => item.credentialID === credentialID)?.integrationID
        const reader = integrationID === undefined ? undefined : readers.get(integrationID)
        if (!reader) return
        const last = asked.get(credentialID)
        if (last !== undefined && (yield* Clock.currentTimeMillis) - last < Duration.toMillis(reader.every)) return
        yield* start(credentialID)
      }),
      settle: Effect.fn("AccountUsage.settle")(function* () {
        for (const { integrationID, credentialID } of yield* connections()) {
          if (asked.has(credentialID) || !readers.has(integrationID)) continue
          if (Option.isNone(decodeKnown(yield* kv.get(PREFIX + credentialID)))) yield* start(credentialID)
        }
        yield* Fiber.awaitAll([...open.values()]).pipe(Effect.timeoutOption(SETTLE))
      }),
      reader: Effect.fn("AccountUsage.reader")(function* (integrationID, reader) {
        const added = { every: Duration.fromInputUnsafe(reader.every), read: reader.read }
        readers.set(integrationID, added)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (readers.get(integrationID) === added) readers.delete(integrationID)
          }),
        )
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
      // Only when the user asks: the usage a provider reports lags behind the refusal of a per-minute limit.
      read: Effect.fn("AccountUsage.read")(function* (credentialID) {
        const report = yield* update(credentialID)
        if (report && hasRoom(report)) yield* limits.clear(credentialID)
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [AccountLimits.node, Integration.node, KV.node, httpClient],
})

const hasRoom = (report: Report) => {
  if (report.balances) return report.balances.some((balance) => balance.total > 0)
  const windows = report.windows ?? []
  return windows.length > 0 && windows.every((window) => window.usedPercent < 100)
}

const sourceOf = (known: typeof Known.Type): Entry["source"] => {
  if (known.balances) return "balance"
  return known.windows.some((window) => window.kind === "primary" || window.kind === "secondary")
    ? "subscription"
    : "observed"
}

// A window that ended since the last report started again from nothing.
const current = (window: Window, now: number): Window => {
  if (window.resetsAt === undefined || window.resetsAt > now) return window
  return {
    kind: window.kind,
    ...(window.model === undefined ? {} : { model: window.model }),
    usedPercent: 0,
    windowMinutes: window.windowMinutes,
  }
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
