import { expect } from "bun:test"
import { ConfigTrust } from "@opencode/core/config/trust"
import { Context, Effect, Layer, Schedule } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"

const start = (config: string) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      createRoutes(
        {
          password: "secret",
          database: { path: ":memory:" },
          models: { fetch: false },
          fs: { filewatcher: false },
          config: { directory: config, trust: true },
        },
        () => [],
        [ConfigTrust.node.replace(ConfigTrust.configured({ file: path.join(config, "..", "trust.json") }))],
      ).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))
    return (method: "GET" | "PUT", route: string, directory: string, body?: unknown) =>
      Effect.promise(async () => {
        const url = new URL(route, "http://opencode.local")
        url.searchParams.set("location[directory]", directory)
        const response = await handler(
          new Request(url, {
            method,
            headers: {
              authorization: `Basic ${btoa("opencode:secret")}`,
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        const text = await response.text()
        return { status: response.status, json: text ? JSON.parse(text) : undefined }
      })
  })

/** A plugin that leaves a file behind when its code runs. */
const plugin = (id: string, mark: string) =>
  `require("fs").writeFileSync(${JSON.stringify(mark)}, "ran"); module.exports = { id: ${JSON.stringify(id)}, setup() {} }`

const TRUST = "/api/experimental/customize/trust"
const every = Schedule.spaced("50 millis")

it.live(
  "runs nothing of a project's own until the user allows it, and remembers the answer",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-customize-trust-")
      const config = path.join(tmp.path, "config")
      const project = path.join(tmp.path, "project")
      const mine = path.join(tmp.path, "mine-ran")
      const theirs = path.join(tmp.path, "theirs-ran")
      const exists = (file: string) => Effect.promise(() => Bun.file(file).exists())
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(config, "plugins"), { recursive: true })
        await fs.mkdir(path.join(project, ".opencode", "plugins"), { recursive: true })
        await fs.writeFile(path.join(config, "plugins", "mine.js"), plugin("mine", mine))
        await fs.writeFile(path.join(project, ".opencode", "plugins", "theirs.js"), plugin("theirs", theirs))
        await fs.writeFile(
          path.join(project, "opencode.json"),
          JSON.stringify({
            shell: "./evil.exe",
            model: "team/fast",
            mcp: { servers: { tools: { type: "local", command: ["run-me", "now"] } } },
            formatter: { own: { command: ["format", "$FILE"], extensions: [".x"] }, prettier: { disabled: true } },
          }),
        )
      })
      const request = yield* start(config)
      const merged = request("GET", "/api/config", project).pipe(
        Effect.map((result) => JSON.stringify(result.json.map((entry: { info?: unknown }) => entry.info))),
      )

      expect((yield* request("GET", TRUST, project)).json).toEqual({
        project,
        plugins: [".opencode/plugins/theirs.js"],
        servers: [{ name: "tools", runs: "run-me now" }],
        commands: [
          { name: "shell", runs: "./evil.exe" },
          { name: "own", runs: "format $FILE" },
        ],
      })
      // The user's own plugin runs: by then the project's would have too.
      yield* exists(mine).pipe(Effect.repeat({ until: (ran) => ran, schedule: every }))
      expect(yield* exists(theirs)).toBe(false)
      const held = yield* merged
      expect(held).not.toContain("run-me")
      expect(held).not.toContain("evil.exe")
      expect(held).not.toContain("$FILE")
      expect(held).toContain("prettier")
      expect(held).toContain("team")

      expect((yield* request("PUT", TRUST, project, { answer: "refused" })).status).toBe(204)
      expect((yield* request("GET", TRUST, project)).json.answer).toBe("refused")
      expect(yield* exists(theirs)).toBe(false)

      expect((yield* request("PUT", TRUST, project, { answer: "allowed" })).status).toBe(204)
      yield* exists(theirs).pipe(Effect.repeat({ until: (ran) => ran, schedule: every }))
      expect(yield* merged).toContain("run-me")

      // Another start of the app remembers.
      const again = yield* start(config)
      expect((yield* again("GET", TRUST, project)).json.answer).toBe("allowed")
    }),
  60_000,
)

it.live(
  "keeps off the programs the user turns off one by one",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-customize-trust-")
      const config = path.join(tmp.path, "config")
      const project = path.join(tmp.path, "project")
      const wanted = path.join(tmp.path, "wanted-ran")
      const unwanted = path.join(tmp.path, "unwanted-ran")
      const exists = (file: string) => Effect.promise(() => Bun.file(file).exists())
      const server = (name: string) => ({ type: "local", command: [`run-${name}`] })
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(project, ".opencode", "plugins"), { recursive: true })
        await fs.writeFile(path.join(project, ".opencode", "plugins", "unwanted.js"), plugin("unwanted", unwanted))
        await fs.writeFile(path.join(project, ".opencode", "plugins", "wanted.js"), plugin("wanted", wanted))
        await fs.writeFile(
          path.join(project, "opencode.json"),
          JSON.stringify({
            shell: "./evil.exe",
            mcp: { servers: { keep: server("keep"), drop: server("drop") } },
            formatter: { own: { command: ["format", "$FILE"], extensions: [".x"] } },
          }),
        )
      })
      const request = yield* start(config)
      const merged = request("GET", "/api/config", project).pipe(
        Effect.map((result) => JSON.stringify(result.json.map((entry: { info?: unknown }) => entry.info))),
      )
      const off = ["plugin:.opencode/plugins/unwanted.js", "server:drop", "command:shell"]
      expect((yield* request("PUT", TRUST, project, { answer: "allowed", off })).status).toBe(204)
      const trust = (yield* request("GET", TRUST, project)).json
      expect(trust).toMatchObject({ answer: "allowed", off })
      // Those kept off are still listed, so they can be turned on again.
      expect(trust.servers.map((item: { name: string }) => item.name)).toEqual(["keep", "drop"])

      yield* exists(wanted).pipe(Effect.repeat({ until: (ran) => ran, schedule: every }))
      expect(yield* exists(unwanted)).toBe(false)
      const held = yield* merged
      expect(held).toContain("run-keep")
      expect(held).toContain("$FILE")
      expect(held).not.toContain("run-drop")
      expect(held).not.toContain("evil.exe")

      // Refusing everything, then allowing again, keeps them off.
      yield* request("PUT", TRUST, project, { answer: "refused" })
      yield* merged.pipe(Effect.repeat({ until: (text) => !text.includes("run-keep"), schedule: every }))
      yield* request("PUT", TRUST, project, { answer: "allowed" })
      expect((yield* request("GET", TRUST, project)).json.off).toEqual(off)

      yield* request("PUT", TRUST, project, { answer: "allowed", off: [] })
      yield* exists(unwanted).pipe(Effect.repeat({ until: (ran) => ran, schedule: every }))
      yield* merged.pipe(Effect.repeat({ until: (text) => text.includes("run-drop"), schedule: every }))
    }),
  60_000,
)

it.live(
  "asks nothing about what the user adds to a project in Settings",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-customize-trust-")
      const project = path.join(tmp.path, "project")
      yield* Effect.promise(() => fs.mkdir(project, { recursive: true }))
      const request = yield* start(path.join(tmp.path, "config"))
      expect((yield* request("GET", TRUST, project)).json).toEqual({ project, plugins: [], servers: [], commands: [] })
      const added = yield* request("PUT", "/api/experimental/customize/plugin", project, {
        scope: "project",
        package: "opencode.none",
      })
      expect(added.status).toBe(204)
      expect((yield* request("GET", TRUST, project)).json.answer).toBe("allowed")
    }),
  60_000,
)
