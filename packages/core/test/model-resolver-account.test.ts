import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Model } from "../src/model.js"
import { ModelResolver } from "../src/model-resolver.js"
import { Provider } from "../src/provider.js"
import { it } from "./lib/effect"

const oauth = (accountID?: string) =>
  ({ type: "oauth", access: "a", refresh: "r", expires: 0, ...(accountID ? { metadata: { accountID } } : {}) }) as never

describe("ModelResolver.accountHeaders", () => {
  test("names the account of the credential that serves the call", () => {
    expect(
      ModelResolver.accountHeaders({ originator: "opencode", "chatgpt-account-id": "active" }, oauth("pinned")),
    ).toEqual({
      originator: "opencode",
      "chatgpt-account-id": "pinned",
    })
  })

  test("leaves headers without an account header, or credentials without an account, as they are", () => {
    const headers = { originator: "opencode" }
    expect(ModelResolver.accountHeaders(headers, oauth("pinned"))).toBe(headers)
    const withAccount = { "chatgpt-account-id": "active" }
    expect(ModelResolver.accountHeaders(withAccount, oauth())).toBe(withAccount)
    expect(ModelResolver.accountHeaders(withAccount, undefined)).toBe(withAccount)
    expect(ModelResolver.accountHeaders(undefined, oauth("pinned"))).toBeUndefined()
  })
})

// Fork (see FORK.md): an agent outlives the accounts it was set up with.
it.effect("an agent works with its own model while an account serves it, else with the session's", () =>
  Effect.gen(function* () {
    const ref = (providerID: string, id: string) =>
      Model.Ref.make({ providerID: Provider.ID.make(providerID), id: Model.ID.make(id) })
    const models = Model.Service.of({
      available: () => Effect.succeed([Model.Info.default(Provider.ID.make("openai"), Model.ID.make("gpt"))]),
    } as never)
    const parent = ref("anthropic", "claude")
    expect(yield* Model.forAgent(models, { model: ref("openai", "gpt") }, parent)).toEqual(ref("openai", "gpt"))
    expect(yield* Model.forAgent(models, { model: ref("openai", "gone") }, parent)).toEqual(parent)
    expect(yield* Model.forAgent(models, {}, parent)).toEqual(parent)
    expect(yield* Model.forAgent(models, { model: ref("openai", "gone") }, undefined)).toEqual(ref("openai", "gone"))
  }),
)
