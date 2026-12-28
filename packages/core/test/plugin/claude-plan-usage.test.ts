import { expect, test } from "bun:test"
import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk"
import { ClaudePlanUsage } from "../../src/plugin/provider/claude-agent/claude/plan-usage"

const answer = (rate_limits: SDKControlGetUsageResponse["rate_limits"]): SDKControlGetUsageResponse => ({
  session: {
    total_cost_usd: 0,
    total_api_duration_ms: 0,
    total_duration_ms: 0,
    total_lines_added: 0,
    total_lines_removed: 0,
    model_usage: {},
  },
  subscription_type: rate_limits ? "pro" : null,
  rate_limits_available: rate_limits !== null,
  rate_limits,
  behaviors: null,
})

test("reads the plan's windows, and names the models of those that count only some", () => {
  expect(
    ClaudePlanUsage.report(
      answer({
        five_hour: { utilization: 66, resets_at: "2026-12-29T00:00:00Z" },
        seven_day: { utilization: 27.5, resets_at: null },
        seven_day_opus: { utilization: 80, resets_at: null },
        seven_day_sonnet: null,
        model_scoped: [{ display_name: "Opus", utilization: 80, resets_at: null }],
      }),
    ),
  ).toEqual({
    plan: "pro",
    windows: [
      { kind: "primary", usedPercent: 66, windowMinutes: 300, resetsAt: Date.parse("2026-12-29T00:00:00Z") },
      { kind: "secondary", usedPercent: 27.5, windowMinutes: 10080 },
      { kind: "secondary", model: "Opus", usedPercent: 80, windowMinutes: 10080 },
    ],
  })
})

test("says nothing of an account without a plan, or a plan without figures", () => {
  expect(ClaudePlanUsage.report(answer(null))).toBeUndefined()
  expect(ClaudePlanUsage.report(answer({ five_hour: { utilization: null, resets_at: null } }))).toBeUndefined()
})
