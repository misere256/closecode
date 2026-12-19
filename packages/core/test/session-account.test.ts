import { describe, expect, test } from "bun:test"
import { SessionAccount } from "../src/session/account.js"

describe("SessionAccount.pinned", () => {
  test("reads the pinned credential per integration", () => {
    expect(
      SessionAccount.pinned({
        other: "kept out",
        [SessionAccount.METADATA_KEY]: { openai: "cred_work", anthropic: "cred_personal" },
      }),
    ).toEqual({ openai: "cred_work", anthropic: "cred_personal" })
  })

  test("ignores missing or malformed entries", () => {
    expect(SessionAccount.pinned(undefined)).toEqual({})
    expect(SessionAccount.pinned({ [SessionAccount.METADATA_KEY]: "cred_work" })).toEqual({})
    expect(SessionAccount.pinned({ [SessionAccount.METADATA_KEY]: { openai: 3, anthropic: "", xai: "cred_x" } })).toEqual({
      xai: "cred_x",
    })
  })
})
