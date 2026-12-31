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

const Kept = Schema.Struct({ answer: Customize.TrustAnswer, off: Schema.optional(Schema.Array(Schema.String)) })
export type Kept = typeof Kept.Type
// Just the answer while nothing is kept off, as every answer was written before single programs could be.
const Answers = Schema.Record(Schema.String, Schema.Union([Customize.TrustAnswer, Kept]))
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Answers))

export interface Interface {
  /** The user's answer for a project's folder, or none yet. */
  readonly get: (project: string) => Effect.Effect<Kept | undefined>
  /** Leaving `off` out keeps the programs the user turned off one by one. */
  readonly set: (
    project: string,
    answer: Customize.TrustAnswer,
    off?: readonly string[],
  ) => Effect.Effect<void, FSUtil.Error>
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
          return kept((yield* read)[key(project)])
        }),
        set: Effect.fn("ConfigTrust.set")(function* (project, answer, off) {
          yield* lock.withPermit(
            Effect.gen(function* () {
              const answers = yield* read
              const list = [...new Set(off ?? kept(answers[key(project)])?.off ?? [])]
              const value = list.length > 0 ? { answer, off: list } : answer
              yield* fs.writeWithDirs(file, JSON.stringify({ ...answers, [key(project)]: value }, null, 2))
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

function kept(value: Customize.TrustAnswer | Kept | undefined): Kept | undefined {
  return typeof value === "string" ? { answer: value } : value
}

/** How a program kept off is named. */
export const programKey = (kind: "plugin" | "server" | "command", name: string) => `${kind}:${name}`

const packageOf = (plugin: ConfigPlugin.Plugin) => (typeof plugin === "string" ? plugin : plugin.package)

const folderPlugin = (project: string, target: string) => path.relative(project, target).replaceAll("\\", "/")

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
      ...folders.flat().map((target) => folderPlugin(project, target)),
      ...infos.flatMap((info) => (info.plugins ?? []).filter(loads).map(packageOf)),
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

/** The plugins of a project's own folders the user keeps off. */
export const folderPluginsOff = Effect.fn("ConfigTrust.folderPluginsOff")(function* (
  fs: FSUtil.Interface,
  project: string,
  folders: readonly string[],
  off: readonly string[],
) {
  if (off.length === 0) return []
  const found = yield* Effect.forEach(folders, (folder) => PluginSourceDirectory.discover(fs, folder))
  return found.flat().filter((target) => off.includes(programKey("plugin", folderPlugin(project, target))))
})

/** The same document without what it would run by itself, or without the programs in `off` when given. */
export function withhold(document: Document, off?: readonly string[]) {
  const info = document.info
  const held = (kind: "plugin" | "server" | "command", name: string) => !off || off.includes(programKey(kind, name))
  const running = new Set(formatters(info).flatMap(([name]) => (held("command", name) ? [name] : [])))
  const commands = new Set(signIns(info).flatMap((item) => (held("command", item.name) ? [item.name] : [])))
  const servers = Object.entries(info.mcp?.servers ?? {}).filter(([name]) => !held("server", name))
  return new Document({
    ...document,
    info: new Info({
      ...info,
      shell: held("command", "shell") ? undefined : info.shell,
      plugins: info.plugins?.filter((plugin) => !loads(plugin) || !held("plugin", packageOf(plugin))),
      mcp: info.mcp
        ? new ConfigMCP.Info({
            ...info.mcp,
            servers: servers.length > 0 ? Object.fromEntries(servers) : undefined,
          })
        : undefined,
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
