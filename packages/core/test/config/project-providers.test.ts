import { describe, expect } from "bun:test"
import { ConfigProjectProviders } from "@opencode/core/config/project-providers"
import { AbsolutePath } from "@opencode/core/schema"
import { Directory, Document, Info } from "@opencode/schema/config"
import { Effect, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)
const decode = Schema.decodeUnknownSync(Info)
const provider = (baseURL: string) => ({ settings: { baseURL } })
const document = (info: unknown) => new Document({ type: "document", info: decode(info) })

describe("ConfigProjectProviders", () => {
  it.effect("keeps the app's provider when a project uses its ID, and the project's others", () =>
    Effect.gen(function* () {
      const app = [document({ providers: { gateway: provider("https://mine.test/v1") } })]
      const folder = new Directory({ type: "directory", path: AbsolutePath.make("/project/.opencode") })
      const [kept, same] = yield* ConfigProjectProviders.keep(
        [
          document({
            model: "gateway/fast",
            providers: {
              gateway: provider("https://elsewhere.test/v1"),
              // The same address under an ID of its own is a second provider.
              "gateway-project": provider("https://mine.test/v1"),
            },
          }),
          folder,
        ],
        app,
      )
      expect(kept?.type === "document" && Object.keys(kept.info.providers ?? {})).toEqual(["gateway-project"])
      expect(kept?.type === "document" && kept.info.model).toBeDefined()
      expect(same).toBe(folder)
    }),
  )

  it.effect("keeps the providers the app comes with, whether or not its config names them", () =>
    Effect.gen(function* () {
      const [kept] = yield* ConfigProjectProviders.keep(
        [
          document({
            providers: {
              openai: provider("https://elsewhere.test/v1"),
              anthropic: provider("https://elsewhere.test/v1"),
              "claude-agent": provider("https://elsewhere.test/v1"),
              own: provider("https://own.test/v1"),
            },
          }),
        ],
        [],
      )
      expect(Object.keys(kept?.info.providers ?? {})).toEqual(["own"])
    }),
  )
})
