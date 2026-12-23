import { expect, test } from "bun:test"
import { App } from "@opencode/core/app"
import manifest from "../package.json"

test("names the OpenCode release, not the app's own version and channel", () => {
  expect(App.useragent(App.make({ name: "sdk", version: "0.1.0", channel: "local" }))).toBe(
    `opencode/latest/${App.UPSTREAM_VERSION}/sdk`,
  )
  expect(App.UPSTREAM_VERSION).toBe(manifest.version)
})
