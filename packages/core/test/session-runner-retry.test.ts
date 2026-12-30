import { describe, expect, test } from "bun:test"
import { AIError, HttpContext } from "@opencode/ai/effect"
import { ModelRetry } from "@opencode/core/model-retry"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/core/provider"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Clock, Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const timeout = new AIError({
  reason: new AIError.Timeout({ message: "Timed out", operation: "request" }),
})
const internal = new AIError({ reason: new AIError.Provider({ problem: "internal", message: "internal" }) })
const dnsFailure = new AIError({
  reason: new AIError.Network({
    message: "getaddrinfo ENOTFOUND opencode.ai",
    transport: "http",
    operation: "request",
    code: "ENOTFOUND",
    url: "https://opencode.ai/zen/v1/responses",
  }),
})
const refused = new AIError({
  reason: new AIError.Network({
    message: "Unable to connect",
    transport: "http",
    operation: "request",
    code: "ECONNREFUSED",
  }),
})
const certificate = new AIError({
  reason: new AIError.Network({
    message: "DEPTH_ZERO_SELF_SIGNED_CERT: self signed certificate",
    transport: "http",
    operation: "request",
    code: "DEPTH_ZERO_SELF_SIGNED_CERT",
  }),
})

const input = (cause: AIError) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
  hook: () => Effect.void,
  retry: cause.isRetryable,
})

// Decisions for `count` consecutive failures of the same cause within one step.
const decisions = (cause: AIError, count: number) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: boolean[] = []
    for (let i = 0; i < count; i++) results.push((yield* policy(input(cause))).retry)
    return results
  })

describe("SessionRunnerRetry.policy", () => {
  it.effect("stops retrying transport timeouts after three attempts", () =>
    Effect.gen(function* () {
      expect(yield* decisions(timeout, 4)).toEqual([true, true, true, false])
    }),
  )

  it.effect("keeps the general allowance for other transient failures", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("keeps retrying an unreachable host for an hour with gaps of at most 30 seconds", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const started = yield* Clock.currentTimeMillis
      const delays: number[] = []
      while (true) {
        const decision = yield* policy(input(dnsFailure))
        if (!decision.retry) break
        delays.push(decision.delay)
        yield* TestClock.adjust(Duration.millis(decision.delay))
      }
      const waited = (yield* Clock.currentTimeMillis) - started
      expect(delays.length).toBeGreaterThan(100)
      expect(Math.max(...delays)).toBeLessThanOrEqual(30_000)
      expect(waited).toBeGreaterThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW))
      expect(waited).toBeLessThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW) + 30_000)
    }),
  )

  it.effect("keeps a refused connection on the general allowance", () =>
    Effect.gen(function* () {
      expect(ModelRetry.isUnreachable(refused)).toBe(false)
      expect(yield* decisions(refused, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("doesn't retry a certificate failure even when the transport marks it retryable", () =>
    Effect.gen(function* () {
      expect(certificate.isRetryable).toBe(true)
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      expect((yield* policy({ ...input(certificate), retry: true })).retry).toBe(false)
    }),
  )

  it.effect("doesn't spend the general allowance on an unreachable host", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      for (let i = 0; i < 20; i++) expect((yield* policy(input(dnsFailure))).retry).toBe(true)
      const results: boolean[] = []
      for (let i = 0; i < 11; i++) results.push((yield* policy(input(internal))).retry)
      expect(results).toEqual([...Array(10).fill(true), false])
    }),
  )
})

// Fork (see FORK.md): automatic account rotation.
describe("SessionRunnerRetry.policy account rotation", () => {
  const quota = new AIError({ reason: new AIError.QuotaExceeded({ message: "The usage limit has been reached" }) })

  it.effect("retries at once on another account, even for a quota that waiting would not lift", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      expect(quota.isRetryable).toBe(false)
      expect(yield* policy({ ...input(quota), rotate: Effect.succeed(true) })).toEqual({
        retry: true,
        attempt: 1,
        delay: 0,
        moved: true,
      })
      // Once no other account is free, the usual decision applies: a used-up quota is not retried.
      expect((yield* policy({ ...input(quota), rotate: Effect.succeed(false) })).retry).toBe(false)
    }),
  )

  it.effect("asks for an account at once when the limit lasts, and ends the turn when the user keeps theirs", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const choose = (answer: "moved" | "stopped" | undefined, lasting = true) => ({
        ...input(quota),
        rotate: Effect.succeed(false),
        choose: { lasting, ask: Effect.succeed(answer) },
      })
      expect(yield* policy(choose("moved"))).toEqual({ retry: true, attempt: 1, delay: 0, moved: true })
      expect((yield* policy({ ...choose("stopped"), retry: true })).retry).toBe(false)
      // Nobody to ask: the usual decision applies.
      expect((yield* policy(choose(undefined))).retry).toBe(false)
    }),
  )

  it.effect("waits a short throttle out before asking", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const asked: number[] = []
      const throttled = {
        ...input(quota),
        retry: true,
        choose: { lasting: false, ask: Effect.sync(() => (asked.push(1), "moved" as const)) },
      }
      for (let i = 0; i < 10; i++) expect((yield* policy(throttled)).retry).toBe(true)
      expect(asked).toEqual([])
      expect((yield* policy(throttled)).retry).toBe(true)
      expect(asked).toEqual([1])
    }),
  )

  it.effect("hands the Session over once a wait is over, and not when it is called off", () =>
    Effect.gen(function* () {
      const done: string[] = []
      const state = { dropped: false, early: false }
      const wait = (name: string) =>
        SessionRunnerRetry.pause({
          delay: Duration.toMillis(Duration.hours(2)),
          pause: {
            delay: 0,
            dropped: Effect.sync(() => state.dropped),
            early: Effect.sync(() => state.early),
            resume: Effect.sync(() => void done.push(name)),
          },
        })
      const kept = yield* Effect.forkChild(wait("kept"))
      yield* TestClock.adjust(Duration.minutes(119))
      expect(done).toEqual([])
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Fiber.join(kept)
      const dropped = yield* Effect.forkChild(wait("dropped"))
      yield* TestClock.adjust(Duration.minutes(1))
      state.dropped = true
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Fiber.join(dropped)
      expect(done).toEqual(["kept"])
      // The account works again before its time.
      state.dropped = false
      const early = yield* Effect.forkChild(wait("early"))
      yield* TestClock.adjust(Duration.minutes(1))
      state.early = true
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Fiber.join(early)
      expect(done).toEqual(["kept", "early"])
    }),
  )

  it.effect("moves to another account whatever the refusing provider's hook says, and asks it only for retries on that account", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const asked: unknown[] = []
      const refusing = {
        ...input(quota),
        hook: (event: { decision: unknown }) => Effect.sync(() => {
          asked.push(event.decision)
          event.decision = { retry: false }
        }),
      }
      const moved = { retry: true, attempt: 1, delay: 0, moved: true } as const
      // A limit moves the step to the next account, of the same provider or not, even when that provider always refuses retries.
      expect(yield* policy({ ...refusing, rotate: Effect.succeed(true) })).toEqual(moved)
      // The account the user picks, or the wait they choose, moves the step too.
      const ask = Effect.succeed("moved" as const)
      expect(yield* policy({ ...refusing, rotate: Effect.succeed(false), choose: { lasting: true, ask } })).toMatchObject({
        ...moved,
        attempt: 2,
      })
      expect(asked).toEqual([])
      // Staying on the same account keeps the provider's say over retries there.
      expect((yield* policy({ ...input(timeout), hook: refusing.hook })).retry).toBe(false)
      expect(asked).toHaveLength(1)
    }),
  )
})

describe("ModelRetry.retryOneShot", () => {
  it.effect("doesn't replay a call whose response was cut off by the network going down", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Network is down",
          transport: "http",
          operation: "read",
          code: "ENETDOWN",
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )

  it.effect("doesn't replay a call cut off after a successful response that said to retry", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Connection lost while reading the response: ECONNRESET",
          transport: "http",
          operation: "read",
          code: "ECONNRESET",
          http: new HttpContext({ url: "https://example.com", status: 200, headers: { "x-should-retry": "true" } }),
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )
})

describe("toSessionError", () => {
  test("names the network when the provider's host can't be reached", () => {
    expect(toSessionError(dnsFailure)).toEqual({
      type: "provider.transport",
      message: "Can't reach opencode.ai. Check the network connection. (getaddrinfo ENOTFOUND opencode.ai)",
    })
    expect(toSessionError(refused)).toEqual({ type: "provider.transport", message: "Unable to connect" })
  })

  test("explains the stale trust store on a certificate failure", () => {
    expect(toSessionError(certificate).message).toContain("opencode service restart")
  })
})
