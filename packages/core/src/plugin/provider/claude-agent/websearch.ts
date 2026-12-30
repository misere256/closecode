export * as ClaudeWebSearchProvider from "./websearch.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Stream } from "effect"
import { WebSearchMcp } from "../../websearch/mcp.js"
import { ClaudeAccounts } from "./claude/accounts.js"
import type { ClaudeIO } from "./claude/io.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import { ClaudeWebSearch } from "./claude/websearch.js"
import { ClaudeProvider } from "./provider.js"

// Never made the default: users pick it in their config
export const register = Effect.fn("ClaudeWebSearchProvider.register")(function* (ctx: Context, io: ClaudeIO.Interface) {
  const state = { connected: (yield* ctx.integration.connection.active(ClaudeProvider.ID)) !== undefined }

  yield* ctx.websearch.transform((editor) => {
    if (!state.connected) return
    editor.add({ id: ClaudeProvider.ID, name: "Claude Agent", execute: (input) => search(ctx, io, input.query) })
  })

  yield* ctx.event.subscribe({ types: ["credential.switched"] }).pipe(
    Stream.filter((event) => String(event.data.integrationID) === ClaudeProvider.ID),
    Stream.runForEach(() =>
      Effect.gen(function* () {
        state.connected = (yield* ctx.integration.connection.active(ClaudeProvider.ID)) !== undefined
        yield* ctx.websearch.reload()
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
})

const search = Effect.fn("ClaudeWebSearchProvider.search")(function* (
  ctx: Context,
  io: ClaudeIO.Interface,
  query: string,
) {
  const executable = io.which()
  if (!executable) return yield* new WebSearchMcp.ToolError({ message: "Install Claude Code and run `claude auth login` first" })
  // Fork (see FORK.md): the active account, which can be signed in to a folder of its own.
  const connection = yield* ClaudeProvider.connection(ctx)
  // Chats move to the next account folder when a plan limit refuses them, and the search follows them there
  const last = yield* ctx.storage.get(ClaudeAccounts.LAST)
  const dirs = yield* ClaudeProvider.configDirs(ctx)
  const dir = dirs.some((dir) => dir === connection.CLAUDE_CONFIG_DIR) ? dirs.find((dir) => dir === last) : undefined
  return yield* ClaudeWebSearch.search({
    executable,
    io,
    connection: ClaudeQueryOptions.withoutDefaultFolder(
      dir ? { ...connection, CLAUDE_CONFIG_DIR: dir } : connection,
      io,
    ),
    query,
  }).pipe(
    // Fork: says why, and lets a random search move on to another provider (`failoverUntil` in `src/websearch.ts`).
    Effect.mapError((error) => {
      const cause = error.cause instanceof Error ? error.cause : error
      return new WebSearchMcp.ToolError({ message: cause.message })
    }),
  )
})
