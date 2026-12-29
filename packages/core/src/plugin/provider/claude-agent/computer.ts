export * as ClaudeComputer from "./computer.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Queue, Stream } from "effect"
import { Bus } from "../../../bus.js"
import { Credential } from "../../../credential.js"
import { Integration } from "../../../integration.js"
import { IntegrationConnection } from "../../../integration/connection.js"
import type { ClaudeIO } from "./claude/io.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import type { ClaudeStatus } from "./claude/status.js"
import { ClaudeProvider } from "./provider.js"

/** The sign-in that reuses the session of this computer's Claude Code. */
export const SESSION_METHOD_ID = Integration.MethodID.make("claude-login")

const integrationID = Integration.ID.make(ClaudeProvider.ID)

export interface Interface {
  /** What the last look found, for the sign-ins to describe themselves with. */
  readonly found: () => Found
  /**
   * The saved account a new sign-in renews, if any: the one with its address that has to sign in again, since a working
   * one is another plan of the same person, or the one that stands for a session nobody is signed in to any more.
   */
  readonly renews: (email: string | undefined) => Effect.Effect<Credential.ID | undefined>
}

interface Found {
  readonly signedIn: boolean
  /** The address of an account this computer knows but CloseCode has no sign-in for. */
  readonly email?: string
}

// Fork (see FORK.md): looks at the Claude Code of this computer, so its session is offered only while there is one.
// Claude's desktop app keeps its login to itself, but Claude Code's shared settings still name the account.
export const make = Effect.fn("ClaudeComputer.make")(function* (
  ctx: Context,
  status: ClaudeStatus.Interface,
  io: ClaudeIO.Interface,
) {
  const credentials = yield* Credential.Service
  const integrations = yield* Integration.Service
  const bus = yield* Bus.Service
  const state: { found: Found } = { found: { signedIn: false } }
  const connection = ClaudeProvider.settings(ctx).pipe(
    Effect.map((env) => ClaudeQueryOptions.withoutDefaultFolder(env, io)),
  )
  const look = Effect.fn("ClaudeComputer.look")(function* () {
    const env = yield* connection
    return yield* Effect.promise(() => io.computer(io.which(), env))
  })

  const refresh = Effect.fn("ClaudeComputer.refresh")(function* () {
    const seen = yield* look()
    const signedIn = seen.signedIn === true
    const saved = yield* credentials.list(integrationID)
    // The account that stands for the session is checked again as soon as it shows the opposite of what was seen.
    const active = yield* ctx.integration.connection.active(ClaudeProvider.ID)
    const stands = saved.some(
      (item) => item.value.type === "external" && active?.type === "credential" && item.id === active.id,
    )
    const broken = active && (yield* ctx.storage.get(ClaudeProvider.PROBLEM_KEY)) === IntegrationConnection.key(active)
    if (stands && seen.signedIn === broken) yield* status.refresh()
    const added = saved.some((item) => item.value.type === "oauth" && item.value.metadata?.email === seen.email)
    const email = signedIn || added ? undefined : seen.email
    if (signedIn === state.found.signedIn && email === state.found.email) return
    state.found = { signedIn, ...(email ? { email } : {}) }
    yield* ctx.integration.reload()
  })

  const wake = yield* Queue.sliding<void>(1)
  yield* Effect.acquireRelease(
    connection.pipe(Effect.map((env) => io.watch(env, () => Queue.offerUnsafe(wake, undefined)))),
    (stop) => Effect.sync(stop),
  )
  // An account signed in again under its old name only says that it is the one in use.
  yield* bus.subscribe([Credential.Event.Updated, Credential.Event.Switched]).pipe(
    Stream.filter((event) => event.data.integrationID === integrationID),
    Stream.runForEach(() => Queue.offer(wake, undefined)),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* Stream.fromQueue(wake).pipe(
    Stream.debounce("100 millis"),
    Stream.runForEach(refresh),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* Queue.offer(wake, undefined)

  return {
    found: () => state.found,
    renews: Effect.fn("ClaudeComputer.renews")(function* (email: string | undefined) {
      const saved = yield* credentials.list(integrationID)
      const expired = (yield* integrations.get(integrationID))?.connections.flatMap((connection) =>
        connection.type === "credential" && connection.status ? [connection.id] : [],
      )
      const same = saved.find(
        (item) =>
          item.value.type === "oauth" &&
          email !== undefined &&
          item.value.metadata?.email === email &&
          expired?.includes(item.id),
      )
      if (same) return same.id
      const session = saved.find((item) => item.value.type === "external" && item.value.methodID === SESSION_METHOD_ID)
      // No answer is not "signed out": the account may still work.
      return session && (yield* look()).signedIn === false ? session.id : undefined
    }),
  } satisfies Interface
})
