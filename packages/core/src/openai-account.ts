// Fork (see FORK.md): an OpenAI account's kind decides how its requests are sent. A key bills the OpenAI API, a
// Codex sign-in uses the Codex endpoint over WebSocket, and a Sign in with ChatGPT account uses token sharing over
// HTTP. The catalog is built for the default account, so a step served by another account of the integration applies
// the overlays of its own kind here.

export * as OpenAIAccount from "./openai-account.js"

import type { Entry } from "@opencode/schema/config"
import type { Credential } from "./credential.js"
import { Provider } from "./provider.js"

export const API_BASE_URL = "https://api.openai.com/v1"
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex"
export const SHARING_BASE_URL = "https://api.openai.com/v1"

export type Kind = "key" | "codex" | "sharing"

export const kindOf = (credential: Credential.Value | undefined): Kind | undefined => {
  if (!credential) return undefined
  if (credential.type === "key") return "key"
  if (credential.type !== "oauth") return undefined
  if (credential.methodID === "chatgpt-token-sharing") return "sharing"
  if (credential.methodID === "chatgpt-browser" || credential.methodID === "chatgpt-headless") return "codex"
  return undefined
}

/** The OpenAI settings and headers the user configured, apart from what the plugins apply for the default account. */
export function configured(entries: readonly Entry[]) {
  return entries
    .filter((entry) => entry.type === "document")
    .reduce<{ settings?: Provider.Settings; headers?: Readonly<Record<string, string>> }>(
      (result, entry) => {
        const item = entry.info.providers?.[Provider.ID.openai]
        if (!item) return result
        return {
          settings: Provider.mergeOverlay(result.settings, item.settings),
          headers: Provider.mergeHeaders(result.headers, item.headers),
        }
      },
      {},
    )
}

// Headers the plugins add for the default account's kind; they are rebuilt for the kind that serves the call.
const kindHeaders = new Set(
  ["originator", "x-codex-beta-features", "chatgpt-account-id", "session-id", "thread-id", "x-client-request-id"],
)

export function profile(input: {
  readonly kind: Kind
  readonly credential: Credential.Value | undefined
  readonly settings: Readonly<Record<string, unknown>> | undefined
  readonly headers: Readonly<Record<string, string>> | undefined
  readonly configured: { readonly settings?: Provider.Settings; readonly headers?: Readonly<Record<string, string>> }
}) {
  const user = input.configured.settings ?? {}
  const userBaseURL = typeof user.baseURL === "string" ? user.baseURL : undefined
  const userTransport =
    user.transport === "http" || user.transport === "websocket" ? user.transport : undefined
  const userEncoding =
    user.encoding === "zstd" || user.encoding === "gzip" || user.encoding === "none" ? user.encoding : undefined
  const settings: Record<string, unknown> = { ...input.settings }
  delete settings.baseURL
  delete settings.transport
  delete settings.encoding
  if (input.kind === "key") {
    settings.baseURL = userBaseURL ?? API_BASE_URL
    settings.transport = userTransport ?? "websocket"
    if (userEncoding !== undefined) settings.encoding = userEncoding
  } else {
    settings.baseURL = userBaseURL ?? (input.kind === "codex" ? CODEX_BASE_URL : SHARING_BASE_URL)
    settings.transport = userTransport ?? (input.kind === "codex" ? "websocket" : "http")
    if (userEncoding !== undefined) settings.encoding = userEncoding
    else if (userBaseURL === undefined) settings.encoding = "zstd"
    if (input.kind === "sharing" && settings.compaction === undefined) settings.compaction = { type: "summary" }
  }

  const stripped = Object.fromEntries(
    Object.entries(input.headers ?? {}).filter(([name]) => !kindHeaders.has(name.toLowerCase())),
  )
  let headers: Record<string, string> | undefined =
    Object.keys(stripped).length === 0 ? undefined : stripped
  if (input.kind === "codex") {
    headers = Provider.mergeHeaders(headers, { originator: "opencode", "x-codex-beta-features": "remote_compaction_v2" })
    const account =
      input.credential?.type === "oauth" && typeof input.credential.metadata?.accountID === "string"
        ? input.credential.metadata.accountID
        : undefined
    if (account) headers = Provider.mergeHeaders(headers, { "chatgpt-account-id": account })
  }
  if (input.configured.headers) headers = Provider.mergeHeaders(headers, input.configured.headers)
  return { settings, headers }
}
