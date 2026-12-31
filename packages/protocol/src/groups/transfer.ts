import { Archive } from "@opencode/schema/archive"
import { SessionExternal } from "@opencode/schema/session-external"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ConflictError, FileNotFoundError, InvalidRequestError } from "../errors.js"
import { PublicSessionInfo } from "./session.js"

// Fork (see FORK.md): take over the conversations Claude Code and Codex keep on the server's machine, and put the
// config, projects and sessions in a file or take them back from one. Those files are on the server's machine too.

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
  .add(
    HttpApiEndpoint.get("archive.list", "/api/experimental/archive", {
      query: Schema.Struct({ project: Schema.optional(Schema.String) }),
      success: Archive.List,
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.archive.list",
        summary: "List what can be exported",
        description:
          "Experimental: may change without compatibility guarantees. List the config items, sessions and other contents of a project or, without one, of the rest, with whole projects as entries.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("archive.export", "/api/experimental/archive/export", {
      payload: Archive.ExportInput,
      success: Archive.Job,
      error: [InvalidRequestError, ConflictError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.archive.export",
        summary: "Export to a file",
        description:
          "Experimental: may change without compatibility guarantees. Start writing the given entries to a new file. Connected accounts are never part of it, and keys only when asked.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("archive.open", "/api/experimental/archive/open", {
      payload: Archive.OpenInput,
      success: Archive.Opened,
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.archive.open",
        summary: "Read an exported file",
        description:
          "Experimental: may change without compatibility guarantees. Say what an exported file holds and what each entry would change, without writing anything.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("archive.import", "/api/experimental/archive/import", {
      payload: Archive.ImportInput,
      success: Archive.Job,
      error: [InvalidRequestError, ConflictError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.archive.import",
        summary: "Import a file",
        description:
          "Experimental: may change without compatibility guarantees. Start taking entries of an exported file. Files and sessions that exist already are kept; replaced config items are copied first.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("archive.job", "/api/experimental/archive/job", {
      success: Schema.Struct({ job: Schema.optional(Archive.Job) }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.archive.job",
        summary: "Get the export or import",
        description:
          "Experimental: may change without compatibility guarantees. Report the export or import under way, or the last one.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "transfer",
      description: "Experimental routes taking work in and out of the server.",
    }),
  )
