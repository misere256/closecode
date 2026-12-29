import { expect } from "bun:test"
import { Context, Effect, Layer, Schedule } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import path from "node:path"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"

it.live(
  "adds an API provider with its key apart, checks it, and removes both",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-customize-provider-")
      const config = path.join(tmp.path, "config")
      const gateway = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            fetch: (request) =>
              request.headers.get("authorization") === "Bearer good-key"
                ? Response.json({ data: [{ id: "fast", context_length: 64000 }, { id: "smart" }] })
                : Response.json({ error: { message: "no" } }, { status: 401 }),
          }),
        ),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const context = yield* Layer.build(
        createRoutes({
          password: "secret",
          database: { path: ":memory:" },
          models: { fetch: false },
          config: { directory: config, project: false },
        }).pipe(Layer.provide(HttpServer.layerServices)),
      )
      const handler = Context.get(context, HttpRouter.HttpRouter)
        .asHttpEffect()
        .pipe(HttpEffect.toWebHandlerWith(context))
      const request = (method: "GET" | "POST" | "PUT", route: string, body?: unknown) =>
        Effect.promise(async () => {
          const url = new URL(route, "http://opencode.local")
          url.searchParams.set("location[directory]", tmp.path)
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
      const base = "/api/experimental/customize/provider"
      const url = `http://127.0.0.1:${gateway.port}/v1`

      expect((yield* request("POST", `${base}/check`, { url, key: "bad" })).json).toEqual({
        status: "refused",
        models: 0,
      })
      expect((yield* request("POST", `${base}/check`, { url: "http://127.0.0.1:1/v1" })).json.status).toBe(
        "unreachable",
      )
      expect((yield* request("POST", `${base}/check`, { url, key: "good-key" })).json).toEqual({
        status: "found",
        models: 2,
        discovery: "openrouter",
      })

      const provider = { scope: "global", name: "Gate", url, api: "openai", models: [], discovery: "openrouter" }
      expect((yield* request("PUT", base, { ...provider, key: "good-key" })).status).toBe(204)
      expect((yield* request("GET", base)).json).toMatchObject([{ id: "gate", name: "Gate", discovers: true }])
      expect(yield* Effect.promise(() => Bun.file(path.join(config, "opencode.json")).text())).not.toContain("good-key")
      const accounts = () =>
        request("GET", "/api/credential").pipe(Effect.map((result) => JSON.stringify(result.json).includes('"gate"')))
      expect(yield* accounts()).toBe(true)
      // A saved provider is checked with the key it has.
      expect((yield* request("POST", `${base}/check`, { id: "gate", url })).json.status).toBe("found")

      // The server follows the file: the provider becomes an integration, which tells its key from a known one's.
      yield* request("GET", "/api/integration/gate").pipe(
        Effect.repeat({ until: (result) => result.status === 200, schedule: Schedule.spaced("50 millis") }),
      )

      expect((yield* request("PUT", base, { ...provider, url: "ftp://nope" })).status).toBe(400)
      expect((yield* request("POST", `${base}/remove`, { scope: "global", id: "gate" })).status).toBe(204)
      expect((yield* request("GET", base)).json).toEqual([])
      expect(yield* accounts()).toBe(false)
    }),
  30_000,
)
