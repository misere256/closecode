import { describe, expect } from "bun:test"
import { AIError } from "@opencode/ai/effect"
import { AccountLimits } from "@opencode/core/account-limits"
import { AccountRotation } from "@opencode/core/account-rotation"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

// Fork (see FORK.md): which account takes over a Session whose account reached a limit, across providers.
const unused = () => Effect.die("unused")
const id = (value: string) => Credential.ID.make(value)
const model = (providerID: string, modelID: string) =>
  ({
    id: Model.ID.make(modelID),
    providerID: Provider.ID.make(providerID),
    name: `${providerID} ${modelID}`,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
  }) as unknown as Model.Info
const catalog = [
  model("anthropic", "opus"),
  model("anthropic", "sonnet"),
  model("openai", "gpt"),
  model("deepseek", "chat"),
]
const integration = (name: string, connections: ReadonlyArray<readonly [string, "key" | "oauth", boolean?]>) => ({
  id: Integration.ID.make(name),
  name,
  methods: [],
  connections: connections.map(([value, method, needsAuth]) => ({
    type: "credential" as const,
    id: id(value),
    label: value,
    method,
    ...(needsAuth ? { status: { status: "needs_auth" as const, message: "sign in again" } } : {}),
  })),
})
const integrations = [
  integration("anthropic", [
    ["claude_1", "oauth"],
    ["claude_2", "oauth"],
  ]),
  integration("openai", [
    ["chatgpt_1", "oauth"],
    ["openai_key", "key"],
  ]),
  integration("deepseek", [["deepseek_key", "key", true]]),
  // An MCP server's sign-in serves no model, so it never takes part.
  integration("github-mcp", [["mcp_token", "oauth"]]),
]

const rotationLayer = (limits: AccountLimits.Interface, stored = integrations, available = catalog) =>
  AccountRotation.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AccountLimits.Service, AccountLimits.Service.of(limits)),
        Layer.mock(Integration.Service, {
          list: () => Effect.succeed(stored as never),
          revision: () => 0,
          connection: {
            active: unused,
            resolve: unused,
            key: unused,
            external: unused,
            activate: unused,
            remove: unused,
            status: unused,
          },
          oauth: { connect: unused, status: unused, complete: unused, cancel: unused },
          command: { connect: unused, status: unused, cancel: unused },
        }),
        Layer.mock(Provider.Service, { get: () => Effect.succeed(undefined) }),
        Layer.mock(Model.Service, { available: () => Effect.succeed(available) }),
      ),
    ),
  )
const limit = new AIError.RateLimit({ message: "Too many requests", retryAfterMs: 5 * 60 * 1000 })
const claude = { integrationID: Integration.ID.make("anthropic"), model: catalog[0]! }

describe("AccountRotation", () => {
  it.effect(
    "hands a limited account's Session to the next account of the order, on another provider if need be",
    () => {
      const limits = AccountLimits.make()
      return Effect.gen(function* () {
        const rotation = yield* AccountRotation.Service
        // Nothing limited yet: the order follows the providers, the MCP sign-in is left out.
        expect((yield* rotation.info()).entries.map((entry) => entry.credentialID)).toEqual(
          ["claude_1", "claude_2", "chatgpt_1", "openai_key", "deepseek_key"].map(id),
        )
        // Another failure than a limit never rotates.
        expect(
          yield* rotation.rotate(
            id("claude_1"),
            new AIError.Network({ message: "x", transport: "http", operation: "read" }),
          ),
        ).toBe(false)

        expect(yield* rotation.rotate(id("claude_1"), limit)).toBe(true)
        // The same provider's account keeps the Session's model.
        expect(yield* rotation.takeOver(id("claude_1"), claude)).toEqual({
          credentialID: id("claude_2"),
          integrationID: Integration.ID.make("anthropic"),
          model: catalog[0],
        })

        // Both Claude accounts limited: ChatGPT takes over with its provider's first model.
        expect(yield* rotation.rotate(id("claude_2"), limit)).toBe(true)
        const chatgpt = yield* rotation.takeOver(id("claude_1"), claude)
        expect(chatgpt?.credentialID).toBe(id("chatgpt_1"))
        expect(chatgpt?.model.id).toBe(Model.ID.make("gpt"))

        // The limit lifts: the first account of the order takes over again.
        yield* TestClock.adjust(Duration.minutes(6))
        expect((yield* rotation.takeOver(id("claude_2"), claude))?.credentialID).toBe(id("claude_1"))
      }).pipe(Effect.provide(rotationLayer(limits)))
    },
  )

  it.effect("follows the saved order, skips switched-off and signed-out accounts, and serves the chosen model", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      const info = yield* rotation.update({
        enabled: true,
        entries: [
          { credentialID: id("deepseek_key"), enabled: true },
          { credentialID: id("openai_key"), enabled: false },
          {
            credentialID: id("claude_2"),
            enabled: true,
            model: Model.Ref.make({ providerID: Provider.ID.make("anthropic"), id: Model.ID.make("sonnet") }),
          },
          { credentialID: id("removed"), enabled: true },
        ],
      })
      // Placed accounts first, in order; the others after; a removed account's entry is dropped.
      expect(info.entries.map((entry) => [entry.credentialID, entry.enabled])).toEqual([
        [id("deepseek_key"), true],
        [id("openai_key"), false],
        [id("claude_2"), true],
        [id("claude_1"), true],
        [id("chatgpt_1"), true],
      ])
      expect(info.entries[0]?.needsAuth).toBe(true)
      expect(Object.keys(info.models).sort()).toEqual(["anthropic", "deepseek", "openai"])

      yield* rotation.rotate(id("chatgpt_1"), limit)
      // DeepSeek waits for a sign-in and the OpenAI key is switched off, so the second Claude account takes over,
      // keeping the Session's model since it is the same provider.
      const gpt = { integrationID: Integration.ID.make("openai"), model: catalog[2]! }
      const next = yield* rotation.takeOver(id("chatgpt_1"), gpt)
      expect(next?.credentialID).toBe(id("claude_2"))
      expect(next?.model.id).toBe(Model.ID.make("sonnet"))

      // Rotation switched off: no account takes over.
      yield* rotation.update({
        enabled: false,
        entries: info.entries.map((entry) => ({ credentialID: entry.credentialID, enabled: entry.enabled })),
      })
      expect(yield* rotation.takeOver(id("chatgpt_1"), gpt)).toBeUndefined()
      expect(yield* rotation.rotate(id("claude_1"), limit)).toBe(false)
    }).pipe(Effect.provide(rotationLayer(limits)))
  })
})

describe("AccountRotation for a Session using the computer", () => {
  const blind = [model("deepseek", "chat")]
  const seeing = (providerID: string, modelID: string) => {
    const info = model(providerID, modelID)
    return { ...info, capabilities: { ...info.capabilities, input: ["text", "image"] } } as Model.Info
  }
  const sighted = [seeing("anthropic", "opus"), model("openai", "gpt-text"), seeing("openai", "gpt")]
  const accounts = [
    integration("anthropic", [["claude", "oauth"]]),
    integration("deepseek", [["deepseek", "key"]]),
    integration("openai", [["chatgpt", "oauth"]]),
  ]

  it.effect("goes on with an account whose model sees the screen", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      expect(yield* rotation.rotate(id("claude"), limit, { images: true })).toBe(true)
      // DeepSeek is next but blind; ChatGPT's first model is blind too, and gives way to the one that sees.
      const next = yield* rotation.takeOver(id("claude"), claude, { images: true })
      expect([next?.credentialID, next?.model.id]).toEqual([id("chatgpt"), Model.ID.make("gpt")])
      expect((yield* rotation.takeOver(id("claude"), claude))?.credentialID).toBe(id("deepseek"))
      // With only a blind account left, nothing takes over, and nothing is retried in a loop.
      expect(yield* rotation.rotate(id("chatgpt"), limit, { images: true })).toBe(false)
      expect(yield* rotation.takeOver(id("claude"), claude, { images: true })).toBeUndefined()
    }).pipe(Effect.provide(rotationLayer(limits, accounts, [...sighted, ...blind])))
  })

  it.effect("lists every free account for the user, those out of the rotation included", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      yield* rotation.update({ enabled: false, entries: [{ credentialID: id("chatgpt"), enabled: false }] })
      expect(yield* rotation.rotate(id("claude"), limit)).toBe(false)
      const choices = yield* rotation.choices(id("claude"), { images: true })
      expect(choices.from).toBe("claude")
      expect(choices.accounts.map((account) => [account.label, account.model?.name, account.blind])).toEqual([
        ["chatgpt", "openai gpt", false],
        ["deepseek", "deepseek chat", true],
      ])
    }).pipe(Effect.provide(rotationLayer(limits, accounts, [...sighted, ...blind])))
  })
})

describe("AccountRotation.order", () => {
  it.effect("keeps unplaced accounts switched on after the placed ones", () =>
    Effect.sync(() => {
      const accounts = ["a", "b", "c"].map((value) => ({ credentialID: id(value) }))
      expect(
        AccountRotation.order(accounts, { enabled: true, entries: [{ credentialID: id("c"), enabled: false }] }),
      ).toEqual([
        { credentialID: id("c"), enabled: false },
        { credentialID: id("a"), enabled: true },
        { credentialID: id("b"), enabled: true },
      ])
    }),
  )
})
