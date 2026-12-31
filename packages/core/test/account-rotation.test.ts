import { describe, expect } from "bun:test"
import { AIError } from "@opencode/ai/effect"
import { AccountLimits } from "@opencode/core/account-limits"
import { AccountRotation } from "@opencode/core/account-rotation"
import { AccountUsage } from "@opencode/core/account-usage"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

// Fork (see FORK.md): which account takes over a Session whose account reached a limit, across providers.
const unused = () => Effect.die("unused")
const id = (value: string) => Credential.ID.make(value)
const model = (providerID: string, modelID: string, more: Partial<Model.Info> = {}) =>
  ({
    id: Model.ID.make(modelID),
    providerID: Provider.ID.make(providerID),
    name: `${providerID} ${modelID}`,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: ["low", "high"].map((level) => ({ id: Model.VariantID.make(level) })),
    status: "active",
    ...more,
  }) as unknown as Model.Info
const catalog = [
  model("anthropic", "opus"),
  model("anthropic", "sonnet"),
  model("openai", "gpt"),
  model("deepseek", "chat"),
]
const integration = (
  name: string,
  connections: ReadonlyArray<readonly [string, "key" | "oauth" | "external", boolean?]>,
) => ({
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

const rotationLayer = (
  limits: AccountLimits.Interface,
  stored = integrations,
  available = catalog,
  used: Record<string, number> = {},
  resetsAt?: number,
  signIns: Record<string, Credential.Value> = {},
  windowMinutes?: number,
) => {
  const credentials = stored.flatMap((item) =>
    item.connections.map((connection) =>
      Credential.Info.make({
        id: connection.id,
        integrationID: item.id,
        label: connection.label,
        value: signIns[connection.id] ?? Credential.Key.make({ type: "key", key: "k" }),
      }),
    ),
  )
  return AccountRotation.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AccountLimits.Service, AccountLimits.Service.of(limits)),
        Layer.mock(Credential.Service, {
          all: () => Effect.succeed(credentials),
          list: (integrationID) => Effect.succeed(credentials.filter((item) => item.integrationID === integrationID)),
        }),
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
        Layer.mock(AccountUsage.Service, {
          list: () =>
            Effect.succeed(
              Object.entries(used).map(([value, usedPercent]) => ({
                credentialID: id(value),
                integrationID: "anthropic",
                source: "subscription" as const,
                windows: [
                  {
                    kind: "primary",
                    usedPercent,
                    ...(resetsAt === undefined ? {} : { resetsAt }),
                    ...(windowMinutes === undefined ? {} : { windowMinutes }),
                  },
                ],
                updatedAt: 0,
              })),
            ),
        }),
        Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("/shop") }))),
        Layer.mock(Provider.Service, {
          get: () => Effect.succeed(undefined),
          all: () => Effect.succeed([Provider.Info.empty(Provider.ID.make("claude-agent"))]),
        }),
        Layer.mock(Model.Service, { available: () => Effect.succeed(available) }),
      ),
    ),
  )
}
const limit = new AIError.RateLimit({ message: "Too many requests", retryAfterMs: 5 * 60 * 1000 })
const claude = { integrationID: Integration.ID.make("anthropic"), model: catalog[0]! }

/** What serves the next step of a conversation whose own account is `from`. */
const takeOver = (
  rotation: AccountRotation.Interface,
  from: Credential.ID,
  current: { readonly integrationID: Integration.ID; readonly model: Model.Info },
  step: Partial<AccountRotation.Step> = {},
) => rotation.route({ sessionID: "ses_1", child: false, pinned: false, credentialID: from, ...current, ...step })

describe("AccountRotation", () => {
  it.effect("hands a Session down a hundred Claude subscriptions, one after another", () => {
    const limits = AccountLimits.make()
    const names = Array.from({ length: 100 }, (_, index) => `claude_${index + 1}`)
    const stored = [
      integration(
        "anthropic",
        names.map((name) => [name, "oauth"] as const),
      ),
    ]
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      yield* rotation.update({
        enabled: true,
        entries: names.map((name) => ({ credentialID: id(name), enabled: true })),
      })
      for (const [index, name] of names.entries()) {
        const last = index === names.length - 1
        expect(yield* rotation.rotate(id(name), limit)).toBe(!last)
        const next = yield* takeOver(rotation, id(name), claude)
        expect(next?.credentialID).toBe(last ? undefined : id(names[index + 1]!))
      }
    }).pipe(Effect.provide(rotationLayer(limits, stored)))
  })

  it.effect("offers to wait for the limited subscriptions, never for a key", () => {
    const limits = AccountLimits.make()
    const day = 24 * 60 * 60 * 1000
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      yield* Effect.forEach(["claude_1", "claude_2", "openai_key"], (account) => rotation.rotate(id(account), limit))
      const resumes = (yield* rotation.choices(id("claude_1"))).resumes
      // The week of claude_2 is used up as well: its provider says so, the refusal did not.
      expect(resumes.map((choice) => [choice.credentialID, choice.at])).toEqual([
        [id("claude_1"), 5 * 60 * 1000],
        [id("claude_2"), day],
      ])
      // A subscription that is free is not waited for.
      yield* rotation.rotate(id("chatgpt_1"), limit)
      expect((yield* rotation.choices(id("claude_1"))).resumes[1]).toMatchObject({
        credentialID: "chatgpt_1",
        model: { id: "gpt" },
      })
    }).pipe(Effect.provide(rotationLayer(limits, integrations, catalog, { claude_2: 100, chatgpt_1: 40 }, day)))
  })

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
        expect(yield* takeOver(rotation, id("claude_1"), claude)).toEqual({
          credentialID: id("claude_2"),
          integrationID: Integration.ID.make("anthropic"),
          model: catalog[0],
        })

        // Both Claude accounts limited: ChatGPT takes over with its provider's first model.
        expect(yield* rotation.rotate(id("claude_2"), limit)).toBe(true)
        const chatgpt = yield* takeOver(rotation, id("claude_1"), claude)
        expect(chatgpt?.credentialID).toBe(id("chatgpt_1"))
        expect(chatgpt?.model.id).toBe(Model.ID.make("gpt"))

        // The limit lifts: the first account of the order takes over again.
        yield* TestClock.adjust(Duration.minutes(6))
        yield* limits.mark(id("claude_2"), limit)
        expect((yield* takeOver(rotation, id("claude_2"), claude))?.credentialID).toBe(id("claude_1"))
      }).pipe(Effect.provide(rotationLayer(limits)))
    },
  )

  it.effect("shows an account whose provider lists no model yet, without ever handing it a Session", () => {
    const waiting = [
      integration("anthropic", [["claude_1", "oauth"]]),
      integration("claude-agent", [["claude_code", "external", true]]),
    ]
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      const info = yield* rotation.info()
      expect(info.entries.map((entry) => [entry.credentialID, entry.needsAuth])).toEqual([
        [id("claude_1"), undefined],
        [id("claude_code"), true],
      ])
      expect(yield* rotation.rotate(id("claude_1"), limit)).toBe(false)
      expect((yield* rotation.choices(id("claude_1"))).accounts).toEqual([])
    }).pipe(Effect.provide(rotationLayer(AccountLimits.make(), waiting)))
  })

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
      const next = yield* takeOver(rotation, id("chatgpt_1"), gpt)
      expect(next?.credentialID).toBe(id("claude_2"))
      expect(next?.model.id).toBe(Model.ID.make("sonnet"))

      // Rotation switched off: no account takes over.
      yield* rotation.update({
        enabled: false,
        entries: info.entries.map((entry) => ({ credentialID: entry.credentialID, enabled: entry.enabled })),
      })
      expect(yield* takeOver(rotation, id("chatgpt_1"), gpt)).toBeUndefined()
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
      const next = yield* takeOver(rotation, id("claude"), claude, { images: true })
      expect([next?.credentialID, next?.model.id]).toEqual([id("chatgpt"), Model.ID.make("gpt")])
      expect((yield* takeOver(rotation, id("claude"), claude))?.credentialID).toBe(id("deepseek"))
      // With only a blind account left, nothing takes over, and nothing is retried in a loop.
      expect(yield* rotation.rotate(id("chatgpt"), limit, { images: true })).toBe(false)
      expect(yield* takeOver(rotation, id("claude"), claude, { images: true })).toBeUndefined()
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

describe("AccountRotation between OpenAI sign-ins", () => {
  const oauth = (methodID: string) =>
    Credential.OAuth.make({
      type: "oauth",
      methodID: Integration.MethodID.make(methodID),
      access: "a",
      refresh: "r",
      expires: 0,
    })
  const gpt = { integrationID: Integration.ID.make("openai"), model: catalog[2]! }
  // The last one is the default account.
  const layer = (limits: AccountLimits.Interface, signIns: Record<string, Credential.Value>) =>
    rotationLayer(
      limits,
      [
        integration(
          "openai",
          Object.keys(signIns).map((name) => [name, "oauth"] as const),
        ),
      ],
      catalog,
      {},
      undefined,
      signIns,
    )

  it.effect("hands a Session from one Sign in with ChatGPT account to the next of its kind", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      yield* rotation.update({
        enabled: true,
        entries: ["chatgpt_1", "chatgpt_2", "chatgpt_3"].map((name) => ({ credentialID: id(name), enabled: true })),
      })
      expect((yield* rotation.info()).entries.map((entry) => [entry.credentialID, entry.needsDefault])).toEqual([
        [id("chatgpt_1"), undefined],
        [id("chatgpt_2"), undefined],
        [id("chatgpt_3"), undefined],
      ])
      expect(yield* rotation.rotate(id("chatgpt_1"), limit)).toBe(true)
      expect((yield* takeOver(rotation, id("chatgpt_1"), gpt))?.credentialID).toBe(id("chatgpt_2"))
      expect(yield* rotation.rotate(id("chatgpt_2"), limit)).toBe(true)
      expect((yield* takeOver(rotation, id("chatgpt_2"), gpt))?.credentialID).toBe(id("chatgpt_3"))
      expect(yield* rotation.rotate(id("chatgpt_3"), limit)).toBe(false)
    }).pipe(
      Effect.provide(
        layer(limits, {
          chatgpt_1: oauth("chatgpt-token-sharing"),
          chatgpt_2: oauth("chatgpt-token-sharing"),
          chatgpt_3: oauth("chatgpt-token-sharing"),
        }),
      ),
    )
  })

  it.effect("follows the order across a key, Sign in with ChatGPT and Codex accounts", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      expect((yield* rotation.info()).entries.map((entry) => [entry.credentialID, entry.needsDefault])).toEqual([
        [id("key"), undefined],
        [id("sharing"), undefined],
        [id("headless"), undefined],
        [id("browser"), undefined],
      ])
      // The saved order decides, whichever kind of OpenAI account comes next.
      yield* rotation.update({
        enabled: true,
        entries: ["browser", "sharing", "key", "headless"].map((name) => ({ credentialID: id(name), enabled: true })),
      })
      expect(yield* rotation.rotate(id("browser"), limit)).toBe(true)
      expect((yield* takeOver(rotation, id("browser"), gpt))?.credentialID).toBe(id("sharing"))
      expect(yield* rotation.rotate(id("sharing"), limit)).toBe(true)
      expect((yield* takeOver(rotation, id("sharing"), gpt))?.credentialID).toBe(id("key"))
      expect(yield* rotation.rotate(id("key"), limit)).toBe(true)
      expect((yield* takeOver(rotation, id("key"), gpt))?.credentialID).toBe(id("headless"))
      expect(yield* rotation.rotate(id("headless"), limit)).toBe(false)
    }).pipe(
      Effect.provide(
        layer(limits, {
          key: Credential.Key.make({ type: "key", key: "sk" }),
          sharing: oauth("chatgpt-token-sharing"),
          headless: oauth("chatgpt-headless"),
          browser: oauth("chatgpt-browser"),
        }),
      ),
    )
  })
})

describe("AccountRotation.update", () => {
  const list = [
    integration("anthropic", [
      ["claude_1", "oauth"],
      ["claude_2", "oauth"],
    ]),
  ]
  const choice = {
    credentialID: id("claude_2"),
    model: Model.Ref.make({ providerID: Provider.ID.make("anthropic"), id: Model.ID.make("sonnet") }),
  }

  it.effect("changes only what is given, and forgets no account the caller did not know of", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      yield* limits.save({
        enabled: false,
        entries: [
          { credentialID: id("gone"), enabled: true },
          { credentialID: id("claude_2"), enabled: false },
        ],
        spread: false,
      })
      yield* rotation.update({ agents: { creatifs: [choice] } })
      yield* rotation.update({ entries: [{ credentialID: id("claude_1"), enabled: true }] })
      yield* rotation.update({ agents: { build: [choice] } })
      expect(yield* limits.settings()).toEqual({
        enabled: false,
        spread: false,
        entries: [
          { credentialID: id("claude_1"), enabled: true },
          { credentialID: id("claude_2"), enabled: false },
        ],
        agents: { creatifs: [choice], build: [choice] },
      })
      expect(Object.keys((yield* rotation.update({ agents: { build: null } })).agents)).toEqual(["creatifs"])
    }).pipe(Effect.provide(rotationLayer(limits, list)))
  })

  it.effect("lets a project's agent follow the general order in spite of the user's agent of its name", () =>
    Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      const project = (yield* rotation.info()).project
      yield* rotation.update({ agents: { creatifs: [choice] } })
      expect(yield* rotation.assigned("creatifs")).toBe(true)
      yield* rotation.update({ agents: { [`${project}#creatifs`]: [] } })
      expect(yield* rotation.assigned("creatifs")).toBe(false)
    }).pipe(Effect.provide(rotationLayer(AccountLimits.make(), list))),
  )

  it.effect("serves with a model the user hid only when it was chosen for the account", () => {
    const limits = AccountLimits.make()
    const opus = Model.Ref.make({ providerID: Provider.ID.make("anthropic"), id: Model.ID.make("opus") })
    const gpt = { integrationID: Integration.ID.make("openai"), model: catalog[2]! }
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      yield* limits.mark(id("chatgpt"), limit)
      const serves = takeOver(rotation, id("chatgpt"), gpt).pipe(Effect.map((next) => next?.model.id as string))
      expect(yield* serves).toBe("opus")
      yield* rotation.update({ hidden: [opus] })
      expect(yield* serves).toBe("sonnet")
      yield* rotation.update({ entries: [{ credentialID: id("claude_1"), enabled: true, model: opus }] })
      expect(yield* serves).toBe("opus")
      yield* rotation.update({
        hidden: [opus, choice.model],
        entries: [{ credentialID: id("claude_1"), enabled: true }],
      })
      expect(yield* serves).toBe("opus")
    }).pipe(Effect.provide(rotationLayer(limits, [...list, integration("openai", [["chatgpt", "oauth"]])])))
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

  const assign = (...choices: ReadonlyArray<readonly [string, string, string]>) => ({
    creatifs: choices.map(([account, providerID, modelID]) => ({
      credentialID: id(account),
      model: Model.Ref.make({ providerID: Provider.ID.make(providerID), id: Model.ID.make(modelID) }),
    })),
  })
  const served = (route: AccountRotation.TakeOver | undefined) => route && `${route.credentialID} ${route.model.id}`

  it.effect("keeps an agent to its own accounts and models, in their order, even with the rotation off", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      yield* rotation.update({
        enabled: false,
        entries: [],
        agents: assign(["claude_2", "anthropic", "sonnet"], ["chatgpt_1", "openai", "gpt"], ["gone", "openai", "gpt"]),
      })
      const works = (step: Partial<AccountRotation.Step> = {}) =>
        takeOver(rotation, id("claude_1"), claude, { child: true, agent: "creatifs", ...step }).pipe(Effect.map(served))
      expect(yield* rotation.assigned("creatifs")).toBe(true)
      expect(yield* rotation.assigned("build")).toBe(false)
      expect(yield* works()).toBe("claude_2 sonnet")
      expect(yield* rotation.rotate(id("claude_2"), limit, { agent: "creatifs" })).toBe(true)
      expect(yield* works()).toBe("chatgpt_1 gpt")

      // All used up: nothing outside the list serves it, though an account is free. The user decides.
      expect(yield* rotation.rotate(id("chatgpt_1"), limit, { agent: "creatifs" })).toBe(false)
      expect(yield* works()).toBe("claude_2 sonnet")
      const choices = yield* rotation.choices(id("chatgpt_1"), { agent: "creatifs" })
      expect(choices.accounts.map((account) => account.credentialID)).toEqual(["claude_1", "openai_key"].map(id))
      expect(choices.back).toBe(5 * 60 * 1000)
      const relief = {
        credentialID: id("openai_key"),
        model: Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt") }),
      }
      expect(yield* works({ relief })).toBe("openai_key gpt")

      // One of its own is back: the agent returns to it.
      yield* TestClock.adjust(Duration.minutes(6))
      expect(yield* works({ relief })).toBe("claude_2 sonnet")
    }).pipe(Effect.provide(rotationLayer(limits)))
  })

  it.effect("lets the user's own pick win in their conversation until it is used up", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      yield* rotation.update({
        enabled: true,
        entries: [],
        agents: assign(["claude_2", "anthropic", "sonnet"], ["claude_2", "anthropic", "opus"]),
      })
      const talk = (step: Partial<AccountRotation.Step> = {}) =>
        takeOver(rotation, id("claude_1"), claude, { agent: "creatifs", ...step }).pipe(Effect.map(served))
      // The conversation's model is one of the agent's: its account serves it, on that model.
      expect(yield* talk()).toBe("claude_2 opus")
      // An account pinned in the composer, or a model of another provider, is the user's choice.
      expect(yield* talk({ pinned: true })).toBeUndefined()
      const gpt = { integrationID: Integration.ID.make("openai"), model: catalog[2]!, credentialID: id("chatgpt_1") }
      expect(yield* talk(gpt)).toBeUndefined()
      yield* limits.mark(id("chatgpt_1"), limit)
      expect(yield* talk(gpt)).toBe("claude_2 sonnet")
      // Its title is written on the agent's account of that provider, not on one it was not given.
      expect(yield* talk({ aside: true })).toBe("claude_2 opus")
      // The open project's agent of the same name has accounts of its own.
      const project = (yield* rotation.info()).project
      yield* rotation.update({
        enabled: true,
        entries: [],
        agents: {
          ...(yield* rotation.info()).agents,
          [`${project}#creatifs`]: assign(["claude_2", "anthropic", "opus"]).creatifs,
          "/other#creatifs": assign(["openai_key", "openai", "gpt"]).creatifs,
        },
      })
      expect(yield* talk(gpt)).toBe("claude_2 opus")
      // An agent forgotten by a page that knows nothing of agents stays as it was.
      expect((yield* rotation.update({ enabled: true, entries: [] })).agents.creatifs).toHaveLength(2)
      expect((yield* rotation.update({ agents: { creatifs: null, [`${project}#creatifs`]: null } })).agents).toEqual({
        "/other#creatifs": assign(["openai_key", "openai", "gpt"]).creatifs,
      })
    }).pipe(Effect.provide(rotationLayer(limits)))
  })

  it.effect("serves an agent with the reasoning level saved for its model, unless the user picked another", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      const high = Model.VariantID.make("high")
      const save = (variant: string) =>
        rotation.update({
          enabled: true,
          entries: [],
          agents: {
            creatifs: [
              {
                credentialID: id("claude_2"),
                model: Model.Ref.make({
                  ...assign(["claude_2", "anthropic", "opus"]).creatifs[0]!.model,
                  variant: Model.VariantID.make(variant),
                }),
              },
            ],
          },
        })
      const level = (step: Partial<AccountRotation.Step>) =>
        takeOver(rotation, id("claude_1"), claude, { agent: "creatifs", ...step }).pipe(
          Effect.map((next) => next?.variant),
        )
      yield* save("high")
      expect(yield* level({ child: true })).toBe(high)
      expect(yield* level({ child: true, variant: Model.VariantID.make("low") })).toBe(high)
      expect(yield* level({})).toBe(high)
      expect(yield* level({ variant: Model.VariantID.make("low") })).toBe(Model.VariantID.make("low"))
      // A level the model has lost since would fail the step.
      yield* save("gone")
      expect(yield* level({ child: true })).toBeUndefined()
    }).pipe(Effect.provide(rotationLayer(limits)))
  })

  it.effect("offers each model with its reasoning levels, and none its provider has retired", () => {
    const retired = model("anthropic", "retired", { status: "deprecated" })
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      expect((yield* rotation.info()).models.anthropic).toMatchObject([
        { ref: { id: "opus" }, variants: ["low", "high"] },
        { ref: { id: "sonnet" }, variants: ["low", "high"] },
      ])
    }).pipe(Effect.provide(rotationLayer(AccountLimits.make(), integrations, [retired, ...catalog])))
  })

  it.effect("stays on the account that took over while the conversation is cached there", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      const next = takeOver(rotation, id("claude_1"), claude).pipe(Effect.map(served))
      yield* limits.mark(id("claude_1"), new AIError.RateLimit({ message: "slow down", retryAfterMs: 1 }))
      expect(yield* next).toBe("claude_2 opus")
      // A request on a model of its own meanwhile leaves the conversation where it is.
      yield* takeOver(rotation, id("claude_1"), { ...claude, model: catalog[1]! }, { aside: true })
      expect(limits.served.get("ses_1")).toMatchObject({ credentialID: "claude_2", own: "claude_1" })
      // The minute is over, the account is back, and the history is cached on the other one.
      yield* TestClock.adjust(Duration.minutes(2))
      expect(yield* next).toBe("claude_2 opus")
      // Another model picked since starts from the Session's own account.
      expect(yield* takeOver(rotation, id("claude_1"), { ...claude, model: catalog[1]! })).toBeUndefined()
      expect(yield* next).toBeUndefined()
      yield* limits.mark(id("claude_1"), new AIError.RateLimit({ message: "slow down", retryAfterMs: 1 }))
      expect(yield* next).toBe("claude_2 opus")
      yield* TestClock.adjust(Duration.minutes(6))
      expect(yield* next).toBeUndefined()
    }).pipe(Effect.provide(rotationLayer(limits)))
  })

  it.effect("stays an hour at most where the provider keeps the conversation cached that long", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      const next = takeOver(rotation, id("claude_1"), claude).pipe(Effect.map(served))
      yield* limits.mark(id("claude_1"), new AIError.RateLimit({ message: "slow down", retryAfterMs: 1 }))
      expect(yield* next).toBe("claude_2 opus")
      limits.served.set("ses_1", { ...limits.served.get("ses_1")!, ttl: 60 * 60 * 1000 })
      yield* TestClock.adjust(Duration.minutes(40))
      expect(yield* next).toBe("claude_2 opus")
      // What the provider said holds for the next steps too.
      yield* TestClock.adjust(Duration.minutes(50))
      expect(yield* next).toBe("claude_2 opus")
      limits.served.set("ses_1", { ...limits.served.get("ses_1")!, ttl: 12 * 60 * 60 * 1000 })
      yield* TestClock.adjust(Duration.minutes(61))
      expect(yield* next).toBeUndefined()
    }).pipe(Effect.provide(rotationLayer(limits)))
  })

  it.effect("tells an account is about to reach a limit only when switched on and another can take over", () => {
    const limits = AccountLimits.make()
    const check = (used: Record<string, number>, minutes?: number) =>
      AccountRotation.Service.use((rotation) => rotation.nearing(id("claude_1"))).pipe(
        Effect.provide(rotationLayer(limits, integrations, catalog, used, undefined, {}, minutes)),
      )
    return Effect.gen(function* () {
      expect(yield* check({ claude_1: 95 }, 300)).toBe(false)
      yield* limits.save({ enabled: true, entries: [], handoff: true })
      expect(yield* check({ claude_1: 95 }, 300)).toBe(true)
      expect(yield* check({ claude_1: 80 }, 300)).toBe(false)
      // A per-minute window refills on its own.
      expect(yield* check({ claude_1: 95 }, 1)).toBe(false)
      yield* limits.save({ enabled: false, entries: [], handoff: true })
      expect(yield* check({ claude_1: 95 }, 300)).toBe(false)
    })
  })

  it.effect("lets another provider's account finish the turn, then gives the Session back to its own", () => {
    const limits = AccountLimits.make()
    const stored = [integration("anthropic", [["claude_1", "oauth"]]), integration("openai", [["chatgpt_1", "oauth"]])]
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      const next = takeOver(rotation, id("claude_1"), claude).pipe(Effect.map(served))
      yield* rotation.rotate(id("claude_1"), limit)
      expect(yield* next).toBe("chatgpt_1 gpt")
      yield* TestClock.adjust(Duration.minutes(4))
      expect(yield* next).toBe("chatgpt_1 gpt")
      // The Session's own is free again, in the middle of the turn.
      yield* TestClock.adjust(Duration.minutes(2))
      expect(yield* next).toBe("chatgpt_1 gpt")
      limits.served.set("ses_1", { ...limits.served.get("ses_1")!, done: true })
      expect(yield* next).toBeUndefined()

      // Nor does it stay once nothing is cached there any more.
      yield* rotation.rotate(id("claude_1"), limit)
      expect(yield* next).toBe("chatgpt_1 gpt")
      yield* TestClock.adjust(Duration.minutes(6))
      expect(yield* next).toBeUndefined()

      // The one standing in is refused in turn while the Session's own, switched off here, is free again.
      yield* rotation.update({ entries: [{ credentialID: id("claude_1"), enabled: false }] })
      expect(yield* rotation.rotate(id("chatgpt_1"), limit)).toBe(false)
      expect(yield* rotation.rotate(id("chatgpt_1"), limit, { own: id("claude_1") })).toBe(true)
      yield* limits.mark(id("claude_1"), limit)
      expect(yield* rotation.rotate(id("chatgpt_1"), limit, { own: id("claude_1") })).toBe(false)
    }).pipe(Effect.provide(rotationLayer(limits, stored)))
  })

  it.effect("shares the work out with the rotation off, until the Session's own account is limited", () => {
    const limits = AccountLimits.make()
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      yield* rotation.update({ enabled: false })
      const child = (sessionID: string) =>
        takeOver(rotation, id("claude_1"), claude, { sessionID, child: true }).pipe(Effect.map(served))
      expect(yield* child("a")).toBe("claude_2 opus")
      expect(yield* takeOver(rotation, id("claude_1"), claude)).toBeUndefined()
      yield* limits.mark(id("claude_1"), limit)
      // At work on the other one already, or about to start: the user is asked about the latter.
      expect(yield* child("a")).toBe("claude_2 opus")
      expect(yield* child("b")).toBeUndefined()
    }).pipe(Effect.provide(rotationLayer(limits, integrations, catalog, { claude_1: 60 })))
  })

  it.effect("shares agents working at once out over the free accounts of the same kind", () => {
    const limits = AccountLimits.make()
    const stored = [
      integration("anthropic", [
        ["claude_1", "oauth"],
        ["claude_2", "oauth"],
        ["claude_3", "oauth"],
        ["billed_key", "key"],
      ]),
    ]
    return Effect.gen(function* () {
      const rotation = yield* AccountRotation.Service
      const child = (sessionID: string) =>
        takeOver(rotation, id("claude_1"), claude, { sessionID, child: true }).pipe(
          Effect.map((route) => route?.credentialID ?? id("claude_1")),
        )
      // claude_1 has used the most; the key is never used in a subscription's place.
      expect(yield* child("a")).toBe(id("claude_2"))
      expect(yield* child("b")).toBe(id("claude_3"))
      expect(yield* child("c")).toBe(id("claude_2"))
      // Each stays on its account from one step to the next.
      expect(yield* child("a")).toBe(id("claude_2"))
      expect(yield* child("b")).toBe(id("claude_3"))
      // The user's own conversation is left where it is.
      expect(yield* takeOver(rotation, id("claude_1"), claude)).toBeUndefined()
      yield* rotation.update({ enabled: true, entries: [], spread: false })
      expect(yield* child("d")).toBe(id("claude_1"))
    }).pipe(Effect.provide(rotationLayer(limits, stored, catalog, { claude_1: 60, claude_2: 10, claude_3: 20 })))
  })
})
