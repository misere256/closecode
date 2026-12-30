import { describe, expect, test } from "bun:test"
import { Credential } from "@opencode/core/credential"
import { OpenAIAccount } from "@opencode/core/openai-account"
import { Integration } from "@opencode/core/integration"

const codex = Credential.OAuth.make({
  type: "oauth",
  methodID: Integration.MethodID.make("chatgpt-browser"),
  access: "codex-token",
  refresh: "r",
  expires: 0,
  metadata: { accountID: "acct_codex" },
})
const sharing = Credential.OAuth.make({
  type: "oauth",
  methodID: Integration.MethodID.make("chatgpt-token-sharing"),
  access: "sharing-token",
  refresh: "r",
  expires: 0,
})
const key = Credential.Key.make({ type: "key", key: "sk-test" })

describe("OpenAIAccount.profile", () => {
  test("sends a Codex sign-in to the Codex endpoint with its own headers", () => {
    const result = OpenAIAccount.profile({
      kind: "codex",
      credential: codex,
      settings: { transport: "websocket" },
      headers: { originator: "opencode", "chatgpt-account-id": "acct_default", "x-extra": "kept" },
      configured: {},
    })
    expect(result.settings).toMatchObject({
      baseURL: "https://chatgpt.com/backend-api/codex",
      transport: "websocket",
      encoding: "zstd",
    })
    expect(result.headers).toEqual({
      "x-extra": "kept",
      originator: "opencode",
      "x-codex-beta-features": "remote_compaction_v2",
      "chatgpt-account-id": "acct_codex",
    })
  })

  test("sends a key to the API over WebSocket without the subscription's headers or compression", () => {
    const result = OpenAIAccount.profile({
      kind: "key",
      credential: key,
      settings: { baseURL: "https://api.openai.com/v1", transport: "http", encoding: "zstd", compaction: { type: "summary" } },
      headers: { "chatgpt-account-id": "acct_default", originator: "opencode", "x-extra": "kept" },
      configured: {},
    })
    expect(result.settings).toEqual({
      baseURL: "https://api.openai.com/v1",
      transport: "websocket",
      compaction: { type: "summary" },
    })
    expect(result.headers).toEqual({ "x-extra": "kept" })
  })

  test("sends a Sign in with ChatGPT account over HTTP with summary compaction and the sharing headers", () => {
    const result = OpenAIAccount.profile({
      kind: "sharing",
      credential: sharing,
      settings: { baseURL: "https://chatgpt.com/backend-api/codex", transport: "websocket", encoding: "zstd" },
      headers: { originator: "opencode", "x-codex-beta-features": "remote_compaction_v2", "chatgpt-account-id": "acct_default" },
      configured: {},
    })
    expect(result.settings).toEqual({
      baseURL: "https://api.openai.com/v1",
      transport: "http",
      encoding: "zstd",
      compaction: { type: "summary" },
    })
    expect(result.headers).toBeUndefined()
  })

  test("keeps the user's own base URL, encoding, transport and headers for every kind", () => {
    const result = OpenAIAccount.profile({
      kind: "codex",
      credential: codex,
      settings: { transport: "websocket" },
      headers: { originator: "opencode" },
      configured: {
        settings: { baseURL: "https://proxy.example/v1", transport: "http", encoding: "gzip" },
        headers: { originator: "custom", "x-proxy": "yes" },
      },
    })
    expect(result.settings).toEqual({
      baseURL: "https://proxy.example/v1",
      transport: "http",
      encoding: "gzip",
    })
    expect(result.headers).toMatchObject({
      originator: "custom",
      "x-proxy": "yes",
      "chatgpt-account-id": "acct_codex",
    })
  })
})
