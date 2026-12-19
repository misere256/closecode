import { describe, expect, test } from "bun:test"
import { refusalReason } from "../src/plugin/provider/chatgpt"
import { OauthCallbackPage } from "../src/oauth/page"

describe("ChatGPT sign-in refusal", () => {
  test("reads OpenAI's nested error", () => {
    expect(refusalReason(JSON.stringify({ error: { code: "invalid_request", message: "Unsupported plan" } }))).toBe(
      "invalid_request: Unsupported plan",
    )
  })

  test("reads the OAuth error shape", () => {
    expect(refusalReason(JSON.stringify({ error: "invalid_grant", error_description: "Code expired" }))).toBe(
      "invalid_grant: Code expired",
    )
  })

  test("gives nothing for a page that is not JSON, and cuts long reasons", () => {
    expect(refusalReason("<html>Bad Request</html>")).toBeUndefined()
    expect(refusalReason(JSON.stringify({ error: "x".repeat(1000) }))?.length).toBe(300)
  })

  test("the failure page names CloseCode and shows the reason", () => {
    const html = OauthCallbackPage.error("Request failed: 400 (invalid_request: Unsupported plan)", { provider: "ChatGPT" })
    expect(html).toContain("CloseCode couldn't finish connecting to ChatGPT.")
    expect(html).toContain("Unsupported plan")
    expect(html).not.toContain("OpenCode")
  })
})
