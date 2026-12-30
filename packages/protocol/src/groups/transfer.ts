import { SessionExternal } from "@opencode/schema/session-external"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ConflictError, FileNotFoundError } from "../errors.js"
import { PublicSessionInfo } from "./session.js"

// Fork (see FORK.md): take over the conversations Claude Code and Codex keep on the server's machine.

export const TransferGroup = HttpApiGroup.make("server.transfer")
  .add(
    HttpApiEndpoint.get("transfer.list", "/api/experimental/transfer", {
      success: Schema.Struct({ data: Schema.Array(SessionExternal.Entry) }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.transfer.list",
        summary: "List importable conversations",
        description:
          "Experimental: may change without compatibility guarantees. List the Claude Code and Codex conversations found on the server's machine, newest first, with the session each was already imported as.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("transfer.import", "/api/experimental/transfer/import", {
      payload: SessionExternal.ImportInput,
      success: Schema.Struct({ data: PublicSessionInfo }),
      error: [FileNotFoundError, ConflictError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.transfer.import",
        summary: "Import a conversation",
        description:
          "Experimental: may change without compatibility guarantees. Import one Claude Code or Codex conversation as a session, with its messages and tool calls, in the folder given or else the one it worked in. Importing it again returns the same session.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "transfer",
      description: "Experimental routes importing conversations from other agents.",
    }),
  )
