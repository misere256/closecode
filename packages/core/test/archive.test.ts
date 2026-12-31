import { describe, expect } from "bun:test"
import { $ } from "bun"
import fs from "node:fs/promises"
import path from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { Effect, Layer, Schema } from "effect"
import { Archive } from "@opencode/core/archive"
import { ArchiveFile } from "@opencode/core/archive/file"
import { AutomationTable } from "@opencode/core/automation/sql"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EnvSecret } from "@opencode/core/env-secret"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionTransfer } from "@opencode/core/session/transfer"
import type { Archive as Schemas } from "@opencode/schema/archive"
import { Automation } from "@opencode/schema/automation"
import { SessionTransfer as TransferSchema } from "@opencode/schema/session-transfer"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

/** One computer: its own home, data and database. */
const computer = (base: string) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Archive.node,
      Bus.node,
      Database.node,
      EnvSecret.node,
      Global.node,
      InstructionEntry.node,
      PermissionSaved.node,
      Project.node,
      Session.node,
      SessionTransfer.node,
    ]),
    [
      Global.node.replace(
        Global.layerWith({
          home: path.join(base, "home"),
          data: path.join(base, "data"),
          cache: path.join(base, "cache"),
          config: path.join(base, "config"),
          state: path.join(base, "state"),
          tmp: path.join(base, "tmp"),
          bin: path.join(base, "cache", "bin"),
          log: path.join(base, "data", "log"),
          repos: path.join(base, "data", "repos"),
        }),
      ),
      offlineModels,
    ],
  ) satisfies Layer.Layer<never, unknown, unknown>

const SCRATCH = "3a7572de-739d-46ec-8e48-30ec00884777"
const IMAGE = Buffer.from(Array.from({ length: 5000 }, (_, at) => (at * 7) % 256)).toString("base64")
const USED = 1_700_000_000_000

const write = async (root: string, files: Record<string, string | Uint8Array>) => {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await fs.writeFile(path.join(root, name), content)
  }
}

const session = (id: string, directory: string, parentID?: string) =>
  Schema.decodeUnknownSync(TransferSchema.Data)({
    info: {
      id,
      ...(parentID === undefined ? {} : { parentID }),
      projectID: "global",
      title: `Title of ${id}`,
      cost: 0,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: USED, updated: USED },
      location: { directory },
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "bash", resource: "rm *", effect: "deny" },
      ],
    },
    messages: [
      {
        id: `msg_${id}`,
        type: "user",
        text: `Hello from ${id}`,
        files: [{ mime: "image/png", data: IMAGE, source: { type: "inline" }, name: "shot.png" }],
        time: { created: USED },
      },
    ],
  })

/** Waits for the job, which runs on its own. */
const finished = Effect.gen(function* () {
  const archive = yield* Archive.Service
  while (true) {
    const job = yield* archive.job()
    if (job && job.status !== "running") return job
    yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)))
  }
})

const refs = (entries: readonly Schemas.Entry[]) => entries.map(({ kind, name }) => ({ kind, name }))
const names = (entries: readonly Schemas.Entry[]) => entries.map((entry) => `${entry.kind}:${entry.name}`)

/** A computer with a config, a project with sessions and files, and a session without a project. */
const fill = (base: string) =>
  Effect.gen(function* () {
    const project = path.join(base, "work", "site")
    const scratch = path.join(base, "data", "scratch", SCRATCH)
    yield* Effect.promise(() =>
      Promise.all([
        write(path.join(base, "home"), { "Downloads/.keep": "" }),
        write(path.join(base, "config"), { "AGENTS.md": "Be brief.\n" }),
        write(scratch, { "notes/idea.txt": "an idea" }),
        write(project, {
          "src/index.ts": "export {}\n",
          "logo.png": new Uint8Array([137, 80, 0, 255]),
          "big.bin": new Uint8Array(9_000_000).fill(7),
          "empty.txt": "",
          ".env": "TOKEN=hunter2\n",
          "sub/opencode.json": JSON.stringify({ mcp: { x: { headers: { Authorization: "hunter2" } } } }),
          "data/opencode.json": "[1]",
          ".gitignore": "node_modules\n",
          "node_modules/x/index.js": "no",
          "AGENTS.md": "Of the site.\n",
          "opencode.json": JSON.stringify({
            mcp: { servers: { docs: { type: "local", command: ["docs"], environment: { KEY: "hunter2" } } } },
          }),
        }),
      ]),
    )
    yield* Effect.promise(() => $`git init -q`.cwd(project).quiet())
    const transfer = yield* SessionTransfer.Service
    const put = (id: string, directory: string, parentID?: string) =>
      transfer.import({
        data: session(id, directory, parentID),
        location: { directory: AbsolutePath.make(directory) },
        updated: USED,
      })
    const parent = yield* put("ses_parent", project)
    yield* put("ses_child", path.join(project, "src"), "ses_parent")
    yield* put("ses_loose", scratch)
    yield* (yield* InstructionEntry.Service).put({
      sessionID: Session.ID.make("ses_parent"),
      key: InstructionEntry.Key.make("conversation"),
      value: "In French",
    })
    yield* (yield* Project.Service).update({ projectID: parent.projectID, name: "My site", icon: { color: "cyan" } })
    yield* (yield* PermissionSaved.Service).add({
      projectID: parent.projectID,
      action: "bash",
      resources: ["git status"],
    })
    yield* (yield* EnvSecret.Service).set({
      name: EnvSecret.Name.make("DEPLOY_KEY"),
      value: "hunter2",
      scope: "project",
      projectID: parent.projectID,
    })
    yield* (yield* Database.Service).db
      .insert(AutomationTable)
      .values({
        id: Automation.ID.make("aut_daily"),
        project_id: parent.projectID,
        session_id: Session.ID.make("ses_parent"),
        directory: project,
        name: "Daily",
        trigger: { type: "every", every: "1 day" },
        tz: "UTC",
        action: { type: "shell", command: "echo hi" },
      })
      .run()
    return { project, projectID: parent.projectID }
  })

const exportAll = (input: Partial<Schemas.ExportInput> = {}) =>
  Effect.gen(function* () {
    const archive = yield* Archive.Service
    const { entries } = yield* archive.list(input.project)
    yield* archive.export({ entries: refs(entries), files: true, secrets: false, ...input })
    const job = yield* finished
    expect(job).toMatchObject({ status: "done", failed: [] })
    expect(job.done).toBe(job.total)
    return job
  })

describe("Archive", () => {
  it.live(
    "takes everything to another computer, and only once",
    () =>
      Effect.gen(function* () {
        const from = (yield* tmpdirScoped()).path
        const to = (yield* tmpdirScoped()).path
        const { file, projectID } = yield* Effect.gen(function* () {
          const { projectID } = yield* fill(from)
          const archive = yield* Archive.Service
          const everything = yield* archive.list()
          expect(names(everything.entries)).toEqual([
            "instructions:AGENTS.md",
            "session:ses_loose",
            `project:${projectID}`,
          ])
          expect(everything.entries.at(-1)).toMatchObject({ title: "My site", sessions: 1 })
          expect(names((yield* archive.list(projectID)).entries)).toEqual([
            "instructions:AGENTS.md",
            "server:docs",
            "session:ses_parent",
            "automation:aut_daily",
            "permission:bash git status",
            "secret:DEPLOY_KEY",
            "files:files",
          ])
          const job = yield* exportAll({ preferences: { appearance: { fontSize: 16 } } })
          // The .env file, and the config of a folder inside.
          expect(job.skipped).toBe(2)
          return { file: job.path!, projectID }
        }).pipe(Effect.provide(computer(from)))

        expect(path.dirname(file)).toBe(path.join(from, "home", "Downloads"))
        expect(yield* Effect.promise(async () => gunzipSync(await fs.readFile(file)).toString())).not.toContain(
          "hunter2",
        )
        // Nothing is read from the first computer any more.
        const copy = path.join(to, "copy.closecode")
        yield* Effect.promise(async () => {
          await fs.rename(file, copy)
          await fs.rm(path.join(from, "work"), { recursive: true })
        })

        yield* Effect.gen(function* () {
          const archive = yield* Archive.Service
          const opened = yield* archive.open({ path: copy })
          expect(opened.preferences).toEqual({ appearance: { fontSize: 16 } })
          expect(names(opened.entries)).toEqual(["instructions:AGENTS.md", "session:ses_loose"])
          expect(opened.projects).toHaveLength(1)
          const [project] = opened.projects
          expect(project).toMatchObject({
            name: "My site",
            known: false,
            target: path.join(to, "home", "CloseCode", "site"),
          })
          expect(new Set(project!.entries.map((entry) => entry.status))).toEqual(new Set(["new"]))
          expect(project!.entries.find((entry) => entry.kind === "files")).toMatchObject({ files: 6 })
          expect(yield* Effect.promise(() => fs.readdir(to))).not.toContain("home")

          const input = {
            path: copy,
            entries: refs(opened.entries),
            projects: [{ key: project!.key, target: project!.target, entries: refs(project!.entries) }],
          }
          yield* archive.import(input)
          const job = yield* finished
          expect(job).toMatchObject({ status: "done", failed: [], missing: ["docs"], skipped: 0 })

          const read = (name: string) => Effect.promise(() => fs.readFile(path.join(project!.target, name)))
          expect((yield* read("src/index.ts")).toString()).toBe("export {}\n")
          expect(new Uint8Array(yield* read("logo.png"))).toEqual(new Uint8Array([137, 80, 0, 255]))
          expect((yield* read("big.bin")).equals(Buffer.alloc(9_000_000, 7))).toBe(true)
          expect(yield* read("empty.txt")).toHaveLength(0)
          expect((yield* read("AGENTS.md")).toString()).toBe("Of the site.\n")
          expect(yield* Effect.promise(() => fs.readdir(project!.target))).not.toContain(".env")

          const sessions = yield* Session.Service
          const parent = yield* sessions.get(Session.ID.make("ses_parent"))
          expect(parent.location.directory).toBe(AbsolutePath.make(project!.target))
          expect(parent.time.updated.epochMilliseconds).toBe(USED)
          expect(parent.permissions).toEqual([{ action: "bash", resource: "rm *", effect: "deny" }])
          const child = yield* sessions.get(Session.ID.make("ses_child"))
          expect(child.parentID).toBe(parent.id)
          // The repository stays behind, and without it "src" would be another project.
          expect(child.location.directory).toBe(AbsolutePath.make(project!.target))
          const [message] = yield* sessions.messages({ sessionID: parent.id, order: "asc" })
          expect(message).toMatchObject({ type: "user", text: "Hello from ses_parent", files: [{ data: IMAGE }] })
          const loose = yield* sessions.get(Session.ID.make("ses_loose"))
          expect(loose.location.directory).toBe(AbsolutePath.make(path.join(to, "data", "scratch", SCRATCH)))
          expect(
            (yield* Effect.promise(() =>
              fs.readFile(path.join(loose.location.directory, "notes/idea.txt")),
            )).toString(),
          ).toBe("an idea")

          expect(yield* (yield* InstructionEntry.Service).list(parent.id)).toMatchObject([{ value: "In French" }])
          const [info] = (yield* (yield* Project.Service).list()).filter((item) => item.id === parent.projectID)
          expect(info).toMatchObject({ name: "My site", icon: { color: "cyan" } })
          expect(yield* (yield* PermissionSaved.Service).list({ projectID: parent.projectID })).toMatchObject([
            { action: "bash", resource: "git status" },
          ])
          expect(yield* (yield* Database.Service).db.select().from(AutomationTable).all()).toMatchObject([
            { id: "aut_daily", status: "paused", directory: project!.target, project_id: parent.projectID },
          ])

          // Again, over work done since: nothing is lost, and nothing comes twice.
          yield* Effect.promise(() => fs.writeFile(path.join(project!.target, "src/index.ts"), "mine\n"))
          const again = yield* archive.open({ path: copy })
          expect(again.projects[0]).toMatchObject({ known: true, target: project!.target })
          expect(
            [...again.entries, ...again.projects[0]!.entries].filter(
              (entry) => entry.status !== "same" && entry.kind !== "files",
            ),
          ).toEqual([])
          yield* archive.import(input)
          expect(yield* finished).toMatchObject({ status: "done", failed: [], skipped: 7 })
          expect((yield* read("src/index.ts")).toString()).toBe("mine\n")
          expect((yield* sessions.list()).data).toHaveLength(3)
        }).pipe(Effect.provide(computer(to)))
        expect(projectID).toBeDefined()
      }),
    60_000,
  )

  it.live(
    "exports only the sessions asked for, and keys only when asked",
    () =>
      Effect.gen(function* () {
        const base = (yield* tmpdirScoped()).path
        yield* Effect.gen(function* () {
          const { projectID } = yield* fill(base)
          const read = (file: string) =>
            Effect.promise(async () => (await Array.fromAsync(ArchiveFile.read(file))).map((record) => record.type))
          const one = yield* exportAll({ project: projectID, entries: [{ kind: "session", name: "ses_parent" }] })
          expect(yield* read(one.path!)).toEqual(["header", "session", "session", "end"])
          const loose = yield* exportAll({ entries: [{ kind: "session", name: "ses_loose" }] })
          expect(yield* read(loose.path!)).toEqual(["header", "session", "file", "end"])
          const bare = yield* exportAll({ entries: [{ kind: "project", name: projectID }], files: false })
          expect(yield* read(bare.path!)).not.toContain("file")
          const open = yield* exportAll({ project: projectID, secrets: true })
          expect(yield* read(open.path!)).toContain("secret")
          expect(open.skipped).toBe(0)
        }).pipe(Effect.provide(computer(base)))
      }),
    60_000,
  )

  it.live(
    "refuses what isn't a whole file, and what would leave its folder",
    () =>
      Effect.gen(function* () {
        const base = (yield* tmpdirScoped()).path
        yield* Effect.gen(function* () {
          const archive = yield* Archive.Service
          const file = path.join(base, "in.closecode")
          const pack = (records: unknown[]) =>
            Effect.promise(() =>
              fs.writeFile(file, gzipSync(records.map((record) => JSON.stringify(record) + "\n").join(""))),
            )
          const header = {
            type: "header",
            format: "closecode",
            version: 1,
            entries: [],
            projects: [{ key: "p", name: "p", directory: "/x/p", entries: [] }],
          }
          const reason = Effect.flip(archive.open({ path: file })).pipe(Effect.map((error) => error.reason))
          yield* Effect.promise(() => fs.writeFile(file, "hello"))
          expect(yield* reason).toBe("invalid")
          yield* pack([{ ...header, version: 2 }, { type: "end" }])
          expect(yield* reason).toBe("newer")
          yield* pack([header])
          expect(yield* reason).toBe("incomplete")

          const target = path.join(base, "target")
          const part = (name: string) => ({
            type: "file",
            in: "p",
            path: name,
            first: true,
            last: true,
            content: "eA==",
          })
          const bad = [
            "../out",
            "/out",
            "a/../../out",
            "C:/out",
            ".git/hooks/pre-commit",
            "GIT~1/config",
            "opencode.json",
          ]
          yield* pack([header, ...bad.map(part), part("fine.txt"), { type: "end" }])
          yield* archive.import({
            path: file,
            entries: [],
            projects: [{ key: "p", target, entries: [{ kind: "files", name: "files" }] }],
          })
          expect(yield* finished).toMatchObject({ status: "done", skipped: bad.length })
          expect(yield* Effect.promise(() => fs.readdir(target, { recursive: true }))).toEqual(["fine.txt"])
          expect(yield* Effect.promise(() => fs.readdir(base))).not.toContain("out")
        }).pipe(Effect.provide(computer(base)))
      }),
    60_000,
  )
})
