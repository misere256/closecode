export * as ClaudePlanUsage from "./plan-usage.js"

// Fork (see FORK.md): what a Claude subscription has used of its plan. Its calls go through Claude Code, whose answers
// say nothing of it, but Claude Code tells it when asked, the way its own `/usage` does.

import type { Query, SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option } from "effect"
import { AccountUsage } from "../../../../account-usage.js"
import { ClaudeProvider } from "../provider.js"
import type { ClaudeIO } from "./io.js"
import { ClaudeProbe } from "./probe.js"
import { ClaudeQueryOptions } from "./query-options.js"
import type { ClaudeSessions } from "./sessions.js"

// Anthropic refuses this question when it comes too often.
const EVERY = "3 minutes"
const FIVE_HOURS = 5 * 60
const WEEK = 7 * 24 * 60

export async function ask(session: Query) {
  const usage = await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
  return report(usage)
}

export function report(usage: SDKControlGetUsageResponse): AccountUsage.Report | undefined {
  // An API key or a cloud provider has no plan, and Claude Code says so.
  const limits = usage.rate_limits
  if (!limits) return undefined
  const windows = [
    window("primary", FIVE_HOURS, limits.five_hour),
    window("secondary", WEEK, limits.seven_day),
    window("secondary", WEEK, limits.seven_day_opus, "Opus"),
    window("secondary", WEEK, limits.seven_day_sonnet, "Sonnet"),
    ...(limits.model_scoped ?? []).map((scoped) => window("secondary", WEEK, scoped, scoped.display_name)),
  ].flat()
  if (windows.length === 0) return undefined
  // The same models can come under both of their names.
  const seen = new Set<string>()
  return {
    ...(usage.subscription_type ? { plan: usage.subscription_type } : {}),
    windows: windows.filter((item) => {
      const key = `${item.kind} ${item.model ?? ""}`
      return !seen.has(key) && seen.add(key)
    }),
  }
}

function window(
  kind: "primary" | "secondary",
  windowMinutes: number,
  limit: { readonly utilization: number | null; readonly resets_at: string | null } | null | undefined,
  model?: string,
): AccountUsage.Window[] {
  if (limit?.utilization === null || limit?.utilization === undefined) return []
  const resetsAt = limit.resets_at === null ? Number.NaN : Date.parse(limit.resets_at)
  return [
    {
      kind,
      ...(model === undefined ? {} : { model }),
      usedPercent: Math.min(100, Math.max(0, limit.utilization)),
      windowMinutes,
      ...(Number.isNaN(resetsAt) ? {} : { resetsAt }),
    },
  ]
}

export const register = Effect.fn("ClaudePlanUsage.register")(function* (
  ctx: Context,
  io: ClaudeIO.Interface,
  sessions: ClaudeSessions.Interface,
) {
  const accounts = yield* Effect.serviceOption(AccountUsage.Service)
  if (Option.isNone(accounts)) return
  yield* accounts.value.reader(ClaudeProvider.ID, {
    every: EVERY,
    read: (credential) =>
      Effect.gen(function* () {
        const env = ClaudeQueryOptions.withoutDefaultFolder(yield* ClaudeProvider.account(ctx, credential), io)
        const running = sessions.running(env.CLAUDE_CONFIG_DIR)
        if (running) return yield* Effect.tryPromise(() => running.planUsage()).pipe(Effect.timeout("10 seconds"))
        const executable = io.which()
        if (!executable) return undefined
        return yield* ClaudeProbe.use(ClaudeQueryOptions.base({ executable, io, connection: env }), (session) =>
          Effect.tryPromise(() => ask(session)).pipe(Effect.timeout("20 seconds")),
        )
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Claude Code did not say what the plan has left", { cause: error }).pipe(
            Effect.as(undefined),
          ),
        ),
      ),
  })
})
