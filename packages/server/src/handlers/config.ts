import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Customize } from "@opencode/core/customize"
import { Environment } from "@opencode/core/environment/index"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { MemoryNotes } from "@opencode/core/memory-notes"
import { ShellSelect } from "@opencode/core/shell/select"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import path from "path"
import { Api } from "../api"

export const ConfigHandler = HttpApiBuilder.group(Api, "server.config", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service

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
      .handle("customize.mcp.save", (ctx) => edit((r) => Customize.saveServer(r, ctx.payload)))
      .handle("customize.mcp.remove", (ctx) => edit((r) => Customize.removeServer(r, ctx.payload)))
      .handle("customize.plugin.add", (ctx) => edit((r) => Customize.addPlugin(r, ctx.payload)))
      .handle("customize.plugin.remove", (ctx) => edit((r) => Customize.removePlugin(r, ctx.payload)))
  }),
)
