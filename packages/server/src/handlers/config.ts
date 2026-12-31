import { Agent } from "@opencode/core/agent"
import { App } from "@opencode/core/app"
import { Bus } from "@opencode/core/bus"
import { ComputerApps } from "@opencode/core/computer/apps"
import { ComputerHelper } from "@opencode/core/computer/helper"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Customize } from "@opencode/core/customize"
import { CustomizeProviders } from "@opencode/core/customize/providers"
import { CustomizeTransfer } from "@opencode/core/customize/transfer"
import { Environment } from "@opencode/core/environment/index"
import { Flag } from "@opencode/core/flag"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { MemoryNotes } from "@opencode/core/memory-notes"
import { ShellSelect } from "@opencode/core/shell/select"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import path from "path"
import { Api } from "../api"
import { requireConnectable } from "./integration"

export const ConfigHandler = HttpApiBuilder.group(Api, "server.config", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const app = yield* App.Service
    const bus = yield* Bus.Service
    const http = yield* HttpClient.HttpClient

    // CloseCode (see FORK.md): Settings › Personalization edits files on the server's own machine, so a location
    // served elsewhere (a remote workspace) is read-only there.
    const roots = Effect.gen(function* () {
      const location = yield* Location.Service
      const environment = yield* Environment.Service
      const project = location.project.directory
      // The home folder is where sessions without a project start: it is no project of its own.
      const own = project && path.resolve(project) !== path.resolve(global.home) ? project : undefined
      const memory = (yield* Flag.enabled("home_memory"))
        ? {
            global: MemoryNotes.general(global.data),
            project: MemoryNotes.project({
              data: global.data,
              home: global.home,
              canonical: location.project.canonical,
            }),
          }
        : undefined
      return { roots: { global: global.config, project: own, memory }, editable: environment.local }
    })
    const unavailable = (cause: unknown) =>
      new ServiceUnavailableError({
        service: "customize",
        message: cause instanceof Error ? cause.message : String(cause),
      })
    const edit = (run: (roots: Customize.Roots) => Promise<void>) =>
      Effect.gen(function* () {
        const { roots: found, editable } = yield* roots
        if (!editable) return yield* Effect.fail(unavailable(new Error("This location's files are on another machine")))
        yield* Effect.tryPromise({ try: () => run(found), catch: unavailable })
      })

    // CloseCode (see FORK.md): what the user adds to a project here themself needs no question, unless the project already
    // holds something they haven't answered about.
    const added = (scope: "global" | "project", change: ReturnType<typeof edit>) =>
      Effect.gen(function* () {
        const config = yield* Config.Service
        const before = scope === "project" && config.trust ? yield* config.trust.get() : undefined
        yield* change
        if (!config.trust || !before || before.answer) return
        if (before.plugins.length + before.servers.length + before.commands.length > 0) return
        yield* config.trust.set("allowed").pipe(Effect.mapError(unavailable))
      })

    return handlers
      .handle("config.get", () => Config.Service.use((config) => config.entries()))
      .handle(
        "config.update",
        Effect.fnUntraced(function* (ctx) {
          const config = yield* Config.Service
          if (!config.update) return yield* Effect.die(new Error("Config updates are unavailable"))
          return yield* config.update(ctx.payload).pipe(Effect.orDie)
        }),
      )
      .handle(
        "config.shells",
        Effect.fnUntraced(function* () {
          const shell = yield* ShellSelect.Service
          if (!shell.list) return yield* Effect.die(new Error("Shell discovery is unavailable"))
          return yield* shell.list()
        }),
      )
      .handle(
        "computer.apps",
        Effect.fnUntraced(function* () {
          const file = ComputerHelper.executable()
          if (!file) return []
          const apps = yield* Effect.tryPromise({
            try: () => ComputerHelper.apps(file),
            catch: (cause) => new ServiceUnavailableError({ service: "computer", message: String(cause) }),
          })
          return apps
            .flatMap((app) => {
              const level = ComputerApps.access(app)
              return level ? [{ id: app.id, name: app.name, level }] : []
            })
            .toSorted((a, b) => a.name.localeCompare(b.name))
        }),
      )
      .handle(
        "computer.displays",
        Effect.fnUntraced(function* () {
          const file = ComputerHelper.executable()
          if (!file) return []
          return yield* Effect.tryPromise({
            try: () => ComputerHelper.displays(file),
            catch: (cause) => new ServiceUnavailableError({ service: "computer", message: String(cause) }),
          })
        }),
      )
      .handle(
        "customize.get",
        Effect.fnUntraced(function* () {
          const { roots: found, editable } = yield* roots
          return yield* Effect.tryPromise({ try: () => Customize.snapshot(found, editable), catch: unavailable })
        }),
      )
      .handle("customize.instructions", (ctx) => edit((r) => Customize.saveInstructions(r, ctx.payload)))
      .handle("customize.skill.save", (ctx) => edit((r) => Customize.saveSkill(r, ctx.payload)))
      .handle("customize.skill.remove", (ctx) => edit((r) => Customize.removeSkill(r, ctx.payload)))
      .handle(
        "customize.agent.save",
        Effect.fnUntraced(function* (ctx) {
          const agents = yield* Agent.Service
          const taken = new Set((yield* agents.list()).map((agent) => String(agent.id)))
          return yield* edit((r) => Customize.saveAgent(r, ctx.payload, taken))
        }),
      )
      .handle("customize.agent.remove", (ctx) => edit((r) => Customize.removeAgent(r, ctx.payload)))
      .handle("customize.memory.save", (ctx) => edit((r) => Customize.saveNote(r, ctx.payload)))
      .handle("customize.memory.remove", (ctx) => edit((r) => Customize.removeNote(r, ctx.payload)))
      .handle("customize.mcp.save", (ctx) =>
        added(
          ctx.payload.scope,
          edit((r) => Customize.saveServer(r, ctx.payload)),
        ),
      )
      .handle("customize.mcp.remove", (ctx) => edit((r) => Customize.removeServer(r, ctx.payload)))
      .handle(
        "customize.provider.list",
        Effect.fnUntraced(function* () {
          const { roots: found } = yield* roots
          return yield* Effect.tryPromise({ try: () => Customize.providers(found), catch: unavailable })
        }),
      )
      .handle(
        "customize.provider.save",
        Effect.fnUntraced(function* (ctx) {
          const integrations = yield* Integration.Service
          const credentials = yield* Credential.Service
          const { roots: found } = yield* roots
          const saved = yield* Effect.tryPromise({ try: () => Customize.providers(found), catch: unavailable })
          const taken = new Set([
            ...saved.map((item) => item.id),
            ...(yield* integrations.list()).map((item) => String(item.id)),
          ])
          const id = ctx.payload.id ?? CustomizeProviders.identify(ctx.payload.name, taken)
          const integrationID = Integration.ID.make(id)
          if (ctx.payload.key) yield* requireConnectable(integrationID)
          yield* edit((r) => Customize.saveProvider(r, id, ctx.payload))
          if (!ctx.payload.key) return
          const value = Credential.Key.make({ type: "key", key: ctx.payload.key })
          const current = (yield* credentials.list(integrationID)).findLast((item) => item.value.type === "key")
          if (!current) {
            yield* credentials.create({ integrationID, value, label: ctx.payload.name.trim() })
            return
          }
          // The account stays the same one, with its place in the rotation. Its models are read again with the new key.
          yield* credentials.update(current.id, { value })
          yield* bus.publish(Credential.Event.Switched, { integrationID, credentialID: current.id }, { global: true })
        }),
      )
      .handle(
        "customize.provider.remove",
        Effect.fnUntraced(function* (ctx) {
          const credentials = yield* Credential.Service
          const integrations = yield* Integration.Service
          const integrationID = Integration.ID.make(ctx.payload.id)
          // One OpenCode knows also signs in or reads its key from the environment, and works without its entry: its
          // accounts stay. So do those of a project's entry, which may not be the only one.
          const methods = (yield* integrations.get(integrationID))?.methods ?? []
          const own = methods.length > 0 && methods.every((method) => method.type === "key")
          yield* edit((r) => Customize.removeProvider(r, ctx.payload))
          if (!own || ctx.payload.scope === "project") return
          yield* Effect.forEach(yield* credentials.list(integrationID), (item) => credentials.remove(item.id))
        }),
      )
      .handle(
        "customize.provider.check",
        Effect.fnUntraced(function* (ctx) {
          const credentials = yield* Credential.Service
          const stored = ctx.payload.id
            ? (yield* credentials.list(Integration.ID.make(ctx.payload.id))).findLast(
                (item) => item.value.type === "key",
              )
            : undefined
          const key = ctx.payload.key || (stored?.value.type === "key" ? stored.value.key : undefined)
          return yield* CustomizeProviders.check(http, app, { url: ctx.payload.url, key })
        }),
      )
      .handle("customize.plugin.add", (ctx) =>
        added(
          ctx.payload.scope,
          edit((r) => Customize.addPlugin(r, ctx.payload)),
        ),
      )
      .handle(
        "customize.transfer",
        Effect.fnUntraced(function* (ctx) {
          const { roots: found } = yield* roots
          const entries = yield* Effect.tryPromise({
            try: () => CustomizeTransfer.list(found, ctx.query.scope),
            catch: unavailable,
          })
          return { entries }
        }),
      )
      .handle(
        "customize.export",
        Effect.fnUntraced(function* (ctx) {
          const { roots: found } = yield* roots
          const items = yield* Effect.tryPromise({
            try: () => CustomizeTransfer.exported(found, ctx.payload),
            catch: unavailable,
          })
          return { items }
        }),
      )
      .handle(
        "customize.import",
        Effect.fnUntraced(function* (ctx) {
          const { roots: found, editable } = yield* roots
          if (!editable)
            return yield* Effect.fail(unavailable(new Error("This location's files are on another machine")))
          return yield* Effect.tryPromise({
            try: () => CustomizeTransfer.imported(found, ctx.payload, path.join(global.data, "backups")),
            catch: unavailable,
          })
        }),
      )
      .handle(
        "customize.trust.get",
        Effect.fnUntraced(function* () {
          const config = yield* Config.Service
          if (!config.trust) return yield* Effect.fail(unavailable("Project programs can't be read here"))
          return yield* config.trust.get()
        }),
      )
      .handle(
        "customize.trust.set",
        Effect.fnUntraced(function* (ctx) {
          const config = yield* Config.Service
          if (!config.trust) return yield* Effect.fail(unavailable("Project programs can't be changed here"))
          yield* config.trust.set(ctx.payload.answer, ctx.payload.off).pipe(Effect.mapError(unavailable))
        }),
      )
      .handle("customize.plugin.remove", (ctx) => edit((r) => Customize.removePlugin(r, ctx.payload)))
  }),
)
