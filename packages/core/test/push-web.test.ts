import { describe, expect, test } from "bun:test"
import { createECDH } from "node:crypto"
import { PushWeb } from "@opencode/core/push/web"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { testEffect } from "./lib/effect"

const b64 = (value: string) => Buffer.from(value, "base64url")

describe("PushWeb.encrypt", () => {
  // RFC 8291, Appendix A.
  test("matches the RFC 8291 example", () => {
    const body = PushWeb.encrypt(
      {
        endpoint: "https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV",
        keys: {
          p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
          auth: "BTBZMqHH6r4Tts7J_aSIgg",
        },
      },
      "When I grow up, I want to be a watermelon",
      b64("DGv6ra1nlYgDCS1FRnbzlw"),
      b64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
    )
    expect(Buffer.from(body).toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    )
  })
})

describe("PushWeb.keep", () => {
  const sent: string[] = []
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      sent.push(request.url)
      return HttpClientResponse.fromWeb(request, new Response(null, { status: 201 }))
    }),
  )
  const web = testEffect(
    AppNodeBuilder.build(PushWeb.node, [httpClient.replace(Layer.succeed(HttpClient.HttpClient, http))]),
  )

  web.effect("sends nothing more to a browser whose access ended", () =>
    Effect.gen(function* () {
      const push = yield* PushWeb.Service
      const browser = createECDH("prime256v1")
      const keys = { p256dh: browser.generateKeys("base64url"), auth: Buffer.alloc(16).toString("base64url") }
      yield* push.subscribe({ endpoint: "https://push.test/lost", keys }, "phone-1")
      yield* push.subscribe({ endpoint: "https://push.test/kept", keys }, "phone-2")
      yield* push.keep(["phone-2"])
      yield* push.send({ id: "1", title: "Done", body: "The tests pass", session: "ses_1" })
      expect(sent).toEqual(["https://push.test/kept"])
    }),
  )
})
