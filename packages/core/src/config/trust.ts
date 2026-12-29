export * as ConfigTrust from "./trust.js"

// CloseCode (see FORK.md): what a project's config runs by itself, its plugins, MCP servers and commands, waits for the
// user's yes, asked once a project. The answer is the user's own: it stays in the app's data on this computer, under the
// project's folder, where nothing a repository holds can write it.

import { Document, Info, type Directory } from "@opencode/schema/config"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import type { ConfigPlugin } from "@opencode/schema/config/plugin"
import { Customize } from "@opencode/schema/customize"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer, Option, PubSub, Schema, Semaphore, Stream } from "effect"
import path from "path"
import { PluginSourceDirectory } from "../plugin/source-directory.js"

const Answers = Schema.Record(Schema.String, Customize.TrustAnswer)
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Answers))

export interface Interface {
  /** The user's answer for a project's folder, or none yet. */
  readonly get: (project: string) => Effect.Effect<Customize.TrustAnswer | undefined>
  readonly set: (project: string, answer: Customize.TrustAnswer) => Effect.Effect<void, FSUtil.Error>
  readonly changes: () => Stream.Stream<void>
}

export interface Options {
  /** Where the answers are kept. */
  readonly file?: string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ConfigTrust") {}

const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const global = yield* Global.Service
      const file = options?.file ?? path.join(global.state, "project-trust.json")
      const changed = yield* PubSub.unbounded<void>()
      const lock = Semaphore.makeUnsafe(1)
      const key = (project: string) =>
        process.platform === "win32" ? path.resolve(project).toLowerCase() : path.resolve(project)
      // A file that can't be read answers for no project, so each is asked about again.
      const read = fs.readFileStringSafe(file).pipe(
        Effect.map((text) => Option.getOrElse(decode(text ?? "{}"), () => ({}) as typeof Answers.Type)),
        Effect.orElseSucceed(() => ({}) as typeof Answers.Type),
      )
      return Service.of({
        get: Effect.fn("ConfigTrust.get")(function* (project) {
          const answers = yield* read
          return answers[key(project)]
        }),
        set: Effect.fn("ConfigTrust.set")(function* (project, answer) {
          yield* lock.withPermit(
            Effect.gen(function* () {
              const answers = yield* read
              yield* fs.writeWithDirs(file, JSON.stringify({ ...answers, [key(project)]: answer }, null, 2))
            }),
          )
          yield* PubSub.publish(changed, undefined)
        }),
        changes: () => Stream.fromPubSub(changed),
      })
    }),
  )

export const configured = (options?: Options) =>
  makeGlobalNode({ service: Service, layer: layer(options), deps: [FSUtil.node, Global.node] })

export const node = configured()

/** Turns the app's own plugins on or off, or names one to load. */
const loads = (plugin: ConfigPlugin.Plugin) =>
  typeof plugin !== "string" || !(plugin.startsWith("-") || plugin === "*" || plugin.startsWith("opencode."))

const formatters = (info: Info) =>
  typeof info.formatter === "object" ? Object.entries(info.formatter).filter(([, entry]) => entry.command?.length) : []

const signIns = (info: Info) =>
  Object.entries(info.identities ?? {}).flatMap(([name, identity]) =>
    identity.type === "command" ? [{ name, command: identity.command }] : [],
  )

/** What a project's documents and folders would run by themselves. */
export const programs = Effect.fn("ConfigTrust.programs")(function* (
  fs: FSUtil.Interface,
  project: string,
  entries: readonly (Document | Directory)[],
) {
  const infos = entries.flatMap((entry) => (entry.type === "document" ? [entry.info] : []))
  const folders = yield* Effect.forEach(
    entries.filter((entry) => entry.type === "directory"),
    (entry) => PluginSourceDirectory.discover(fs, entry.path),
  )
  return {
    plugins: [
      ...folders.flat().map((target) => path.relative(project, target).replaceAll("\\", "/")),
      ...infos.flatMap((info) =>
        (info.plugins ?? []).filter(loads).map((plugin) => (typeof plugin === "string" ? plugin : plugin.package)),
      ),
    ],
    servers: infos.flatMap((info) =>
      Object.entries(info.mcp?.servers ?? {}).map(([name, server]) => ({
        name,
        runs: server.type === "local" ? server.command.join(" ") : server.url,
      })),
    ),
    commands: infos.flatMap((info) => [
      ...(info.shell ? [{ name: "shell", runs: info.shell }] : []),
      ...formatters(info).map(([name, entry]) => ({ name, runs: (entry.command ?? []).join(" ") })),
      ...signIns(info).map((item) => ({ name: item.name, runs: item.command.join(" ") })),
    ]),
  }
})

/** The same document without what it would run by itself. */
export function withhold(document: Document) {
  const info = document.info
  const running = new Set([...formatters(info).map(([name]) => name)])
  const commands = new Set(signIns(info).map((item) => item.name))
  return new Document({
    ...document,
    info: new Info({
      ...info,
      shell: undefined,
      plugins: info.plugins?.filter((plugin) => !loads(plugin)),
      mcp: info.mcp ? new ConfigMCP.Info({ timeout: info.mcp.timeout }) : undefined,
      formatter:
        typeof info.formatter === "object"
          ? Object.fromEntries(Object.entries(info.formatter).filter(([name]) => !running.has(name)))
          : info.formatter,
      identities: info.identities
        ? Object.fromEntries(Object.entries(info.identities).filter(([name]) => !commands.has(name)))
        : undefined,
    }),
  })
}

/** Whether an entry sits in the home folder itself, where it is the user's own and no repository's. */
export function isPersonal(entry: Document | Directory, home: string) {
  if (!entry.path) return true
  const parent = path.dirname(entry.path)
  return path.relative(home, path.basename(parent) === ".opencode" ? path.dirname(parent) : parent) === ""
}
