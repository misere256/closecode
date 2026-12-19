import { describe, expect, test } from "bun:test"
import { ModelResolver } from "../src/model-resolver.js"

const oauth = (accountID?: string) =>
  ({ type: "oauth", access: "a", refresh: "r", expires: 0, ...(accountID ? { metadata: { accountID } } : {}) }) as never

describe("ModelResolver.accountHeaders", () => {
  test("names the account of the credential that serves the call", () => {
    expect(ModelResolver.accountHeaders({ originator: "opencode", "chatgpt-account-id": "active" }, oauth("pinned"))).toEqual({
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
