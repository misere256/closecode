import { SessionExternal } from "@opencode/core/session/external"
import { ConflictError, FileNotFoundError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

// Fork (see FORK.md): conversations taken over from Claude Code and Codex.
export const TransferHandler = HttpApiBuilder.group(Api, "server.transfer", (handlers) =>
  Effect.gen(function* () {
    const external = yield* SessionExternal.Service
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
                  new FileNotFoundError({ path: error.id, message: `Conversation not found: ${error.source} ${error.id}` }),
              ),
              Effect.catchTag(
                "SessionExternal.DirectoryNotFoundError",
                (error) => new FileNotFoundError({ path: error.directory, message: `Folder not found: ${error.directory}` }),
              ),
              Effect.catchTag(
                ["SessionTransfer.ImportConflictError", "SessionTransfer.MessageConflictError"],
                (error) => new ConflictError({ message: `Session already exists: ${error.sessionID}`, resource: error.sessionID }),
              ),
            ),
          }
        }),
      )
  }),
)
