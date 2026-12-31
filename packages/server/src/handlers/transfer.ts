import { Archive } from "@opencode/core/archive"
import { SessionExternal } from "@opencode/core/session/external"
import { ConflictError, FileNotFoundError, InvalidRequestError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

// Fork (see FORK.md): conversations taken over from Claude Code and Codex, and exported files.
export const TransferHandler = HttpApiBuilder.group(Api, "server.transfer", (handlers) =>
  Effect.gen(function* () {
    const external = yield* SessionExternal.Service
    const archive = yield* Archive.Service
    const invalid = (error: Archive.FileError | Archive.ProjectNotFoundError) =>
      error._tag === "Archive.FileError"
        ? new InvalidRequestError({ message: error.reason, kind: "file" })
        : new InvalidRequestError({ message: `Project not found: ${error.id}` })
    const refused = (error: Archive.FileError | Archive.ProjectNotFoundError | Archive.BusyError) =>
      error._tag === "Archive.BusyError"
        ? new ConflictError({ message: "An export or import is already running" })
        : invalid(error)
    return handlers
      .handle(
        "transfer.list",
        Effect.fn("server.transfer.list")(function* () {
          return { data: yield* external.list() }
        }),
      )
      .handle(
        "transfer.import",
        Effect.fn("server.transfer.import")(function* (ctx) {
          return {
            data: yield* external.import(ctx.payload).pipe(
              Effect.catchTag(
                "SessionExternal.NotFoundError",
                (error) =>
                  new FileNotFoundError({
                    path: error.id,
                    message: `Conversation not found: ${error.source} ${error.id}`,
                  }),
              ),
              Effect.catchTag(
                "SessionExternal.DirectoryNotFoundError",
                (error) =>
                  new FileNotFoundError({ path: error.directory, message: `Folder not found: ${error.directory}` }),
              ),
              Effect.catchTag(
                ["SessionTransfer.ImportConflictError", "SessionTransfer.MessageConflictError"],
                (error) =>
                  new ConflictError({
                    message: `Session already exists: ${error.sessionID}`,
                    resource: error.sessionID,
                  }),
              ),
            ),
          }
        }),
      )
      .handle("archive.list", (ctx) => archive.list(ctx.query.project).pipe(Effect.mapError(invalid)))
      .handle("archive.export", (ctx) => archive.export(ctx.payload).pipe(Effect.mapError(refused)))
      .handle("archive.open", (ctx) => archive.open(ctx.payload).pipe(Effect.mapError(invalid)))
      .handle("archive.import", (ctx) => archive.import(ctx.payload).pipe(Effect.mapError(refused)))
      .handle("archive.job", () => Effect.map(archive.job(), (job) => ({ job })))
  }),
)
