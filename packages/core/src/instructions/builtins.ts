export * as InstructionBuiltIns from "./builtins.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { Global } from "@opencode/util/global"
import path from "path"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { MemoryNotes } from "../memory-notes.js"
import { Instructions } from "./index.js"

/** A session's working directory as the model writes it, when one is set. */
export interface Cwd {
  /** A path on this server, or `machine:/path` for a paired machine. */
  readonly path: string
  /** The machine holding the directory, when it is not this server. */
  readonly machine?: string
}

export interface Interface {
  /** Loads the built-in instructions, with the session's working directory when it has one. */
  readonly load: (input?: { readonly cwd?: Cwd }) => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/InstructionBuiltIns") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    const location = yield* Location.Service
    const flag = yield* Flag.Service
    // Fork (see FORK.md): the home memory's index goes into every session, and a project's own into that project's
    // sessions only, as Claude Code loads its MEMORY.md.
    const index = path.join(MemoryNotes.general(global.data), MemoryNotes.INDEX)
    const project = MemoryNotes.project({
      data: global.data,
      home: global.home,
      canonical: location.project.canonical,
    })
    const memoryIndex = (key: string, file: string, label: string, cwd: Cwd | undefined) =>
      Instructions.make({
        key: Instructions.Key.make(key),
        codec: Schema.toCodecJson(Schema.String),
        read: flag
          .enabled("home_memory")
          .pipe(
            Effect.flatMap((enabled) =>
              enabled && !cwd?.machine ? readIndex(file) : Effect.succeed(Instructions.removed),
            ),
          ),
        render: {
          initial: (text) => memory(label, file, text),
          changed: (_previous, text) => memory(label, file, text),
          removed: () => `Your ${label} ${file} is no longer loaded.`,
        },
      })
    return Service.of({
      load: (input) =>
        Effect.succeed(
          Instructions.combine([
            Instructions.make({
              key: Instructions.Key.make("core/date"),
              codec: Schema.toCodecJson(Schema.String),
              read: DateTime.nowAsDate.pipe(Effect.map((date) => date.toDateString())),
              render: {
                initial: (date) => `Today's date: ${date}`,
                changed: (_previous, date) => `Today's date is now: ${date}`,
              },
            }),
            Instructions.make({
              key: Instructions.Key.make("core/environment"),
              codec: Schema.toCodecJson(Schema.String),
              read: Effect.sync(() =>
                environment(input?.cwd, {
                  directory: location.directory,
                  projectDirectory: location.project.directory,
                  git: location.vcs?.type === "git" ? "yes" : "no",
                  platform: process.platform,
                }),
              ),
              render: {
                initial: (environment) =>
                  ["Here is some useful information about the environment you are running in:", environment].join("\n"),
                changed: (_previous, environment) =>
                  ["The environment you are running in is now:", environment].join("\n"),
              },
            }),
            Instructions.make({
              key: Instructions.Key.make("core/temp-dir"),
              codec: Schema.toCodecJson(Schema.String),
              read: Effect.succeed(input?.cwd?.machine ? Instructions.removed : global.tmp),
              render: {
                initial: preferTemporary,
                changed: (_previous, path) => preferTemporary(path),
                removed: (path) =>
                  `The server temporary directory ${path} no longer applies while running on another machine.`,
              },
            }),
            memoryIndex("core/memory-index", index, "memory index", input?.cwd),
            ...(project
              ? [
                  memoryIndex(
                    "core/project-memory-index",
                    path.join(project, MemoryNotes.INDEX),
                    "memory index for this project",
                    input?.cwd,
                  ),
                ]
              : []),
          ]),
        ),
    })
  }),
)

/**
 * The environment block. A cwd on a paired machine is a different computer, so this server's
 * workspace, repository and platform are left out rather than claimed for it.
 */
function environment(
  cwd: Cwd | undefined,
  local: {
    readonly directory: string
    readonly projectDirectory: string
    readonly git: string
    readonly platform: string
  },
) {
  if (!cwd || (cwd.machine === undefined && cwd.path === local.directory))
    return box([
      `  Working directory: ${local.directory}`,
      `  Workspace root folder: ${local.projectDirectory}`,
      `  Is directory a git repo: ${local.git}`,
      `  Platform: ${local.platform}`,
    ])
  if (cwd.machine)
    return box([
      `  Working directory: ${cwd.path}`,
      `  Machine: ${cwd.machine}`,
      `  Commands and relative paths run on ${cwd.machine}, not on this server.`,
    ])
  return box([`  Working directory: ${cwd.path}`, `  Platform: ${local.platform}`])
}

const box = (lines: ReadonlyArray<string>) => ["<env>", ...lines, "</env>"].join("\n")

const INDEX_LINES = 200

/** The index's first lines, or nothing while it is missing or empty. */
const readIndex = (file: string) =>
  Effect.promise(() =>
    Bun.file(file)
      .text()
      .catch(() => ""),
  ).pipe(
    Effect.map((text) => {
      const trimmed = text.trim()
      if (trimmed.length === 0) return Instructions.removed
      const lines = trimmed.split("\n")
      if (lines.length <= INDEX_LINES) return trimmed
      return [...lines.slice(0, INDEX_LINES), `(${lines.length - INDEX_LINES} more lines in the file)`].join("\n")
    }),
  )

const memory = (label: string, file: string, text: string) =>
  [
    `Your ${label} (${file}), loaded automatically. Each line points to a note in the same folder; read a note when it is relevant, and keep this index current when you add, rename or delete one.`,
    "<memory-index>",
    text,
    "</memory-index>",
  ].join("\n")

const preferTemporary = (path: string) =>
  `Prefer ${path} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`

export const node = makeLocationNode({ service: Service, layer, deps: [Global.node, Location.node, Flag.node] })
