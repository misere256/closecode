export * as ClaudeIntegration from "./integration.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Stream, SubscriptionRef } from "effect"
import { IntegrationConnection } from "../../../integration/connection.js"
import { ProviderRefresh } from "../refresh.js"
import type { ClaudeIO } from "./claude/io.js"
import { ClaudeProbe } from "./claude/probe.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import type { ClaudeStatus } from "./claude/status.js"
import { ClaudeComputer } from "./computer.js"
import { ClaudeProvider } from "./provider.js"

export const register = Effect.fn("ClaudeIntegration.register")(function* (
  ctx: Context,
  status: ClaudeStatus.Interface,
  io: ClaudeIO.Interface,
  computer: ClaudeComputer.Interface,
) {
  yield* ctx.integration.transform((editor) => {
    editor.update(ClaudeProvider.ID, (integration) => {
      integration.name = "Claude Code"
    })
    // CloseCode (see FORK.md): Anthropic's API keys and Claude subscriptions are both "Claude" to the user; the
    // apps list this integration under Anthropic's.
    if (editor.get("anthropic"))
      editor.update("anthropic", (integration) => {
        integration.name = "Claude"
      })
    // Fork (see FORK.md): offered only while there is a session to reuse.
    if (!computer.found().signedIn) return
    editor.method.update({
      integrationID: ClaudeProvider.ID,
      method: {
        id: ClaudeComputer.SESSION_METHOD_ID,
        type: "external",
        label: "Claude Code (its current sign-in)",
      },
      // The session may have ended since: an account is saved only once Claude Code confirms it. The desktop app reads
      // "not signed in" in this message to offer the browser sign-in instead.
      verify: () =>
        Effect.gen(function* () {
          const executable = io.which()
          if (!executable) return yield* Effect.fail(new Error("Claude Code is not installed."))
          const connection = ClaudeQueryOptions.withoutDefaultFolder(yield* ClaudeProvider.settings(ctx), io)
          const account = yield* status.signIn(executable, connection)
          if (!account)
            return yield* Effect.fail(
              new Error(
                "Claude Code is not signed in on this computer. Sign in with your Claude subscription instead, or run `claude auth login` in a terminal.",
              ),
            )
          return account.email ? { label: `Claude Code · ${account.email}` } : {}
        }),
    })
  })

  yield* SubscriptionRef.changes(status.state).pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        if (state.type === "checking") return
        const connection = yield* ctx.integration.connection.active(ClaudeProvider.ID)
        if (!connection) return
        const found = problem(state)
        yield* ctx.integration.connection.status({ integrationID: ClaudeProvider.ID, connection, status: found })
        const key = IntegrationConnection.key(connection)
        const known = (yield* ctx.storage.get(ClaudeProvider.PROBLEM_KEY)) === key
        if (found && key && !known) yield* ctx.storage.set(ClaudeProvider.PROBLEM_KEY, key)
        if (!found && known) yield* ctx.storage.remove(ClaudeProvider.PROBLEM_KEY)
      }),
    ),
    Effect.forkScoped,
  )

  // Check again when the user connects. opencode keeps a problem per connection, so a new connection starts with
  // none, and the user may have just run `claude auth login`. Another project may have installed Claude Code for it, so
  // the sign-ins are described again too.
  yield* ProviderRefresh.onSwitch(ClaudeProvider.ID, Effect.andThen(status.refresh(), ctx.integration.reload()))
})

function problem(state: ClaudeStatus.State): IntegrationConnection.Status | undefined {
  if (state.type === "missing")
    return {
      status: "needs_auth",
      message: "Claude Code is not installed. Install it, then run `claude auth login`.",
      url: "https://code.claude.com/docs/en/setup",
    }
  // The message already says what went wrong with Claude Code.
  if (state.type === "failed") return { status: "needs_auth", message: state.message }
  if (state.type === "ready" && !ClaudeProbe.isLoggedIn(state.probe.account))
    return { status: "needs_auth", message: ClaudeProbe.loginMessage(state.configDir) }
  return undefined
}
