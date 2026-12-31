import { describe, expect } from "bun:test"
import { AIError } from "@opencode/ai/effect"
import { AccountLimits } from "@opencode/core/account-limits"
import { AccountRotation } from "@opencode/core/account-rotation"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Form } from "@opencode/core/form"
import { Integration } from "@opencode/core/integration"
import { MemoryNotes } from "@opencode/core/memory-notes"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { SessionAccount } from "@opencode/core/session/account"
import { SessionAccountSwitch } from "@opencode/core/session/runner/account-switch"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionStore } from "@opencode/core/session/store"
import { DateTime, Duration, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

// Fork (see FORK.md): with automatic rotation off, the user chooses the account that goes on.
const id = (value: string) => Credential.ID.make(value)
const ses = (value: string) => SessionSchema.ID.make(`ses_${value}`)
const quota = new AIError.QuotaExceeded({ message: "used up", retryAfterMs: 3 * 60 * 60 * 1000 })
const gpt = { id: Model.ID.make("gpt"), providerID: Provider.ID.make("openai"), name: "GPT" } as Model.Info
const free = [
  {
    credentialID: id("claude_2"),
    integrationID: Integration.ID.make("anthropic"),
    provider: "Anthropic",
    label: "Claude 2",
    blind: false,
  },
  {
    credentialID: id("chatgpt"),
    integrationID: Integration.ID.make("openai"),
    provider: "OpenAI",
    label: "ChatGPT",
    model: gpt,
    blind: false,
  },
]

const sonnet = Model.Ref.make({ id: Model.ID.make("sonnet"), providerID: Provider.ID.make("anthropic") })
const HOUR = 60 * 60 * 1000
const claude1 = { ...free[0]!, credentialID: id("claude_1"), label: "Claude 1" }
/**
 * `own`: the Session's agent has accounts of its own. `back`: when the first account the Session may use is back.
 * `resumes`: the limited subscriptions the user can wait for.
 */
const setup = (
  enabled = false,
  options: {
    readonly own?: boolean
    readonly back?: number
    readonly resumes?: AccountRotation.Resume[]
    readonly accounts?: AccountRotation.Choice[]
  } = {},
) => {
  const limits = AccountLimits.make()
  const state = {
    asked: [] as Form.CreateInput[],
    answer: undefined as string | undefined,
    published: [] as { type: string; data: Record<string, unknown> }[],
    metadata: {} as Record<string, Record<string, unknown>>,
    model: {} as Record<string, Model.Ref>,
    idle: undefined as number | undefined,
  }
  const parents: Record<string, string> = {
    [ses("child_a")]: ses("root"),
    [ses("child_b")]: ses("root"),
    [ses("child_run")]: "ses_aut_nightly_1",
  }
  const layer = SessionAccountSwitch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AccountLimits.Service, AccountLimits.Service.of(limits)),
        Layer.mock(AccountRotation.Service, {
          rotate: (credentialID, reason) =>
            (credentialID ? limits.mark(credentialID, reason) : Effect.void).pipe(Effect.as(false)),
          choices: (from) =>
            Effect.succeed({
              from: "Claude 1",
              accounts: (options.accounts ?? free).filter((account) => account.credentialID !== from),
              resumes: options.resumes ?? [],
              ...(options.back === undefined ? {} : { back: options.back }),
            }),
          assigned: () => Effect.succeed(options.own === true),
        }),
        Layer.mock(Agent.Service, {
          select: () =>
            Effect.succeed({
              id: Agent.ID.make("creatifs"),
              info: { ...Agent.Info.default(Agent.ID.make("creatifs")), name: Agent.Name.make("Créatifs") },
            }),
        }),
        Layer.mock(Form.Service, {
          ask: (form) =>
            Effect.gen(function* () {
              state.asked.push(form)
              yield* Effect.yieldNow
              if (state.answer === undefined) return { status: "cancelled" as const }
              return { status: "answered" as const, answer: { account: state.answer } }
            }),
        }),
        Layer.mock(SessionStore.Service, {
          get: (sessionID) =>
            Effect.succeed({
              id: sessionID,
              parentID: parents[sessionID],
              model: state.model[sessionID] ?? sonnet,
              time: { idle: state.idle === undefined ? undefined : DateTime.makeUnsafe(state.idle) },
              metadata: state.metadata[sessionID] ?? {
                ...(sessionID === ses("maintenance") ? { [MemoryNotes.MAINTENANCE_KEY]: true } : {}),
                note: "kept",
                [SessionAccount.METADATA_KEY]: { deepseek: "deepseek_key" },
              },
            } as never),
        }),
        Layer.mock(Bus.Service, {
          publish: ((definition: { type: string }, data: Record<string, unknown>) =>
            Effect.sync(() => {
              state.published.push({ type: definition.type, data })
              const sessionID = String(data.sessionID)
              if (data.metadata) state.metadata[sessionID] = data.metadata as Record<string, unknown>
              if (data.model) state.model[sessionID] = data.model as Model.Ref
            })) as never,
        }),
      ),
    ),
  )
  const refuse = (sessionID: SessionSchema.ID, credentialID = id("claude_1")) =>
    Effect.gen(function* () {
      const accounts = yield* SessionAccountSwitch.Service
      const refused = accounts.refused({ sessionID, credentialID, model: sonnet, reason: quota })
      yield* refused.rotate
      return yield* refused.choose.ask
    })
  return {
    limits,
    state,
    refuse,
    layer: Layer.effectDiscard(limits.save({ enabled, entries: [] })).pipe(Layer.provideMerge(layer)),
  }
}

describe("SessionAccountSwitch", () => {
  it.effect("moves the Session to the account the user picks, on its provider's model", () => {
    const test = setup()
    return Effect.gen(function* () {
      test.state.answer = "chatgpt"
      expect(yield* test.refuse(ses("root"))).toBe("moved")
      const field = test.state.asked[0]?.fields[0]
      expect(field?.type === "string" && field.options?.map((option) => option.value)).toEqual([
        "claude_2",
        "chatgpt",
        SessionAccountSwitch.STOP,
      ])
      expect(test.state.published.map((event) => event.type)).toEqual([
        "session.model.selected",
        "session.metadata.updated",
      ])
      expect(test.state.published[0]?.data.model).toMatchObject({ providerID: "openai", id: "gpt" })
      // The other pins and what else the metadata holds stay.
      expect(test.state.published[1]?.data.metadata).toEqual({
        note: "kept",
        [SessionAccount.METADATA_KEY]: { deepseek: "deepseek_key", openai: "chatgpt" },
      })
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("keeps the model on another account of the same provider", () => {
    const test = setup()
    return Effect.gen(function* () {
      test.state.answer = "claude_2"
      expect(yield* test.refuse(ses("root"))).toBe("moved")
      expect(test.state.published.map((event) => event.type)).toEqual(["session.metadata.updated"])
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("ends the turn when the user stops or dismisses the question", () => {
    const test = setup()
    return Effect.gen(function* () {
      test.state.answer = SessionAccountSwitch.STOP
      expect(yield* test.refuse(ses("root"))).toBe("stopped")
      test.state.answer = undefined
      expect(yield* test.refuse(ses("root"))).toBe("stopped")
      expect(test.state.asked).toHaveLength(2)
      expect(test.state.published).toEqual([])
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("asks once for a Session and its subagents, and again when one comes back to the limited account", () => {
    const test = setup()
    return Effect.gen(function* () {
      test.state.answer = "claude_2"
      const together = yield* Effect.all(
        [ses("child_a"), ses("child_b")].map((child) => Effect.forkChild(test.refuse(child))),
      )
      expect(yield* Effect.forEach(together, (fiber) => Fiber.join(fiber))).toEqual(["moved", "moved"])
      expect(yield* test.refuse(ses("root"))).toBe("moved")
      expect(test.state.asked).toHaveLength(1)
      expect(test.state.published.map((event) => event.data.sessionID)).toEqual([
        ses("child_a"),
        ses("child_b"),
        ses("root"),
      ])
      yield* test.refuse(ses("root"))
      expect(test.state.asked).toHaveLength(2)
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("never asks in the daily memory maintenance, which nobody watches", () => {
    const test = setup()
    return Effect.gen(function* () {
      expect(yield* test.refuse(ses("maintenance"))).toBeUndefined()
      expect(test.state.asked).toEqual([])
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("lends an account the agent was not given until one of its own is back", () => {
    const back = 3 * 60 * 60 * 1000
    const test = setup(true, { own: true, back })
    return Effect.gen(function* () {
      test.state.answer = "chatgpt"
      expect(yield* test.refuse(ses("root"))).toBe("moved")
      const field = test.state.asked[0]?.fields[0]
      expect(field?.type === "string" && field.options?.map((option) => option.value)).toEqual([
        "claude_2",
        "chatgpt",
        SessionAccountSwitch.STOP,
      ])
      // Neither the Session's model nor its account changes: it goes back to them.
      expect(test.state.published.map((event) => event.type)).toEqual(["session.metadata.updated"])
      expect(test.state.published[0]?.data.metadata).toMatchObject({
        note: "kept",
        [SessionAccount.METADATA_KEY]: { deepseek: "deepseek_key" },
        [SessionAccount.RELIEF_KEY]: {
          sessionID: ses("root"),
          until: back,
          credentialID: "chatgpt",
          model: { providerID: "openai", id: "gpt" },
        },
      })
      // Another account of the same provider serves the model that was running.
      test.state.answer = "claude_2"
      yield* test.refuse(ses("root"))
      expect(test.state.published[1]?.data.metadata).toMatchObject({
        [SessionAccount.RELIEF_KEY]: { credentialID: "claude_2", model: { providerID: "anthropic", id: "sonnet" } },
      })
    }).pipe(Effect.provide(test.layer))
  })

  const paused = (answer: SessionAccountSwitch.Answer | undefined) => {
    if (typeof answer !== "object") throw new Error(`expected a wait, got ${answer}`)
    return answer
  }

  it.effect("waits for the limited subscription the user picks, then goes on with it", () => {
    const test = setup(true, {
      accounts: [],
      resumes: [
        { ...free[1]!, at: 2 * HOUR },
        { ...claude1, at: 3 * HOUR },
      ],
    })
    return Effect.gen(function* () {
      test.state.answer = "resume:chatgpt"
      const pause = paused(yield* test.refuse(ses("root")))
      const field = test.state.asked[0]?.fields[0]
      expect(field?.type === "string" && field.options?.map((option) => option.value)).toEqual([
        "resume:chatgpt",
        "resume:claude_1",
        SessionAccountSwitch.STOP,
      ])
      expect(pause.delay).toBe(2 * HOUR)
      expect(yield* pause.dropped).toBe(false)
      yield* pause.resume
      expect(test.state.model[ses("root")]).toMatchObject({ providerID: "openai", id: "gpt" })
      // What the wait noted on the Session is gone, and the rest stays.
      expect(test.state.metadata[ses("root")]).toEqual({
        note: "kept",
        [SessionAccount.METADATA_KEY]: { deepseek: "deepseek_key", openai: "chatgpt" },
      })
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("leaves the Session as it was when it waits for its own account", () => {
    const test = setup(false, { resumes: [{ ...claude1, at: 3 * HOUR }] })
    return Effect.gen(function* () {
      test.state.answer = "resume:claude_1"
      yield* paused(yield* test.refuse(ses("root"))).resume
      expect(test.state.metadata[ses("root")]).toEqual({
        note: "kept",
        [SessionAccount.METADATA_KEY]: { deepseek: "deepseek_key" },
      })
      expect(test.state.model[ses("root")]).toBeUndefined()
      // Refused at once: the reset came later than announced, and nobody may be there to answer.
      expect(paused(yield* test.refuse(ses("root"))).delay).toBe(3 * HOUR)
      expect(test.state.asked).toHaveLength(1)
      // Refused after real work: that is another limit, and another question.
      yield* TestClock.adjust(Duration.hours(1))
      yield* test.refuse(ses("root"))
      yield* TestClock.adjust(Duration.hours(1))
      test.state.metadata = {}
      yield* test.refuse(ses("root"))
      expect(test.state.asked).toHaveLength(2)
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("ends the wait once the account is cleared early, not when a full window outlasts its limit", () => {
    const test = setup(false, { resumes: [{ ...claude1, at: 24 * HOUR }] })
    return Effect.gen(function* () {
      const accounts = yield* SessionAccountSwitch.Service
      test.state.answer = "resume:claude_1"
      const pause = paused(yield* test.refuse(ses("root")))
      expect(yield* pause.early).toBe(false)
      // The 3-hour limit is over; the week is still used up.
      yield* TestClock.adjust(Duration.hours(4))
      expect(yield* test.limits.until(id("claude_1"))).toBeUndefined()
      expect(yield* pause.early).toBe(false)
      yield* test.limits.mark(id("claude_1"), quota)
      expect(yield* pause.early).toBe(false)
      // Another Session's call goes through.
      yield* yield* accounts.lift(id("claude_1"))
      expect(yield* pause.early).toBe(true)
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("notes how long the conversation stays cached, and that the turn is over", () => {
    const test = setup()
    return Effect.gen(function* () {
      const accounts = yield* SessionAccountSwitch.Service
      const sessionID = ses("root")
      test.limits.served.set(sessionID, { credentialID: id("claude_2"), model: "m", basis: "b", at: 0 })
      yield* accounts.settled({ sessionID, credentialID: id("claude_2"), ttl: "1h", done: false })
      expect(test.limits.served.get(sessionID)).toMatchObject({ ttl: HOUR, done: false })
      // An answer that only read the cache says nothing of its lifetime: the one known stays.
      yield* accounts.settled({ sessionID, credentialID: id("claude_2"), ttl: undefined, done: true })
      expect(test.limits.served.get(sessionID)).toMatchObject({ ttl: HOUR, done: true })
      yield* accounts.settled({ sessionID, credentialID: id("claude_1"), ttl: "5m", done: false })
      expect(test.limits.served.get(sessionID)).toMatchObject({ ttl: HOUR, done: true })
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("clears a limit when a call succeeds, unless another refusal came meanwhile", () => {
    const test = setup()
    return Effect.gen(function* () {
      const accounts = yield* SessionAccountSwitch.Service
      yield* test.limits.mark(id("claude_1"), quota)
      const old = yield* accounts.lift(id("claude_1"))
      yield* TestClock.adjust(Duration.minutes(1))
      yield* test.limits.mark(id("claude_1"), quota)
      yield* old
      expect(yield* test.limits.until(id("claude_1"))).toBe(3 * HOUR + 60_000)
      yield* yield* accounts.lift(id("claude_1"))
      expect(yield* test.limits.until(id("claude_1"))).toBeUndefined()
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("ends the wait when the user picks another model meanwhile", () => {
    const test = setup(false, { resumes: [{ ...claude1, at: 3 * HOUR }] })
    return Effect.gen(function* () {
      test.state.answer = "resume:claude_1"
      const pause = paused(yield* test.refuse(ses("root")))
      test.state.model[ses("root")] = Model.Ref.make({
        id: Model.ID.make("chat"),
        providerID: Provider.ID.make("deepseek"),
      })
      expect(yield* pause.dropped).toBe(true)
      expect(test.state.metadata[ses("root")]).not.toHaveProperty(SessionAccount.RESUME_KEY)
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("makes a Session and its subagents wait together, those refused later included", () => {
    const test = setup(true, { resumes: [{ ...claude1, at: 3 * HOUR }] })
    return Effect.gen(function* () {
      test.state.answer = "resume:claude_1"
      const together = yield* Effect.all(
        [ses("child_a"), ses("child_b")].map((child) => Effect.forkChild(test.refuse(child))),
      )
      const answers = yield* Effect.forEach(together, (fiber) => Fiber.join(fiber))
      expect(answers.map((answer) => paused(answer).delay)).toEqual([3 * HOUR, 3 * HOUR])
      yield* TestClock.adjust(Duration.hours(1))
      expect(paused(yield* test.refuse(ses("root"))).delay).toBe(2 * HOUR)
      expect(test.state.asked).toHaveLength(1)
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("takes a wait up again after a restart, unless its turn was stopped", () => {
    const wait = { sessionID: ses("root"), credentialID: "claude_1", asked: 0 }
    const limited = setup(true, { resumes: [{ ...claude1, at: 3 * HOUR }] })
    const due = setup(true, { accounts: [...free, claude1] })
    return Effect.gen(function* () {
      yield* TestClock.adjust(Duration.hours(1))
      limited.state.metadata[ses("root")] = { [SessionAccount.RESUME_KEY]: wait }
      due.state.metadata[ses("root")] = { [SessionAccount.RESUME_KEY]: wait }
      expect(paused(yield* limited.refuse(ses("root")).pipe(Effect.provide(limited.layer))).delay).toBe(2 * HOUR)
      // Its time came while the app was closed.
      expect(paused(yield* due.refuse(ses("root"), id("other")).pipe(Effect.provide(due.layer))).delay).toBe(0)
      expect(limited.state.asked).toEqual([])
      expect(due.state.asked).toEqual([])
      limited.state.metadata[ses("root")] = { [SessionAccount.RESUME_KEY]: wait }
      limited.state.idle = HOUR
      yield* limited.refuse(ses("root")).pipe(Effect.provide(limited.layer))
      expect(limited.state.asked).toHaveLength(1)
    })
  })

  it.effect("asks nothing when only keys ran out: no date brings credit back", () => {
    const test = setup(true, { accounts: [], back: HOUR })
    return Effect.gen(function* () {
      expect(yield* test.refuse(ses("root"))).toBeUndefined()
      expect(test.state.asked).toEqual([])
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("lets a scheduled run fail rather than wait for an answer nobody gives", () => {
    // Whether the rotation is on or off, and for the run's subagents too.
    return Effect.forEach([true, false], (enabled) => {
      const test = setup(enabled, { resumes: [{ ...claude1, at: HOUR }] })
      return Effect.gen(function* () {
        expect(yield* test.refuse(SessionSchema.ID.make("ses_aut_nightly_1"))).toBeUndefined()
        expect(yield* test.refuse(ses("child_run"))).toBeUndefined()
        expect(test.state.asked).toEqual([])
      }).pipe(Effect.provide(test.layer))
    })
  })

  it.effect("writes the question in French and English", () =>
    Effect.sync(() => {
      const choices = { from: "Claude 1", accounts: [{ ...free[1]!, blind: true }], resumes: [] }
      const text = (french: boolean) =>
        JSON.stringify(
          SessionAccountSwitch.question(ses("root"), choices, { until: undefined, scope: "account" }, french),
        )
      expect(text(true)).toContain("Claude 1 a atteint sa limite. Reprendre la tâche avec un autre compte ?")
      expect(text(true)).toContain("OpenAI · GPT · ne voit pas l'écran")
      const back = new Date(2026, 11, 28, 14, 5).getTime()
      const until = SessionAccountSwitch.question(ses("root"), choices, { until: back, scope: "account" }, true)
      expect(until.fields[0]?.description).toContain("sa limite jusqu'au 28 décembre à 14:05.")
      const own = SessionAccountSwitch.question(
        ses("root"),
        { ...choices, back, resumes: [{ ...claude1, at: back }] },
        { until: back, scope: { agent: "Créatifs" } },
        true,
      )
      expect(own.fields[0]?.description).toBe(
        "Tous les comptes attribués à Créatifs ont atteint leur limite. Continuer avec un autre compte jusqu'au 28 décembre à 14:05 ?",
      )
      expect(own.fields[0]).toMatchObject({
        options: [
          { value: "chatgpt" },
          {
            value: "resume:claude_1",
            label: "Attendre Claude 1",
            description: "Reprise automatique le 28 décembre à 14:05",
          },
          { value: SessionAccountSwitch.STOP },
        ],
      })
      expect(text(false)).toContain("Claude 1 reached its limit. Go on with another account?")
    }),
  )
})
