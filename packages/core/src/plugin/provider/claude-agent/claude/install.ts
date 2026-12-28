export * as ClaudeInstall from "./install.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { Form } from "@opencode/schema/form"
import { Effect } from "effect"
import { ClaudeProvider } from "../provider.js"
import type { ClaudeIO } from "./io.js"
import type { ClaudeStatus } from "./status.js"

// Fork (see FORK.md): both Claude sign-ins run through the `claude` binary, so on a computer without it they first ask
// to install it, with Anthropic's own installer. The desktop app draws this field as a page of its own (`steps/claude.rs`).
export const FIELD = "installClaudeCode"

/** What a sign-in asks before it starts: nothing once Claude Code is installed. */
export const form = (io: ClaudeIO.Interface): Form.Fields | undefined =>
  io.which()
    ? undefined
    : [
        {
          key: FIELD,
          type: "boolean",
          title: "Install Claude Code",
          description:
            "Claude accounts sign in through Claude Code, Anthropic's own tool, which is not installed on this computer. This downloads and runs its official installer.",
          default: true,
        },
      ]

/** The `claude` binary, installed first when the user asked for it in `form`. */
export const ensure = Effect.fn("ClaudeInstall.ensure")(function* (
  ctx: Context,
  status: ClaudeStatus.Interface,
  io: ClaudeIO.Interface,
  answer: Form.Answer,
) {
  const found = io.which()
  if (found) return found
  if (answer[FIELD] !== true)
    return yield* Effect.fail(
      new Error("Claude Code is not installed. Install it (https://code.claude.com/docs/en/setup), then try again."),
    )
  yield* Effect.logInfo("Claude Code install started")
  yield* Effect.tryPromise({
    try: () => io.install(),
    catch: (cause) =>
      new Error(`Claude Code could not be installed: ${cause instanceof Error ? cause.message : String(cause)}`),
  })
  const executable = io.which()
  if (!executable)
    return yield* Effect.fail(new Error("Claude Code could not be installed: its installer left no `claude` command."))
  yield* Effect.logInfo("Claude Code installed", { executable })
  // The sign-ins stop asking to install it.
  yield* ctx.integration.reload()
  // An account saved before must not keep saying that Claude Code is missing if this sign-in stops here.
  if (yield* ctx.integration.connection.active(ClaudeProvider.ID)) yield* status.refresh()
  return executable
})
