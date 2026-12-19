import { describe, expect, test } from "bun:test"
import { Credential } from "@opencode/schema/credential"
import { SessionAccount } from "../src/session/account.js"

describe("SessionAccount.pinned", () => {
  test("reads the pinned credential per integration", () => {
    expect(
      SessionAccount.pinned({
        other: "kept out",
        [SessionAccount.METADATA_KEY]: { openai: "cred_work", anthropic: "cred_personal" },
      }),
    ).toEqual({ openai: Credential.ID.make("cred_work"), anthropic: Credential.ID.make("cred_personal") })
  })

  test("ignores missing or malformed entries", () => {
    expect(SessionAccount.pinned(undefined)).toEqual({})
    expect(SessionAccount.pinned({ [SessionAccount.METADATA_KEY]: "cred_work" })).toEqual({})
    expect(SessionAccount.pinned({ [SessionAccount.METADATA_KEY]: { openai: 3, anthropic: "", xai: "cred_x" } })).toEqual({
      xai: Credential.ID.make("cred_x"),
    })
  })
})
