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
import { Duration, Effect, Fiber, Layer } from "effect"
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
/** `own`: the Session's agent has accounts of its own. `back`: when the first account the Session may use is back. */
const setup = (enabled = false, options: { readonly own?: boolean; readonly back?: number } = {}) => {
  const limits = AccountLimits.make()
  const state = {
    asked: [] as Form.CreateInput[],
    answer: undefined as string | undefined,
    published: [] as { type: string; data: Record<string, unknown> }[],
    ready: false,
    relief: undefined as SessionAccount.Relief | undefined,
  }
  const parents: Record<string, string> = { [ses("child_a")]: ses("root"), [ses("child_b")]: ses("root") }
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
              accounts: free.filter((account) => account.credentialID !== from),
              ...(options.back === undefined ? {} : { back: options.back }),
            }),
          assigned: () => Effect.succeed(options.own === true),
          ready: () => Effect.sync(() => state.ready),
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
              metadata: {
                ...(sessionID === ses("maintenance") ? { [MemoryNotes.MAINTENANCE_KEY]: true } : {}),
                note: "kept",
                ...(state.relief ? { [SessionAccount.RELIEF_KEY]: state.relief } : {}),
                [SessionAccount.METADATA_KEY]: { deepseek: "deepseek_key" },
              },
            } as never),
        }),
        Layer.mock(Bus.Service, {
          publish: ((definition: { type: string }, data: Record<string, unknown>) =>
            Effect.sync(() => void state.published.push({ type: definition.type, data }))) as never,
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
        SessionAccountSwitch.PAUSE,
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

  it.effect("pauses until an account is back, for the Session and its subagents alike", () => {
    const back = 3 * 60 * 60 * 1000
    const test = setup(true, { back })
    return Effect.gen(function* () {
      test.state.answer = SessionAccountSwitch.PAUSE
      const together = yield* Effect.all(
        [ses("child_a"), ses("child_b")].map((child) => Effect.forkChild(test.refuse(child))),
      )
      const answers = yield* Effect.forEach(together, (fiber) => Fiber.join(fiber))
      expect(test.state.asked).toHaveLength(1)
      const pauses = answers.flatMap((answer) => (typeof answer === "object" ? [answer] : []))
      expect(pauses.map((pause) => pause.delay)).toEqual([back, back])
      const pause = pauses[0]!
      expect(yield* pause.ready).toBe(false)
      test.state.ready = true
      expect(yield* pause.ready).toBe(true)
      // Paused again after a restart, which knows the pause from the Session alone: nothing is asked twice.
      test.state.relief = { sessionID: ses("restarted"), until: back }
      yield* TestClock.adjust(Duration.hours(1))
      expect(yield* test.refuse(ses("restarted"))).toMatchObject({ delay: back - 60 * 60 * 1000 })
      expect(test.state.asked).toHaveLength(1)
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("lets a scheduled run fail rather than wait for an answer nobody gives", () => {
    const test = setup(true, { back: 1000 })
    return Effect.gen(function* () {
      expect(yield* test.refuse(SessionSchema.ID.make("ses_aut_nightly_1"))).toBeUndefined()
      expect(test.state.asked).toEqual([])
    }).pipe(Effect.provide(test.layer))
  })

  it.effect("writes the question in French and English", () =>
    Effect.sync(() => {
      const choices = { from: "Claude 1", accounts: [{ ...free[1]!, blind: true }] }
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
        { ...choices, back },
        { until: back, scope: { agent: "Créatifs" } },
        true,
      )
      expect(own.fields[0]?.description).toBe(
        "Tous les comptes attribués à Créatifs ont atteint leur limite. Continuer avec un autre compte jusqu'au 28 décembre à 14:05 ?",
      )
      expect(JSON.stringify(own)).toContain("Reprise automatique le 28 décembre à 14:05")
      expect(text(false)).toContain("Claude 1 reached its limit. Go on with another account?")
    }),
  )
})
