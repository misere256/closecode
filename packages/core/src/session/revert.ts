export * as SessionRevert from "./revert.js"

import { and, asc, eq, gt, gte, inArray, or } from "drizzle-orm"
import { Effect } from "effect"
import type { RestoredFiles, RestoreTarget } from "@opencode/schema/session-revert"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { Instance } from "../instance/service.js"
import { RelativePath } from "../schema.js"
import { Snapshot } from "../snapshot.js"
import { SessionTeam } from "../team/roster.js"
import { SessionEvent } from "./event.js"
import { MessageNotFoundError } from "./error.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionHistory } from "./history.js"
import { SessionMessageTable, SessionTable } from "./sql.js"

interface BoundaryInput {
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
  readonly files?: boolean
}

export const stage = Effect.fn("SessionRevert.stage")(function* (input: {
  session: SessionSchema.Info
  messageID: SessionMessage.ID
  files?: boolean
  /** Runs after validating `messageID` and before capturing or restoring files. */
  beforeRestore?: Effect.Effect<void>
}) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service
  const bus = yield* Bus.Service

  return yield* Effect.gen(function* () {
    const teams = yield* SessionTeam.Service
    yield* teams.stop(input.session.id)
    const revertFiles = input.files !== false
    const next = yield* plan(database.db, {
      sessionID: input.session.id,
      messageID: input.messageID,
      files: revertFiles,
    })
    if (input.beforeRestore !== undefined) yield* input.beforeRestore
    const snapshot = yield* Snapshot.Service
    const original = revertFiles
      ? (input.session.revert?.snapshot ?? (yield* snapshot.capture()))
      : input.session.revert?.snapshot
    const restore = new Map<RelativePath, Snapshot.ID>()
    if (original) {
      for (const file of input.session.revert?.files ?? []) restore.set(RelativePath.make(file.file), original)
    }
    if (revertFiles) for (const [file, tree] of next) restore.set(file, tree)
    if (restore.size) yield* snapshot.restore({ files: restore })
    const files =
      revertFiles && original
        ? yield* snapshot.diff({
            from: original,
            to: (yield* snapshot.capture()) ?? original,
            paths: Array.from(next.keys()),
          })
        : []
    const revert = {
      messageID: input.messageID,
      snapshot: revertFiles ? original : undefined,
      files,
    } satisfies SessionSchema.Info["revert"]
    yield* bus.publish(SessionEvent.RevertEvent.Staged, {
      sessionID: input.session.id,
      revert,
    })
    return revert
  }).pipe(instances.provide(input.session))
})

/** Puts files back without touching the conversation. The result holds what undoes it. */
export const restoreFiles = Effect.fn("SessionRevert.restoreFiles")(function* (input: {
  session: SessionSchema.Info
  target: RestoreTarget
}) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service

  return yield* Effect.gen(function* () {
    const teams = yield* SessionTeam.Service
    yield* teams.stop(input.session.id)
    const target = input.target
    const next =
      "messageID" in target
        ? yield* plan(database.db, { sessionID: input.session.id, messageID: target.messageID })
        : new Map(target.files.map((file) => [file, target.snapshot]))
    if (!next.size) return { files: [] } satisfies RestoredFiles
    const snapshot = yield* Snapshot.Service
    const original = yield* snapshot.capture()
    yield* snapshot.restore({ files: next })
    if (!original) return { files: [] } satisfies RestoredFiles
    return {
      snapshot: original,
      files: yield* snapshot.diff({
        from: original,
        to: (yield* snapshot.capture()) ?? original,
        paths: Array.from(next.keys()),
      }),
    } satisfies RestoredFiles
  }).pipe(instances.provide(input.session))
})

export const clear = Effect.fn("SessionRevert.clear")(function* (session: SessionSchema.Info) {
  const instances = yield* Instance.Service
  const bus = yield* Bus.Service
  yield* Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    if (!session.revert) return
    const original = session.revert.snapshot
    if (original)
      yield* snapshot.restore({
        files: new Map((session.revert.files ?? []).map((file) => [RelativePath.make(file.file), original])),
      })
    yield* bus.publish(SessionEvent.RevertEvent.Cleared, {
      sessionID: session.id,
    })
  }).pipe(instances.provide(session))
})

export const commit = Effect.fn("SessionRevert.commit")(function* (bus: Bus.Interface, session: SessionSchema.Info) {
  if (!session.revert) return
  yield* bus.publish(SessionEvent.RevertEvent.Committed, {
    sessionID: session.id,
    to: session.revert.messageID,
  })
})

const plan = Effect.fn("SessionRevert.plan")(function* (db: Database.Interface["db"], input: BoundaryInput) {
  const boundary = yield* db
    .select({ seq: SessionMessageTable.seq, time: SessionMessageTable.time_created })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.messageID)))
    .get()
    .pipe(Effect.orDie)
  if (!boundary) return yield* new MessageNotFoundError(input)
  if (input.files === false) return new Map<RelativePath, Snapshot.ID>()
  const children = yield* db
    .select({ id: SessionTable.id, metadata: SessionTable.metadata })
    .from(SessionTable)
    .where(eq(SessionTable.parent_id, input.sessionID))
    .all()
    .pipe(Effect.orDie)
  const members = children.flatMap((child) =>
    SessionTeam.marker({ id: child.id, metadata: child.metadata ?? undefined }) ? [child.id] : [],
  )
  // Steps of the team's members count from the moment of the boundary, in the order everyone's steps started: the first
  // one that changed a file holds how it was before.
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.type, "assistant"),
        or(
          and(eq(SessionMessageTable.session_id, input.sessionID), gt(SessionMessageTable.seq, boundary.seq)),
          and(inArray(SessionMessageTable.session_id, members), gte(SessionMessageTable.time_created, boundary.time)),
        ),
      ),
    )
    .orderBy(asc(SessionMessageTable.time_created), asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const files = new Map<RelativePath, Snapshot.ID>()
  for (const row of rows) {
    const message = SessionHistory.decodeMessageRowSync(row)
    if (message.type !== "assistant" || !message.snapshot?.start) continue
    for (const file of message.snapshot.files ?? []) if (!files.has(file)) files.set(file, message.snapshot.start)
  }
  return files
})
