import { describe, expect, test } from "bun:test"
import { Credential } from "@opencode/schema/credential"
import { Integration } from "@opencode/core/integration"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { AIError } from "@opencode/ai/effect"
import { AccountLimits } from "@opencode/core/account-limits"
import { AccountUsage } from "../src/account-usage.js"
import { testEffect } from "./lib/effect"

const now = 1_000_000_000_000

describe("AccountUsage.parseUsage", () => {
  test("reads the ChatGPT 5-hour and weekly windows", () => {
    expect(
      AccountUsage.parseUsage(
        {
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_after_seconds: 600 },
            secondary_window: { used_percent: 7.5, limit_window_seconds: 604800, reset_at: 1_000_000_100 },
          },
        },
        now,
      ),
    ).toEqual({
      plan: "plus",
      windows: [
        { kind: "primary", usedPercent: 42, windowMinutes: 300, resetsAt: now + 600_000 },
        { kind: "secondary", usedPercent: 7.5, windowMinutes: 10080, resetsAt: 1_000_000_100_000 },
      ],
    })
  })

  test("returns nothing for an answer without windows", () => {
    expect(AccountUsage.parseUsage({ rate_limit: {} }, now)).toBeUndefined()
    expect(AccountUsage.parseUsage("nope", now)).toBeUndefined()
  })
})

describe("AccountUsage.parseHeaders", () => {
  test("reads Anthropic per-minute limits", () => {
    expect(
      AccountUsage.parseHeaders(
        {
          "Anthropic-RateLimit-Requests-Limit": "50",
          "anthropic-ratelimit-requests-remaining": "40",
          "anthropic-ratelimit-requests-reset": "2001-09-09T01:47:00Z",
        },
        now,
      ),
    ).toEqual([{ kind: "requests", usedPercent: 20, windowMinutes: 1, resetsAt: Date.parse("2001-09-09T01:47:00Z") }])
  })

  test("reads Codex usage headers and ignores unrelated ones", () => {
    expect(
      AccountUsage.parseHeaders(
        { "x-codex-primary-used-percent": "12", "x-codex-primary-window-minutes": "300", other: "1" },
        now,
      ),
    ).toEqual([{ kind: "primary", usedPercent: 12, windowMinutes: 300 }])
    expect(AccountUsage.parseHeaders({ "content-type": "text/event-stream" }, now)).toEqual([])
  })
})

describe("AccountUsage.parseBalance", () => {
  test("reads each currency's total from a DeepSeek balance response", () => {
    expect(
      AccountUsage.parseBalance({
        is_available: true,
        balance_infos: [
          { currency: "CNY", total_balance: "110.00", granted_balance: "10.00", topped_up_balance: "100.00" },
          { currency: "USD", total_balance: "2.5" },
          { currency: "", total_balance: "1" },
        ],
      }),
    ).toEqual([
      { currency: "CNY", total: 110 },
      { currency: "USD", total: 2.5 },
    ])
  })

  test("refuses a body that is not a balance response", () => {
    expect(AccountUsage.parseBalance({ error: "unauthorized" })).toBeUndefined()
    expect(AccountUsage.parseBalance(null)).toBeUndefined()
  })
})

describe("AccountUsage.parseFrame", () => {
  const frame = {
    type: "codex.rate_limits",
    plan_type: "plus",
    rate_limits: {
      primary: { used_percent: 12.5, window_minutes: 300, reset_at: 1_000_000_100 },
      secondary: { used_percent: 40, window_minutes: 10080, reset_at: 1_000_600_000 },
    },
  }

  test("reads the windows Codex reports over its WebSocket", () => {
    expect(AccountUsage.parseFrame(JSON.stringify(frame))).toEqual({
      plan: "plus",
      windows: [
        { kind: "primary", usedPercent: 12.5, windowMinutes: 300, resetsAt: 1_000_000_100_000 },
        { kind: "secondary", usedPercent: 40, windowMinutes: 10080, resetsAt: 1_000_600_000_000 },
      ],
    })
  })

  test("ignores other frames, a model's own limit and text that names the frame", () => {
    expect(AccountUsage.parseFrame(JSON.stringify({ type: "response.created" }))).toBeUndefined()
    expect(AccountUsage.parseFrame(JSON.stringify({ ...frame, metered_limit_name: "codex_other" }))).toBeUndefined()
    expect(
      AccountUsage.parseFrame(JSON.stringify({ type: "response.output_text.delta", delta: '"codex.rate_limits"' })),
    ).toBeUndefined()
    expect(AccountUsage.parseFrame('{"codex.rate_limits"')).toBeUndefined()
  })
})

describe("AccountUsage.Service", () => {
  const chatgpt = Credential.ID.make("cred_chatgpt")
  const deepseek = Credential.ID.make("cred_deepseek")
  const unused = () => Effect.die("unused")
  const asked: string[] = []
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      asked.push(request.url)
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ balance_infos: [{ currency: "USD", total_balance: "2.5" }] }),
      )
    }),
  )
  const connection = (id: Credential.ID) => ({ type: "credential" as const, id, label: id })
  const it = testEffect(
    AppNodeBuilder.build(LayerNode.group([AccountUsage.node, AccountLimits.node]), [
      AccountLimits.node.replace(
        Layer.sync(AccountLimits.Service, () => AccountLimits.Service.of(AccountLimits.make())),
      ),
      httpClient.replace(Layer.succeed(HttpClient.HttpClient, http)),
      Integration.node.replace(
        Layer.mock(Integration.Service, {
          list: () =>
            Effect.succeed([
              { id: Integration.ID.make("openai"), name: "OpenAI", methods: [], connections: [connection(chatgpt)] },
              {
                id: Integration.ID.make("deepseek"),
                name: "DeepSeek",
                methods: [],
                connections: [connection(deepseek)],
              },
            ] as never),
          revision: () => 0,
          connection: {
            active: unused,
            resolve: () => Effect.succeed(Credential.Key.make({ type: "key", key: "test" })),
            key: unused,
            external: unused,
            activate: unused,
            remove: unused,
            status: unused,
          },
          oauth: { connect: unused, status: unused, complete: unused, cancel: unused },
          command: { connect: unused, status: unused, cancel: unused },
        }),
      ),
    ]),
  )

  const balance = "https://api.deepseek.com/user/balance"

  it.effect("asks for a balance after the calls a key served, and not again at once", () =>
    Effect.gen(function* () {
      const usage = yield* AccountUsage.Service
      asked.length = 0
      expect(yield* usage.list()).toEqual([])
      expect(asked).toEqual([])

      yield* usage.served(deepseek)
      yield* usage.settle()
      expect(asked).toEqual([balance])
      expect(yield* usage.list()).toMatchObject([
        { credentialID: deepseek, source: "balance", balances: [{ currency: "USD", total: 2.5 }] },
      ])

      yield* usage.served(deepseek)
      yield* usage.settle()
      expect(asked).toEqual([balance])

      yield* TestClock.adjust("20 seconds")
      yield* usage.served(deepseek)
      yield* usage.settle()
      expect(asked).toEqual([balance, balance])
    }),
  )

  it.effect("ends a limit when the user refreshes and there is room, never by itself", () =>
    Effect.gen(function* () {
      const usage = yield* AccountUsage.Service
      const limits = yield* AccountLimits.Service
      const quota = new AIError.QuotaExceeded({ message: "used up" })
      yield* limits.mark(deepseek, quota)
      yield* usage.served(deepseek)
      yield* usage.settle()
      expect(yield* limits.until(deepseek)).toBeDefined()
      yield* usage.read(deepseek)
      expect(yield* limits.until(deepseek)).toBeUndefined()

      const week = { used: 100 }
      yield* usage.reader("openai", {
        every: 0,
        read: () =>
          Effect.sync(() => ({
            windows: [
              { kind: "primary", usedPercent: 10 },
              { kind: "secondary", usedPercent: week.used },
            ],
          })),
      })
      yield* limits.mark(chatgpt, quota)
      yield* usage.read(chatgpt)
      expect(yield* limits.until(chatgpt)).toBeDefined()
      week.used = 0
      yield* usage.read(chatgpt)
      expect(yield* limits.until(chatgpt)).toBeUndefined()
    }),
  )

  it.effect("does not ask about an account whose answer said what it used", () =>
    Effect.gen(function* () {
      const usage = yield* AccountUsage.Service
      let reads = 0
      yield* usage.reader("openai", {
        every: 0,
        read: () =>
          Effect.sync(() => {
            reads++
            return { plan: "plus", windows: [{ kind: "primary", usedPercent: 40, windowMinutes: 300 }] }
          }),
      })
      yield* usage.observe(chatgpt, { "x-codex-primary-used-percent": "12", "x-codex-primary-window-minutes": "300" })
      yield* usage.served(chatgpt)
      yield* usage.settle()
      expect(reads).toBe(0)
      expect((yield* usage.list()).find((item) => item.credentialID === chatgpt)).toMatchObject({
        source: "subscription",
        windows: [{ kind: "primary", usedPercent: 12 }],
      })

      yield* usage.served(chatgpt)
      yield* usage.settle()
      expect(reads).toBe(1)
      expect((yield* usage.list()).find((item) => item.credentialID === chatgpt)).toMatchObject({
        plan: "plus",
        windows: [{ kind: "primary", usedPercent: 40 }],
      })
    }),
  )

  it.effect("asks once about an account nothing is known of", () =>
    Effect.gen(function* () {
      const usage = yield* AccountUsage.Service
      asked.length = 0
      yield* usage.settle()
      yield* usage.settle()
      expect(asked).toEqual([balance])
    }),
  )

  it.effect("shows a window that ended as empty", () =>
    Effect.gen(function* () {
      const usage = yield* AccountUsage.Service
      yield* usage.observe(chatgpt, {
        "x-codex-primary-used-percent": "90",
        "x-codex-primary-reset-after-seconds": "60",
      })
      yield* TestClock.adjust("2 minutes")
      expect((yield* usage.list())[0]?.windows).toEqual([{ kind: "primary", usedPercent: 0 }])
    }),
  )
})
