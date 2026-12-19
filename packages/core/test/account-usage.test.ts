import { describe, expect, test } from "bun:test"
import { AccountUsage } from "../src/account-usage.js"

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
      AccountUsage.parseHeaders({ "x-codex-primary-used-percent": "12", "x-codex-primary-window-minutes": "300", other: "1" }, now),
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
