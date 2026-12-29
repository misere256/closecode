export * as ClaudeSubscription from "./subscription.js"

import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Deferred, Effect, Option, Schema } from "effect"
import { spawn } from "node:child_process"
import { mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { Credential } from "../../../credential.js"
import { Integration } from "../../../integration.js"
import { ClaudeInstall } from "./claude/install.js"
import type { ClaudeIO } from "./claude/io.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import type { ClaudeStatus } from "./claude/status.js"
import type { ClaudeComputer } from "./computer.js"
import { ClaudeProvider } from "./provider.js"

// Fork (see FORK.md): one Claude subscription (Pro, Max, Team) per account. Each account gets its own Claude Code
// folder under CloseCode's data directory, and the official `claude auth login` signs it in there: Claude Code keeps
// that login (`.credentials.json`, or a Keychain entry of that folder's own on macOS) and renews it, CloseCode only remembers the folder. The model resolver hands the
// folder of the account serving a call to Claude Code as `CLAUDE_CONFIG_DIR`, so every account is an ordinary
// credential that the session pill pins and `AccountRotation` moves between.
export const METHOD_ID = Integration.MethodID.make("claude-subscription")
// The same sign-in for the account this computer already uses Claude with: its address is filled in on Claude's page.
const COMPUTER_METHOD_ID = Integration.MethodID.make("claude-computer")

// Where account folders live. Only folders under it are ever deleted.
export const root = () => path.join(Global.Path.data, "claude-accounts")

/** Whether a folder is one the app made for an account, unlike the computer's own. */
export const owns = (dir: string | undefined) => dir !== undefined && path.dirname(dir) === root()

// How long the sign-in waits for `claude auth login` to print the address it opened.
const URL_WAIT_MS = 15_000
const FALLBACK_URL = "https://claude.ai/login"

const Metadata = Schema.Struct({ configDir: Schema.String, email: Schema.optional(Schema.String) })
const decodeMetadata = Schema.decodeUnknownOption(Metadata)

/** The Claude Code folder a credential signs in with, if it is a subscription account. */
export function configDir(credential: Credential.Value | undefined) {
  if (credential?.type !== "oauth" || credential.methodID !== METHOD_ID) return undefined
  const metadata = decodeMetadata(credential.metadata)
  return metadata._tag === "Some" ? metadata.value.configDir : undefined
}

export const register = Effect.fn("ClaudeSubscription.register")(function* (
  ctx: Context,
  status: ClaudeStatus.Interface,
  io: ClaudeIO.Interface,
  computer: ClaudeComputer.Interface,
) {
  yield* ctx.integration.transform((editor) => {
    const email = computer.found().email
    // The desktop app reads the address after the dot.
    if (email)
      editor.method.update(
        signIn(ctx, status, io, computer, {
          id: COMPUTER_METHOD_ID,
          label: `Claude account of this computer · ${email}`,
          email,
        }),
      )
    editor.method.update(signIn(ctx, status, io, computer, { id: METHOD_ID, label: "Claude subscription (Pro / Max)" }))
  })
})

const signIn = (
  ctx: Context,
  status: ClaudeStatus.Interface,
  io: ClaudeIO.Interface,
  computer: ClaudeComputer.Interface,
  method: { readonly id: Integration.MethodID; readonly label: string; readonly email?: string },
) =>
  ({
    integrationID: ClaudeProvider.ID,
    method: { id: method.id, type: "oauth", label: method.label, form: ClaudeInstall.form(io) },
    authorize: (answer) =>
      Effect.gen(function* () {
        const executable = yield* ClaudeInstall.ensure(ctx, status, io, answer)
        const dir = path.join(root(), crypto.randomUUID())
        const state = { signedIn: false }
        // A sign-in that failed or was given up leaves no folder. Claude Code may hold it a moment longer.
        yield* Effect.acquireRelease(
          Effect.promise(() => mkdir(dir, { recursive: true })),
          () =>
            state.signedIn
              ? Effect.void
              : Effect.promise(() =>
                  rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined),
                ),
        )
        const login = yield* start(executable, dir, io, method.email)
        // A command that fails before it has an address says why at once.
        const url = yield* Deferred.await(login.url).pipe(
          Effect.raceFirst(Deferred.await(login.exited).pipe(Effect.as(FALLBACK_URL))),
          Effect.timeoutOrElse({ duration: URL_WAIT_MS, orElse: () => Effect.succeed(FALLBACK_URL) }),
        )
        return {
          mode: "auto" as const,
          url,
          instructions:
            "Sign in to your Claude account in the browser. If Claude shows a code instead of closing, paste it here.",
          callback: Effect.gen(function* () {
            yield* Deferred.await(login.exited)
            const account = yield* status.signIn(executable, { CLAUDE_CONFIG_DIR: dir })
            if (!account)
              return yield* Effect.fail(new Error("Claude Code finished without a signed-in account. Try again."))
            state.signedIn = true
            return Credential.OAuth.make({
              type: "oauth",
              methodID: METHOD_ID,
              // Claude Code holds and renews the tokens in the folder; `expires` 0 means nothing to renew here.
              access: "",
              refresh: "",
              expires: 0,
              metadata: { configDir: dir, ...(account.email ? { email: account.email } : {}) },
            })
          }),
          // Claude Code asks for the code its page shows when the browser cannot reach this machine.
          submit: (text: string) => Effect.sync(() => login.write(text.trim())),
        }
      }),
    // The folder holds the account's login and its Claude Code transcripts; removing the account removes it.
    revoke: remove(io),
    // The new sign-in has a folder of its own: the one before it is of no more use.
    replaced: remove(io),
    renews: (credential) => computer.renews(Option.getOrUndefined(decodeMetadata(credential.metadata))?.email),
    label: (credential) => {
      const metadata = decodeMetadata(credential.metadata)
      return metadata._tag === "Some" && metadata.value.email ? `Claude · ${metadata.value.email}` : undefined
    },
  }) satisfies IntegrationOAuthMethodRegistration

// Claude Code may hold the folder a moment longer.
export const remove = (io: ClaudeIO.Interface) => (credential: Credential.Value) =>
  Effect.promise(async () => {
    const dir = configDir(credential)
    if (!dir || !owns(dir)) return
    await io.signOut(dir)
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
  })

// Runs `claude auth login` signed into `dir`. It opens the browser itself, on a page that comes back to it, and prints
// another address for a browser that cannot: that page shows a code to paste. It ends once either completed the sign-in.
// Closing the attempt's scope stops it.
const start = Effect.fn("ClaudeSubscription.start")(function* (
  executable: string,
  dir: string,
  io: ClaudeIO.Interface,
  email: string | undefined,
) {
  const url = yield* Deferred.make<string>()
  const exited = yield* Deferred.make<void, Error>()
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      spawn(executable, ["auth", "login", ...(email ? [`--email=${email}`] : [])], {
        env: { ...io.env(), ...ClaudeQueryOptions.PRIVACY_ENV, CLAUDE_CONFIG_DIR: dir },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }),
    ),
    (child) => Effect.sync(() => child.exitCode === null && child.kill()),
  )
  const output: string[] = []
  const read = (chunk: Buffer) => {
    const text = chunk.toString("utf8")
    output.push(text)
    // Followed by a space: the address may still be coming in.
    const found = /https:\/\/\S+(?=\s)/.exec(output.join(""))
    if (found) Deferred.doneUnsafe(url, Effect.succeed(found[0]))
  }
  child.stdout.on("data", read)
  child.stderr.on("data", read)
  child.on("error", (error) => Deferred.doneUnsafe(exited, Effect.fail(error)))
  child.on("exit", (code) =>
    Deferred.doneUnsafe(
      exited,
      code === 0
        ? Effect.void
        : Effect.fail(new Error(`claude auth login failed: ${output.join("").trim().slice(-300) || `exit ${code}`}`)),
    ),
  )
  return { url, exited, write: (text: string) => child.stdin.write(`${text}\n`) }
})
