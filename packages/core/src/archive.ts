export * as Archive from "./archive.js"

// Fork (see FORK.md): Settings › Import and export. Puts in one file the config, whole projects with their sessions and
// files, or some of these, and takes such a file back. Everything but the connected accounts can go in it: keys only when
// asked. An import adds: it replaces config items after keeping a copy, and never a file or a session that is here.

import { Archive as Schemas } from "@opencode/schema/archive"
import { Automation } from "@opencode/schema/automation"
import { EnvSecret as EnvSecretSchema } from "@opencode/schema/env-secret"
import { SessionTransfer as TransferSchema } from "@opencode/schema/session-transfer"
import { eq } from "drizzle-orm"
import { Context, Effect, Layer, Schema, Scope } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { mkdir, readdir, stat } from "node:fs/promises"
import path from "node:path"
import { ArchiveFile } from "./archive/file.js"
import { ArchiveFolder } from "./archive/folder.js"
import { AutomationTable } from "./automation/sql.js"
import type { Customize } from "./customize.js"
import { CustomizeTransfer } from "./customize/transfer.js"
import { Database } from "./database/database.js"
import { EnvSecret } from "./env-secret.js"
import { EnvSecretTable } from "./env-secret/sql.js"
import { MemoryNotes } from "./memory-notes.js"
import { PermissionSaved } from "./permission/saved.js"
import { Project } from "./project.js"
import { AbsolutePath } from "./schema.js"
import { Session } from "./session.js"
import { InstructionEntry } from "./session/instruction-entry.js"
import { SessionTable } from "./session/sql.js"
import { SessionTransfer } from "./session/transfer.js"

type Entry = Schemas.Entry
type Job = Schemas.Job
type Update = (change: (job: Job) => Partial<Job>) => void
type RecordOf<Type extends ArchiveFile.Record["type"]> = Extract<ArchiveFile.Record, { type: Type }>

/** The file or folder can't be used, for `reason`: `invalid`, `newer`, `incomplete`, `no-file`, `no-folder`, or what the system said. */
export class FileError extends Schema.TaggedError<FileError>()("Archive.FileError", { reason: Schema.String }) {}
export class BusyError extends Schema.TaggedError<BusyError>()("Archive.BusyError", {}) {}
export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()("Archive.ProjectNotFoundError", {
  id: Schema.String,
}) {}

export interface Interface {
  /** What a project holds or, without one, everything else: whole projects are entries of it. */
  readonly list: (project?: string) => Effect.Effect<Schemas.List, FileError | ProjectNotFoundError>
  readonly export: (input: Schemas.ExportInput) => Effect.Effect<Job, FileError | BusyError | ProjectNotFoundError>
  /** Reads what a file holds and compares it with what is here, without writing anything. */
  readonly open: (input: Schemas.OpenInput) => Effect.Effect<Schemas.Opened, FileError>
  readonly import: (input: Schemas.ImportInput) => Effect.Effect<Job, FileError | BusyError>
  readonly job: () => Effect.Effect<Job | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Archive") {}

/** What an automation needs to start again elsewhere; what it did stays behind. */
const AutomationRow = Schema.Struct({
  id: Automation.ID,
  session_id: Schema.NullOr(Schema.String),
  name: Schema.String,
  trigger: Automation.Trigger,
  tz: Schema.String,
  action: Automation.Action,
  expires_at: Schema.NullOr(Schema.Number),
  run_count: Schema.Number,
  timeout: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.Json),
})

const encodeSession = Schema.encodeUnknownSync(TransferSchema.Data)
const decodeSession = Schema.decodeUnknownSync(TransferSchema.Data)
const encodeAutomation = Schema.encodeUnknownSync(AutomationRow)
const decodeAutomation = Schema.decodeUnknownSync(AutomationRow)
const decodeSecret = Schema.decodeUnknownSync(EnvSecretSchema.SetInput)
const uuid = Schema.is(Schema.String.check(Schema.isUUID(4)))

const FILES = { kind: "files", name: "files" } as const
const STARTUP = { kind: "startup", name: "startup" } as const

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const global = yield* Global.Service
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const transfer = yield* SessionTransfer.Service
    const instructions = yield* InstructionEntry.Service
    const permissions = yield* PermissionSaved.Service
    const secrets = yield* EnvSecret.Service
    const scope = yield* Scope.Scope
    const scratchRoot = path.join(global.data, "scratch")
    const backups = path.join(global.data, "backups")
    let job: Job | undefined

    // ---- What is here ----

    const rootsOf = (project?: string): Customize.Roots => ({
      global: global.config,
      project,
      memory: {
        global: MemoryNotes.general(global.data),
        project: project
          ? MemoryNotes.project({ data: global.data, home: global.home, canonical: project })
          : undefined,
      },
    })

    /** The user's projects. The home folder is where sessions without one start: it isn't one of its own. */
    const listProjects = Effect.fnUntraced(function* () {
      const all = yield* projects.list({ archived: true })
      return all.filter((item) => item.id !== Project.ID.global && folderKey(item.canonical) !== folderKey(global.home))
    })

    const find = Effect.fnUntraced(function* (all: Project.Info[], id: string) {
      const project = all.find((item) => item.id === id)
      if (!project) return yield* new ProjectNotFoundError({ id })
      return project
    })

    /** Every session with the one the user knows it by: itself, or the one that started it. */
    const listSessions = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select({
          id: SessionTable.id,
          parent: SessionTable.parent_id,
          project: SessionTable.project_id,
          directory: SessionTable.directory,
          title: SessionTable.title,
          updated: SessionTable.time_updated,
        })
        .from(SessionTable)
        .all()
        .pipe(Effect.orDie)
      return withRoots(rows)
    })
    type Row = Effect.Success<ReturnType<typeof listSessions>>[number]

    /** What a part of the export holds besides its config items: a project or, without one, the rest. */
    const contents = Effect.fnUntraced(function* (project: Project.Info | undefined, all: Project.Info[], rows: Row[]) {
      const known = new Set<string>(all.map((item) => item.id))
      const own = (id: string) => (project ? id === project.id : !known.has(id))
      const held = rows.filter((row) => own(row.root.project))
      const automations = (yield* db.select().from(AutomationTable).all().pipe(Effect.orDie)).filter(
        (row) => row.status !== "done" && own(row.project_id),
      )
      const saved = project ? yield* permissions.list({ projectID: project.id }) : []
      const stored = (yield* db.select().from(EnvSecretTable).all().pipe(Effect.orDie)).filter((row) =>
        project ? row.project_id === project.id : row.scope === "global",
      )
      const start = project?.commands?.start
      const entries: Entry[] = [
        ...held
          .filter((row) => row.root.id === row.id)
          .toSorted((a, b) => b.updated - a.updated)
          .map((row) =>
            entry("session", row.id, {
              title: row.title ?? undefined,
              updated: row.updated,
              sessions: held.filter((other) => other.root.id === row.id).length - 1,
            }),
          ),
        ...automations.map((row) =>
          entry("automation", row.id, {
            title: row.name,
            detail: row.action.type === "shell" ? row.action.command : "",
            runs: row.action.type !== "prompt",
          }),
        ),
        ...saved.map((row) => entry("permission", permissionName(row))),
        ...stored.map((row) => entry("secret", row.name, { secrets: true })),
        ...(start ? [entry(STARTUP.kind, STARTUP.name, { detail: start, runs: true })] : []),
      ]
      return { held, automations, saved, stored, start, entries }
    })

    const secretsOf = (projectID: Project.ID | undefined) =>
      db
        .select({ name: EnvSecretTable.name })
        .from(EnvSecretTable)
        .where(projectID ? eq(EnvSecretTable.project_id, projectID) : eq(EnvSecretTable.scope, "global"))
        .all()
        .pipe(Effect.orDie)

    const downloads = Effect.promise(async () => {
      const folder = path.join(global.home, "Downloads")
      return (await isDirectory(folder)) ? folder : global.home
    })

    /** The folder of the server's own a session without a project works in. */
    const scratchOf = (directory: string) => {
      const name = path.relative(scratchRoot, directory).split(path.sep)[0]!
      return uuid(name) ? name : undefined
    }

    const list = Effect.fn("Archive.list")(function* (id?: string) {
      const all = yield* listProjects()
      const rows = yield* listSessions()
      const project = id === undefined ? undefined : yield* find(all, id)
      const own = yield* contents(project, all, rows)
      const items = yield* attempt(() =>
        CustomizeTransfer.list(rootsOf(project?.canonical), project ? "project" : "global"),
      )
      const folder = yield* downloads
      if (project) {
        const found = yield* attempt(async () =>
          (await isDirectory(project.canonical))
            ? ArchiveFolder.list(project.canonical, { secrets: true, config: true })
            : { files: [], skipped: 0 },
        )
        return { folder, entries: [...items, ...own.entries, ...filesEntry(found.files)] }
      }
      const whole = all
        .map((item) => ({
          item,
          count: rows.filter((row) => row.root.id === row.id && row.project === item.id).length,
        }))
        // One removed from the lists only shows while it has sessions.
        .filter(({ item, count }) => !item.time.archived || count > 0)
      return {
        folder,
        entries: [
          ...items,
          ...own.entries,
          ...whole.map(({ item, count }) =>
            entry("project", item.id, { title: nameOf(item), detail: item.canonical, sessions: count }),
          ),
        ],
      }
    })

    // ---- The job under way ----

    const start = Effect.fnUntraced(function* (
      type: Job["type"],
      total: number,
      run: (update: Update) => Effect.Effect<void, FileError>,
    ) {
      if (job?.status === "running") return yield* new BusyError()
      const id = crypto.randomUUID()
      const begun: Job = {
        id,
        type,
        status: "running",
        done: 0,
        total,
        failed: [],
        missing: [],
        skipped: 0,
        backups: [],
      }
      job = begun
      const update: Update = (change) => {
        if (job?.id === id) job = { ...job, ...change(job) }
      }
      yield* run(update).pipe(
        Effect.matchCause({
          onSuccess: () => update(() => ({ status: "done" })),
          onFailure: (cause) => {
            const reason = cause.reasons.flatMap((item) =>
              item._tag === "Fail" ? [item.error.reason] : item._tag === "Die" ? [message(item.defect)] : [],
            )[0]
            update(() => ({ status: "failed", error: reason ?? "interrupted" }))
          },
        }),
        Effect.forkIn(scope),
      )
      return begun
    })

    // ---- Export ----

    /** What goes in the file for one project or, without one, for the rest. */
    const planPart = Effect.fnUntraced(function* (
      project: Project.Info | undefined,
      wanted: (item: Schemas.Ref) => boolean,
      withSecrets: boolean,
      all: Project.Info[],
      rows: Row[],
    ) {
      const own = yield* contents(project, all, rows)
      const picked = own.entries.filter((item) => wanted(item) && (item.kind !== "secret" || withSecrets))
      const chosen = new Set(picked.map(refKey))
      const held = parentsFirst(own.held.filter((row) => chosen.has(refKey({ kind: "session", name: row.root.id }))))
      // A session without a project keeps what it makes in a folder of its own, which means nothing without it.
      const folders = project
        ? wanted(FILES)
          ? [{ root: project.canonical, scratch: undefined }]
          : []
        : [...new Set(held.flatMap((row) => scratchOf(row.directory) ?? []))].map((scratch) => ({
            root: path.join(scratchRoot, scratch),
            scratch,
          }))
      const listed = yield* Effect.forEach(folders, (folder) =>
        attempt(async () => {
          if (!(await isDirectory(folder.root))) return { files: [], skipped: 0 }
          const found = await ArchiveFolder.list(folder.root, { secrets: withSecrets, config: project !== undefined })
          return { files: found.files.map((file) => ({ ...folder, file })), skipped: found.skipped }
        }),
      )
      return {
        project,
        wanted,
        own,
        picked,
        chosen,
        held,
        files: listed.flatMap((item) => item.files),
        skipped: listed.reduce((total, item) => total + item.skipped, 0),
      }
    })
    type Plan = Effect.Success<ReturnType<typeof planPart>>

    const headerOf = (plan: Plan[], preferences: Schemas.ExportInput["preferences"]): ArchiveFile.Header => ({
      type: "header",
      format: ArchiveFile.FORMAT,
      version: ArchiveFile.VERSION,
      created: new Date().toISOString(),
      preferences,
      entries: plan.flatMap((part) => (part.project ? [] : part.picked)),
      projects: plan.flatMap((part) =>
        part.project
          ? [
              {
                key: part.project.id,
                name: nameOf(part.project),
                directory: part.project.canonical,
                label: part.project.name,
                color: part.project.icon?.color,
                icon: part.project.icon?.override,
                entries: [...part.picked, ...filesEntry(part.files.map((item) => item.file))],
              },
            ]
          : [],
      ),
    })

    const writePart = Effect.fnUntraced(function* (part: Plan, writer: ArchiveFile.Writer, update: Update) {
      const canonical = part.project?.canonical
      const owner = { in: part.project?.id }
      const has = (kind: Schemas.Kind, name: string) => part.chosen.has(refKey({ kind, name }))
      const write = (record: ArchiveFile.Record) => attempt(() => writer.write(record))
      const step = () => update((job) => ({ done: job.done + 1 }))

      if (part.own.start && has(STARTUP.kind, STARTUP.name))
        yield* write({ type: "startup", ...owner, command: part.own.start })
      for (const row of part.own.saved)
        if (has("permission", permissionName(row)))
          yield* write({ type: "permission", ...owner, action: row.action, resource: row.resource })
      for (const row of part.own.stored)
        if (has("secret", row.name)) yield* write({ type: "secret", ...owner, name: row.name, value: row.value })

      const writeFiles = Effect.gen(function* () {
        for (const { root, scratch, file } of part.files) {
          yield* attempt(async () => {
            for await (const chunk of ArchiveFolder.chunks(path.join(root, file.path)))
              await writer.write({
                type: "file",
                ...owner,
                scratch,
                path: file.path,
                executable: file.executable || undefined,
                ...chunk,
              })
          })
          step()
        }
      })
      const writeSessions = Effect.gen(function* () {
        for (const row of part.held) {
          const data = yield* transfer.export({ sessionID: row.id }).pipe(Effect.result)
          if (data._tag === "Failure")
            update((job) => ({
              failed: [...job.failed, { name: row.title ?? row.id, error: message(data.failure) }],
            }))
          else
            yield* write({
              type: "session",
              ...owner,
              root: row.root.id,
              scratch: scratchOf(row.directory),
              folder: inside(canonical, row.directory),
              data: encodeSession(
                // Its parent is gone: here it stands on its own, and an import would look for it.
                row.root.id === row.id
                  ? { ...data.success, info: { ...data.success.info, parentID: undefined } }
                  : data.success,
              ),
              instructions: (yield* instructions.list(row.id)).map(({ key, value }) => ({ key, value })),
            })
          step()
        }
      })
      // A session starts in a folder of its project, which has to be there first; the folder of one without a project
      // only comes with it.
      yield* part.project ? Effect.andThen(writeFiles, writeSessions) : Effect.andThen(writeSessions, writeFiles)

      for (const row of part.own.automations)
        if (has("automation", row.id))
          yield* write({
            type: "automation",
            ...owner,
            folder: inside(canonical, row.directory),
            row: encodeAutomation(row),
          })
    })

    const exported = Effect.fn("Archive.export")(function* (input: Schemas.ExportInput) {
      const all = yield* listProjects()
      const rows = yield* listSessions()
      const single = input.project === undefined ? undefined : yield* find(all, input.project)
      const refs = new Set(input.entries.map(refKey))
      const asked = (item: Schemas.Ref) => refs.has(refKey(item))
      const parts = single
        ? [{ project: single, wanted: asked }]
        : [
            { project: undefined, wanted: asked },
            ...all
              .filter((item) => asked({ kind: "project", name: item.id }))
              .map((item) => ({
                project: item,
                wanted: (ref: Schemas.Ref) => ref.kind !== "files" || input.files,
              })),
          ]
      const folder = input.folder ?? (yield* downloads)
      if (!(yield* Effect.promise(() => isDirectory(folder)))) return yield* new FileError({ reason: "no-folder" })
      const file = yield* attempt(() => freeName(folder, single && nameOf(single)))

      return yield* start("export", 0, (update) =>
        Effect.gen(function* () {
          const plan = yield* Effect.forEach(parts, (part) =>
            planPart(part.project, part.wanted, input.secrets, all, rows),
          )
          update(() => ({
            skipped: plan.reduce((total, part) => total + part.skipped, 0),
            total: plan.reduce((total, part) => total + part.held.length + part.files.length, 0),
          }))
          const writer = ArchiveFile.writer(file)
          yield* Effect.gen(function* () {
            yield* attempt(() => writer.write(headerOf(plan, input.preferences)))
            // Config items first: what a file holds is known without reading all of it.
            for (const part of plan)
              yield* attempt(async () => {
                const area = part.project ? "project" : "global"
                const items = await CustomizeTransfer.exported(rootsOf(part.project?.canonical), {
                  scope: area,
                  secrets: input.secrets,
                })
                for (const item of items)
                  if (part.wanted(item)) await writer.write({ type: "item", in: part.project?.id, item })
              })
            for (const part of plan) yield* writePart(part, writer, update)
            yield* attempt(() => writer.close())
            update(() => ({ path: file }))
          }).pipe(Effect.onError(() => Effect.promise(() => writer.abort())))
        }),
      )
    })

    // ---- Import ----

    /** A file's header and config items, which come first. */
    const head = (file: string) =>
      attempt(async () => {
        if (!(await stat(file).catch(() => undefined))?.isFile()) throw new Error("no-file")
        let header: ArchiveFile.Header | undefined
        const items: { in?: string | undefined; item: CustomizeTransfer.Item }[] = []
        for await (const record of ArchiveFile.read(file)) {
          if (record.type === "header") header = record
          else if (record.type === "item") items.push(record)
          else break
        }
        if (!header) throw new Error("invalid")
        return { header, items }
      })

    /** Where a project goes until the user says: the same folder, the project with that name, or a new folder. */
    const propose = (project: ArchiveFile.Header["projects"][number], all: Project.Info[]) => {
      const known = all.filter((item) => !item.time.archived)
      const same = project.directory && known.find((item) => folderKey(item.canonical) === folderKey(project.directory))
      if (same) return same.canonical
      const base = project.directory.split(/[\\/]/).findLast((part) => part) ?? project.name
      const named = known.filter((item) => path.basename(item.canonical).toLowerCase() === base.toLowerCase())
      if (named.length === 1) return named[0]!.canonical
      const name = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").replace(/^\.+|[. ]+$/g, "") || "project"
      return path.join(global.home, "CloseCode", name)
    }

    /** What the entries of a file would change here, in `project` when they are one's and it is known. */
    const compare = Effect.fnUntraced(function* (entries: readonly Entry[], project: Project.Info | undefined) {
      const held = yield* db.select({ id: SessionTable.id }).from(SessionTable).all().pipe(Effect.orDie)
      const automations = yield* db.select({ id: AutomationTable.id }).from(AutomationTable).all().pipe(Effect.orDie)
      const saved = project ? yield* permissions.list({ projectID: project.id }) : []
      const here = new Set([
        ...held.map((row) => refKey({ kind: "session", name: row.id })),
        ...automations.map((row) => refKey({ kind: "automation", name: row.id })),
        ...saved.map((row) => refKey({ kind: "permission", name: permissionName(row) })),
        ...(yield* secretsOf(project?.id)).map((row) => refKey({ kind: "secret", name: row.name })),
      ])
      const command = project?.commands?.start
      return entries.map((item): Entry => {
        const status =
          item.kind === "startup" && command
            ? command === item.detail
              ? "same"
              : "different"
            : here.has(refKey(item))
              ? "same"
              : "new"
        return { ...item, secrets: false, status }
      })
    })

    const opened = Effect.fn("Archive.open")(function* (input: Schemas.OpenInput) {
      const { header, items } = yield* head(input.path)
      const all = yield* listProjects()
      const compareItems = (key: string | undefined, directory: string | undefined) =>
        attempt(() =>
          CustomizeTransfer.imported(
            rootsOf(directory),
            {
              scope: directory === undefined ? "global" : "project",
              items: items.filter((item) => item.in === key).map((item) => item.item),
              apply: false,
            },
            backups,
          ),
        ).pipe(Effect.map((result) => result.entries))
      const found = yield* Effect.forEach(
        header.projects,
        Effect.fnUntraced(function* (project) {
          const target = input.targets?.[project.key] ?? propose(project, all)
          if (!path.isAbsolute(target)) return yield* new FileError({ reason: "no-folder" })
          const known = all.find((item) => folderKey(item.canonical) === folderKey(target))
          return {
            key: project.key,
            name: project.name,
            source: project.directory,
            target,
            known: known !== undefined && !known.time.archived,
            entries: [...(yield* compareItems(project.key, target)), ...(yield* compare(project.entries, known))],
          }
        }),
      )
      return {
        created: header.created,
        preferences: header.preferences,
        entries: [...(yield* compareItems(undefined, undefined)), ...(yield* compare(header.entries, undefined))],
        projects: found,
      }
    })

    /**
     * A session keeps working where it did inside the project, when that folder is here too and still part of it: without
     * a repository, which isn't in the file, a folder inside another is a project of its own.
     */
    const subfolder = Effect.fnUntraced(function* (
      project: { readonly id: Project.ID; readonly directory: string },
      folder: string,
    ) {
      if (!folder || !ArchiveFolder.isAllowed(folder)) return project.directory
      const directory = path.join(project.directory, folder)
      if (!(yield* Effect.promise(() => isDirectory(directory)))) return project.directory
      const found = yield* projects.resolve(AbsolutePath.make(directory), { persist: false })
      return found.id === project.id ? directory : project.directory
    })

    const importSession = Effect.fnUntraced(function* (record: RecordOf<"session">, directory: string) {
      const data = yield* Effect.try({
        try: () => decodeSession(record.data),
        catch: () => ({ name: record.root, error: "invalid" }),
      })
      // What it was allowed to do elsewhere is asked again here: only its limits come with it.
      const permissions = data.info.permissions?.filter((rule) => rule.effect !== "allow")
      const session = yield* transfer
        .import({
          data: { ...data, info: { ...data.info, permissions } },
          location: { directory: AbsolutePath.make(directory) },
          updated: data.info.time.updated.epochMilliseconds,
        })
        .pipe(
          // Here already: it stays as it is.
          Effect.catchTag("SessionTransfer.ImportConflictError", () => Effect.succeed(undefined)),
          Effect.mapError((error) => ({ name: data.info.title ?? data.info.id, error: message(error) })),
        )
      if (!session) return
      for (const item of record.instructions) {
        const key = Schema.decodeUnknownOption(InstructionEntry.Key)(item.key)
        if (key._tag === "Some")
          yield* instructions.put({ sessionID: session.id, key: key.value, value: item.value }).pipe(Effect.ignore)
      }
    })

    const importAutomation = Effect.fnUntraced(function* (
      record: RecordOf<"automation">,
      row: typeof AutomationRow.Type,
      project: { readonly id: Project.ID; readonly directory: string } | undefined,
    ) {
      const owner =
        row.session_id === null
          ? undefined
          : yield* sessions
              .get(Session.ID.make(row.session_id))
              .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)))
      const directory = project ? yield* subfolder(project, record.folder) : (owner?.location.directory ?? global.home)
      yield* db
        .insert(AutomationTable)
        .values({
          ...row,
          session_id: owner?.id ?? null,
          project_id: project?.id ?? owner?.projectID ?? (yield* projects.resolve(AbsolutePath.make(directory))).id,
          directory,
          // It works on its own: the user starts it, once they have looked at it here.
          status: "paused",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
    })

    const imported = Effect.fn("Archive.import")(function* (input: Schemas.ImportInput) {
      const { header, items } = yield* head(input.path)
      if (input.projects.some((item) => !path.isAbsolute(item.target)))
        return yield* new FileError({ reason: "no-folder" })
      const parts = [
        { key: undefined, target: undefined, refs: new Set(input.entries.map(refKey)), entries: header.entries },
        ...input.projects.map((item) => ({
          key: item.key,
          target: item.target,
          refs: new Set(item.entries.map(refKey)),
          entries: header.projects.find((project) => project.key === item.key)?.entries ?? [],
        })),
      ]
      const total = parts
        .flatMap((part) => part.entries.filter((item) => part.refs.has(refKey(item))))
        .reduce(
          (sum, item) =>
            sum + (item.kind === "session" ? 1 + (item.sessions ?? 0) : item.kind === "files" ? (item.files ?? 0) : 1),
          0,
        )
      return yield* start("import", total, (update) => runImport(input.path, header, items, parts, update))
    })

    const runImport = Effect.fnUntraced(function* (
      file: string,
      header: ArchiveFile.Header,
      items: { readonly in?: string | undefined; readonly item: CustomizeTransfer.Item }[],
      parts: { readonly key: string | undefined; readonly target: string | undefined; readonly refs: Set<string> }[],
      update: Update,
    ) {
      const step = () => update((job) => ({ done: Math.min(job.total, job.done + 1) }))
      const failed = (name: string, error: string) => update((job) => ({ failed: [...job.failed, { name, error }] }))

      for (const { key, target, refs } of parts) {
        if (target !== undefined) yield* attempt(() => mkdir(target, { recursive: true }))
        const picked = items.filter((item) => item.in === key && refs.has(refKey(item.item))).map((item) => item.item)
        if (picked.length === 0) continue
        const result = yield* attempt(() =>
          CustomizeTransfer.imported(
            rootsOf(target),
            { scope: target === undefined ? "global" : "project", items: picked, apply: true },
            backups,
          ),
        )
        for (const item of result.entries) if (item.status === "failed") failed(item.name, item.error ?? "invalid")
        const missing = result.entries.filter((item) => item.secrets && item.status !== "failed")
        update((job) => ({
          missing: [...job.missing, ...missing.map((item) => item.name)],
          backups: result.backup ? [...job.backups, result.backup] : job.backups,
        }))
      }

      const found = new Map<string, Project.ID>()
      /** The project in a part's folder; new here, it takes its name and icon from the file. */
      const projectOf = Effect.fnUntraced(function* (key: string, directory: string) {
        const resolved = found.get(key)
        if (resolved) return { id: resolved, directory }
        const before = new Set((yield* projects.list({ archived: true })).map((item) => item.id))
        const id = (yield* projects.resolve(AbsolutePath.make(directory))).id
        found.set(key, id)
        const meta = header.projects.find((item) => item.key === key)
        if (!before.has(id) && meta && (meta.label || meta.color || meta.icon))
          yield* projects
            .update({ projectID: id, name: meta.label, icon: { color: meta.color, override: meta.icon } })
            .pipe(Effect.ignore)
        return { id, directory }
      })

      const byKey = new Map(parts.map((part) => [part.key, part]))
      const unpacker = ArchiveFolder.unpacker()
      /** The folders of the sessions without a project taken so far: what comes for another one is left. */
      const scratches = new Set<string>()

      const unpack = Effect.fnUntraced(function* (record: RecordOf<"file">, target: string | undefined, all: boolean) {
        const own = record.scratch !== undefined && scratches.has(record.scratch)
        const directory = target ?? (own ? path.join(scratchRoot, record.scratch!) : undefined)
        if (directory === undefined || (target !== undefined && !all)) return
        if (record.last && target !== undefined) step()
        if (!ArchiveFolder.isAllowed(record.path) || (target !== undefined && ArchiveFolder.isConfig(record.path))) {
          if (record.first) update((job) => ({ skipped: job.skipped + 1 }))
          return
        }
        const written = yield* attempt(() => unpacker.write(directory, record)).pipe(Effect.result)
        if (written._tag === "Failure") {
          failed(record.path, written.failure.reason)
          yield* attempt(() => unpacker.close())
          return
        }
        if (written.success === "kept") update((job) => ({ skipped: job.skipped + 1 }))
      })

      const take = Effect.fnUntraced(function* (record: ArchiveFile.Record) {
        if (record.type === "header" || record.type === "item" || record.type === "end") return
        const part = byKey.get(record.in)
        if (!part) return
        const { target, refs } = part
        const has = (kind: Schemas.Kind, name: string) => refs.has(refKey({ kind, name }))
        const project =
          record.in !== undefined && target !== undefined && record.type !== "file"
            ? yield* projectOf(record.in, target)
            : undefined
        if (record.type === "file") return yield* unpack(record, target, refs.has(refKey(FILES)))
        if (record.type === "session") {
          if (!has("session", record.root)) return
          const scratch = !project && uuid(record.scratch) ? record.scratch : undefined
          if (scratch) scratches.add(scratch)
          const directory = project
            ? yield* subfolder(project, record.folder)
            : scratch
              ? path.join(scratchRoot, scratch)
              : global.home
          yield* attempt(() => mkdir(directory, { recursive: true }))
          yield* importSession(record, directory).pipe(
            Effect.catch((error) => Effect.sync(() => failed(error.name, error.error))),
          )
          return step()
        }
        if (record.type === "automation") {
          const row = yield* attempt(async () => decodeAutomation(record.row)).pipe(Effect.option)
          if (row._tag === "None") return failed("automation", "invalid")
          if (!has("automation", row.value.id)) return
          yield* importAutomation(record, row.value, project)
          return step()
        }
        if (record.type === "secret") {
          if (!has("secret", record.name)) return
          if (!(yield* secretsOf(project?.id)).some((row) => row.name === record.name)) {
            const set = yield* attempt(async () =>
              decodeSecret({
                name: record.name,
                value: record.value,
                ...(project ? { scope: "project", projectID: project.id } : { scope: "global" }),
              }),
            ).pipe(Effect.flatMap(secrets.set), Effect.result)
            if (set._tag === "Failure") failed(record.name, message(set.failure))
          }
          return step()
        }
        if (!project) return
        if (record.type === "startup") {
          if (!refs.has(refKey(STARTUP))) return
          yield* projects.update({ projectID: project.id, commands: { start: record.command } }).pipe(Effect.ignore)
          return step()
        }
        if (!has("permission", permissionName(record))) return
        yield* permissions.add({ projectID: project.id, action: record.action, resources: [record.resource] })
        step()
      })

      const records = ArchiveFile.read(file)
      yield* Effect.gen(function* () {
        while (true) {
          const next = yield* attempt(() => records.next())
          if (next.done) return
          yield* take(next.value)
        }
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            await unpacker.close().catch(() => undefined)
            await records.return(undefined).catch(() => undefined)
          }),
        ),
      )
      // A project with nothing but a config still joins the list.
      for (const { key, target } of parts) if (key !== undefined && target !== undefined) yield* projectOf(key, target)
      update((job) => ({ done: job.total }))
    })

    return Service.of({
      list,
      export: exported,
      open: opened,
      import: imported,
      job: () => Effect.sync(() => job),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    Database.node,
    Global.node,
    Project.node,
    Session.node,
    SessionTransfer.node,
    InstructionEntry.node,
    PermissionSaved.node,
    EnvSecret.node,
  ],
})

const refKey = (item: { readonly kind: string; readonly name: string }) => `${item.kind}:${item.name}`
const permissionName = (row: { readonly action: string; readonly resource: string }) => `${row.action} ${row.resource}`
const nameOf = (project: Project.Info) => project.name || path.basename(project.canonical)

function entry(kind: Schemas.Kind, name: string, more: Partial<Entry> = {}): Entry {
  return { kind, name, detail: "", runs: false, secrets: false, ...more }
}

function filesEntry(files: readonly ArchiveFolder.File[]) {
  if (files.length === 0) return []
  const bytes = files.reduce((total, file) => total + file.bytes, 0)
  return [entry(FILES.kind, FILES.name, { files: files.length, bytes })]
}

function message(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message
  if (typeof cause === "object" && cause !== null && "_tag" in cause) return String(cause._tag)
  return String(cause)
}

function attempt<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (cause) => new FileError({ reason: message(cause) }) })
}

function isDirectory(directory: string) {
  return stat(directory).then(
    (info) => info.isDirectory(),
    () => false,
  )
}

/** One folder, however it is written. */
function folderKey(directory: string) {
  const resolved = path.resolve(directory)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

type Linked = { readonly id: string; readonly parent: string | null }

function withRoots<R extends Linked>(rows: readonly R[]) {
  const byID = new Map<string, R>(rows.map((row) => [row.id, row]))
  const rootOf = (row: R) => {
    const seen = new Set<string>()
    let current = row
    while (current.parent && !seen.has(current.id)) {
      seen.add(current.id)
      const parent = byID.get(current.parent)
      if (!parent) break
      current = parent
    }
    return current
  }
  return rows.map((row) => ({ ...row, root: rootOf(row) }))
}

/** A session's own come after it: an import refuses one whose parent isn't there. */
function parentsFirst<R extends Linked>(rows: readonly R[]) {
  const byID = new Map<string, R>(rows.map((row) => [row.id, row]))
  const depth = (row: R, count = 0): number => {
    const parent = row.parent === null ? undefined : byID.get(row.parent)
    return parent && count < rows.length ? depth(parent, count + 1) : count
  }
  return rows.toSorted((a, b) => depth(a) - depth(b))
}

/** A folder of the project by its path from the root, or nothing for one outside it, such as a worktree. */
function inside(canonical: string | undefined, directory: string) {
  if (!canonical) return ""
  const relative = path.relative(canonical, directory)
  if (relative.startsWith("..") || path.isAbsolute(relative)) return ""
  return relative.split(path.sep).join("/")
}

async function freeName(folder: string, project?: string) {
  const now = new Date()
  const two = (value: number) => String(value).padStart(2, "0")
  const label = project?.replace(/[^\p{L}\p{N}.-]+/gu, "-").replace(/^[-.]+|[-.]+$/g, "")
  const base = ["closecode", label, now.getFullYear(), two(now.getMonth() + 1), two(now.getDate())]
    .filter(Boolean)
    .join("-")
  const taken = new Set((await readdir(folder)).map((name) => name.toLowerCase()))
  for (let count = 1; ; count++) {
    const name = `${base}${count > 1 ? ` (${count})` : ""}${ArchiveFile.EXTENSION}`.toLowerCase()
    if (!taken.has(name) && !taken.has(`${name}.partial`))
      return path.join(folder, `${base}${count > 1 ? ` (${count})` : ""}${ArchiveFile.EXTENSION}`)
  }
}
