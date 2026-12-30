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
  /** Fork: whether the account that takes over belongs to another provider, where this one's `retry` hook has no say. */
  readonly leaves?: Effect.Effect<boolean>
  /** Fork: asks the user which account goes on when none takes over on its own. See `SessionAccountSwitch`. */
  readonly choose?: SessionAccountSwitch.Refused["choose"]
}

export interface Decision {
  readonly retry: true
  readonly attempt: number
  readonly delay: number
  /** Fork: the wait is for an account's limit to lift. */
  readonly pause?: SessionAccountSwitch.Pause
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
        const paused = typeof answer === "object" ? answer : undefined
        const moved = rotated || answer === "moved" || paused !== undefined
        const next = moved ? { attempt: ++rotations, delay: paused?.delay ?? 0, retry: true } : usual
        if (!next) return { retry: false as const }
        // The hook answers for the provider that refused: nothing to replay there once another one goes on, and the
        // user's own answer is final.
        if (moved && (!rotated || (input.leaves && (yield* input.leaves))))
          return {
            retry: true as const,
            attempt: next.attempt,
            delay: Math.ceil(next.delay),
            moved,
            ...(paused ? { pause: paused } : {}),
          }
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
        return {
          retry: true as const,
          attempt: next.attempt,
          delay: normalized,
          ...(moved ? { moved } : {}),
          ...(paused ? { pause: paused } : {}),
        }
      })
  })

/** How often a pause looks at the clock, and at whether it is still wanted. */
const LOOK_MS = 15_000

/** Waits for the decision's delay. A pause ends sooner when it is called off, or its account works again. */
export const pause = (decision: Pick<Decision, "delay" | "pause">) =>
  Effect.gen(function* () {
    const end = (yield* Clock.currentTimeMillis) + decision.delay
    if (!decision.pause) return yield* Effect.sleep(Duration.millis(decision.delay))
    // By the clock rather than one long timer: a computer that slept meanwhile goes on as soon as it wakes up.
    while (true) {
      const left = end - (yield* Clock.currentTimeMillis)
      if (left <= 0) return yield* decision.pause.resume
      yield* Effect.sleep(Duration.millis(Math.min(LOOK_MS, left)))
      if (yield* decision.pause.dropped) return
      if (yield* decision.pause.early) return yield* decision.pause.resume
    }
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
        yield* pause({ ...input.decision, delay: remaining })
      })
    return { decide, wait }
  })
