export * as SessionRunnerRetry from "./retry.js"

import { AIError } from "@opencode/ai/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionError } from "@opencode/schema/session-error"
import { Clock, Duration, Effect } from "effect"
import { Bus } from "../../bus.js"
import { ModelRetry } from "../../model-retry.js"
import type { PluginHooks } from "../../plugin/hooks.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import type { SessionAccountSwitch } from "./account-switch.js"

interface Input {
  readonly cause: AIError
  readonly error: SessionError.Error
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly hook: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  readonly retry: boolean
  /**
   * Fork (see FORK.md): sets aside the account that served the call when the provider refused it for a limit, and
   * tells whether another account can serve the next attempt. A step that can move to another account retries at once.
   */
  readonly rotate?: Effect.Effect<boolean>
  /** Fork: asks the user which account goes on when none takes over on its own. See `SessionAccountSwitch`. */
  readonly choose?: SessionAccountSwitch.Refused["choose"]
}

export interface Decision {
  readonly retry: true
  readonly attempt: number
  readonly delay: number
  /** Fork: another account serves the next attempt, so whatever was prepared for this one is resolved again. */
  readonly moved?: boolean
}

export const policy = (sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const decide = yield* ModelRetry.policy
    let rotations = 0
    return (input: Input) =>
      Effect.gen(function* () {
        // A refused account always leaves the rotation for good, so these retries end once every account is limited.
        const rotated = input.rotate !== undefined && (yield* input.rotate)
        const usual = rotated ? undefined : yield* decide(input)
        // A short throttle is waited out as usual; the user is asked once waiting is no answer.
        const answer =
          !rotated && input.choose && (input.choose.lasting || !usual?.retry) ? yield* input.choose.ask : undefined
        if (answer === "stopped") return { retry: false as const }
        const moved = rotated || answer === "moved"
        const next = moved ? { attempt: ++rotations, delay: 0, retry: true } : usual
        if (!next) return { retry: false as const }
        const event: PluginHooks.Domains["session"]["retry"] = {
          sessionID,
          agent: input.agent,
          model: input.model,
          error: input.error,
          attempt: next.attempt,
          decision: next.retry ? { retry: true, delay: next.delay } : { retry: false },
        }
        yield* input.hook(event)
        if (!event.decision.retry) return event.decision
        const normalized =
          Number.isFinite(event.decision.delay) && event.decision.delay >= 0
            ? Math.ceil(event.decision.delay)
            : next.delay
        return { retry: true as const, attempt: next.attempt, delay: normalized, ...(moved ? { moved } : {}) }
      })
  })

export const make = (bus: Bus.Interface, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const decide = yield* policy(sessionID)
    const wait = (input: {
      readonly decision: Decision
      readonly assistantMessageID: SessionMessage.ID
      readonly error: SessionError.Error
    }) =>
      Effect.gen(function* () {
        const scheduled = yield* Clock.currentTimeMillis
        yield* bus.publish(SessionEvent.RetryScheduled, {
          sessionID,
          assistantMessageID: input.assistantMessageID,
          attempt: input.decision.attempt,
          at: scheduled + input.decision.delay,
          error: input.error,
        })
        const remaining = Math.max(0, scheduled + input.decision.delay - (yield* Clock.currentTimeMillis))
        yield* Effect.sleep(Duration.millis(remaining))
      })
    return { decide, wait }
  })
