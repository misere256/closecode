export * as ClaudeStatus from "./status.js"

import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk"
import { Effect, Queue, Semaphore, Stream, SubscriptionRef } from "effect"
import type { ClaudeIO } from "./io.js"
import { ClaudeProbe } from "./probe.js"
import { ClaudeQueryOptions } from "./query-options.js"

type ContextWindow = { readonly id: string; readonly window: number }
type Switch = { readonly type: "context"; readonly configDir?: string; readonly context: ContextWindow }
type Ready = {
  readonly type: "ready"
  readonly probe: ClaudeProbe.Result
  readonly configDir?: string
  readonly fromChat?: boolean
  readonly context?: ContextWindow
}

export type State =
  | { readonly type: "checking" }
  | { readonly type: "missing" }
  | { readonly type: "failed"; readonly message: string }
  | Ready

export interface Interface {
  readonly state: SubscriptionRef.SubscriptionRef<State>
  readonly updates: Stream.Stream<Ready | Switch>
  /** Fork (see FORK.md): what chats found of the accounts that are not the one in use. */
  readonly others: Stream.Stream<Ready>
  readonly refresh: () => Effect.Effect<void>
  // What a chat's own process found on startup or a model switch
  readonly report: (next: State | Switch) => Effect.Effect<void>
  /**
   * Fork (see FORK.md): the account signed in behind `connection`, or undefined while nobody is. It is about to be
   * saved as the account in use, so its models are listed at once.
   */
  readonly signIn: (
    executable: string,
    connection: Record<string, string>,
  ) => Effect.Effect<AccountInfo | undefined, Error>
}

export const make = Effect.fn("ClaudeStatus.make")(function* (
  io: ClaudeIO.Interface,
  connection: () => Effect.Effect<Record<string, string>>,
  configDirs: () => Effect.Effect<readonly string[]> = () => Effect.succeed([]),
) {
  const state = yield* SubscriptionRef.make<State>({ type: "checking" })
  const lock = yield* Semaphore.make(1)
  // Login has a current state, but the catalog needs every measurement in order.
  const updates = yield* Queue.unbounded<Ready | Switch>()
  const others = yield* Queue.unbounded<Ready>()
  const publish = Effect.fn(function* (next: State | Switch) {
    if (next.type !== "context") yield* SubscriptionRef.set(state, next)
    if (next.type === "ready" || next.type === "context") yield* Queue.offer(updates, next)
  })

  // Serialized so a reconnect checks again after startup, rather than racing it with an older account snapshot.
  const refresh = Effect.fn("ClaudeStatus.refresh")(function* () {
    const executable = io.which()
    if (!executable) return yield* SubscriptionRef.set(state, { type: "missing" })
    const env = ClaudeQueryOptions.withoutDefaultFolder(yield* connection(), io)
    const next = yield* ClaudeProbe.run(ClaudeQueryOptions.base({ executable, io, connection: env })).pipe(
      Effect.map((probe): State => ({ type: "ready", probe, configDir: env.CLAUDE_CONFIG_DIR })),
      Effect.catch((error) =>
        Effect.logWarning("Claude Code login check failed", { cause: error.cause }).pipe(
          Effect.as<State>({
            type: "failed",
            message: error.cause instanceof Error ? error.cause.message : String(error.cause),
          }),
        ),
      ),
    )
    yield* publish(next)
  }, lock.withPermit)

  // A model with its own configDir runs another account, which must not replace the provider's login, prices and models.
  // Every folder in the provider's list is its own, so those follow the folder a chat last started on.
  const report = Effect.fn("ClaudeStatus.report")(function* (next: State | Switch) {
    if (next.type === "ready" || next.type === "context") {
      const own = [yield* connection(), ...(yield* configDirs()).map((dir) => ({ CLAUDE_CONFIG_DIR: dir }))].map(
        (env) => ClaudeQueryOptions.withoutDefaultFolder(env, io).CLAUDE_CONFIG_DIR,
      )
      if (!own.some((dir) => dir === next.configDir)) {
        if (next.type === "ready") yield* Queue.offer(others, next)
        return
      }
    }
    yield* publish(next)
  })

  const signIn = Effect.fn("ClaudeStatus.signIn")(function* (executable: string, connection: Record<string, string>) {
    const probe = yield* ClaudeProbe.run(ClaudeQueryOptions.base({ executable, io, connection })).pipe(
      Effect.mapError((error) => (error.cause instanceof Error ? error.cause : new Error(String(error.cause)))),
    )
    if (!ClaudeProbe.isLoggedIn(probe.account)) return undefined
    yield* publish({ type: "ready", probe, configDir: connection.CLAUDE_CONFIG_DIR })
    return probe.account
  }, lock.withPermit)

  return {
    state,
    updates: Stream.fromQueue(updates),
    others: Stream.fromQueue(others),
    refresh,
    report,
    signIn,
  } satisfies Interface
})
