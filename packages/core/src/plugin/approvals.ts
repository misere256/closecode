export * as ApprovalsPlugin from "./approvals.js"

import { define } from "@opencode/plugin/effect/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { Global } from "@opencode/util/global"
import { Cause, Effect, Option, Schema } from "effect"
import path from "path"
import { Config } from "../config.js"
import { Location } from "../location.js"
import { Model } from "../model.js"
import { PermissionReview } from "../permission/review.js"
import { Sandbox } from "../sandbox.js"
import { Session } from "../session.js"
import { SessionContext } from "../session/context.js"
import { SessionStore } from "../session/store.js"
import { CrossSessionTools } from "../tool/plugin/cross-session.js"
import type { PluginInternal } from "./internal.js"
import SYSTEM from "./approvals/system.txt"

// Fork (see FORK.md): the model behind automatic approvals. It sees what the user wrote and the action, never tool
// results or the agent's own words, so a page or file the agent read cannot argue for the action it suggested.

const USER_MESSAGES = 6
const MESSAGE_LIMIT = 2_000
/** Long enough for real scripts. What is cut is marked, and the model asks when that could matter. */
const TEXT_LIMIT = 12_000
const TIMEOUT = "45 seconds"
const REMEMBERED = 500

const Answer = Schema.Struct({ verdict: Schema.Literals(["allow", "ask"]), reason: Schema.optionalKey(Schema.String) })
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Answer))

export const Plugin = define({
  id: "opencode.approvals",
  effect: Effect.fn("ApprovalsPlugin")(function* () {
    const review = yield* PermissionReview.Service
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const models = yield* Model.Service
    const config = yield* Config.Service
    const location = yield* Location.Service
    const global = yield* Global.Service
    // The agent's own memory, docs and scripts (HomeMemoryPlugin), which it is told to use freely.
    const workspace = path.join(global.data, "files") + path.sep
    // Actions already cleared for the same user message, such as the tests a session runs after each edit.
    const cleared = new Set<string>()

    // A subagent works for the user of the session that started it.
    const root = Effect.fnUntraced(function* (session: Session.Info) {
      let current = session
      while (current.parentID !== undefined) {
        const parent = yield* store.get(current.parentID)
        if (!parent) break
        current = parent
      }
      return current
    })

    const userMessages = Effect.fnUntraced(function* (sessionID: Session.ID) {
      const read = (type: "user" | "synthetic") =>
        store.messages({ sessionID, type, order: "desc", limit: USER_MESSAGES * 2 })
      const written = (yield* read("user")).filter(
        // Another session's agent prompts through the same door as the user, and says so in its metadata.
        (message) => message.metadata?.[CrossSessionTools.originKey] === undefined,
      )
      // `/goal` keeps the user's objective in a synthetic message.
      const goals = (yield* read("synthetic")).filter(
        (message) => message.metadata?.source === "goal" && message.metadata.reminder !== true,
      )
      return [...goals.slice(0, 1), ...written.slice(0, USER_MESSAGES).toReversed()].flatMap((message) =>
        message.type === "user" || message.type === "synthetic"
          ? [{ id: message.id, text: clip(message.text, MESSAGE_LIMIT) }]
          : [],
      )
    })

    const call = Effect.fnUntraced(function* (input: PermissionReview.Input) {
      const source = input.source
      if (!source) return
      const found = yield* store.message(SessionMessage.ID.make(source.messageID))
      if (found?.message.type !== "assistant") return
      const tool = found.message.content.find((item) => item.type === "tool" && item.id === source.id)
      if (tool?.type !== "tool") return
      return { tool: tool.name, input: clipped(tool.state.input) }
    })

    const judge = Effect.fn("ApprovalsPlugin.judge")(function* (input: PermissionReview.Input) {
      if (input.action === "edit" && input.resources.every((file) => path.normalize(file).startsWith(workspace)))
        return { allow: true } as const
      const session = yield* store.get(input.sessionID)
      if (!session) return { allow: false } as const
      const messages = yield* userMessages((yield* root(session)).id)
      const request = {
        action: input.action,
        targets: input.resources.map((resource) => clip(resource, TEXT_LIMIT)),
        details: input.metadata === undefined ? undefined : clipped(input.metadata),
        tool_call: yield* call(input),
        directory: location.directory,
        sandboxed: Sandbox.active(Config.latest(yield* config.entries(), "experimental")?.sandbox),
      }
      const key = Bun.hash(JSON.stringify([input.sessionID, messages.at(-1)?.id, request])).toString(36)
      if (cleared.has(key)) return { allow: true } as const

      const current = session.model ?? (yield* store.lastModel(session.id))
      const small = current && (yield* models.small(current.providerID))
      const attempt = (model: Model.Ref | undefined) =>
        sessions
          .generate({
            sessionID: input.sessionID,
            history: false,
            system: SYSTEM,
            prompt: JSON.stringify({ user_messages: messages.map((message) => message.text), ...request }),
            ...(model === undefined ? {} : { model }),
          })
          .pipe(Effect.map((result) => parse(result.text)))
      const variant = small && SessionContext.minimalVariant(small)
      const first = small
        ? yield* attempt(
            Model.Ref.make({ providerID: small.providerID, id: small.id, ...(variant === undefined ? {} : { variant }) }),
          ).pipe(Effect.orElseSucceed(() => undefined))
        : undefined
      // The session's own model answers when its provider has no small one, or that one failed.
      const answer = first ?? (yield* attempt(undefined))
      if (!answer) return { allow: false } as const
      if (answer.verdict === "ask") return { allow: false, reason: answer.reason?.trim() || undefined } as const
      if (cleared.size >= REMEMBERED) cleared.clear()
      cleared.add(key)
      return { allow: true } as const
    })

    yield* review.register((input) =>
      judge(input).pipe(
        Effect.timeout(TIMEOUT),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("automatic approval could not run, asking the user", { action: input.action, cause }).pipe(
                Effect.as({ allow: false } as const),
              ),
        ),
        Effect.tap((verdict) =>
          Effect.logInfo("automatic approval", { action: input.action, sessionID: input.sessionID, allow: verdict.allow }),
        ),
      ),
    )
  }),
} satisfies PluginInternal.InternalPlugin)

function parse(text: string) {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start === -1 || end < start) return undefined
  return Option.getOrUndefined(decodeAnswer(text.slice(start, end + 1)))
}

/** Keeps both ends of a long text: a payload hides as easily at the end as at the start. */
function clip(text: string, limit: number) {
  if (text.length <= limit) return text
  return `${text.slice(0, limit / 2)}\n[${text.length - limit} characters not shown]\n${text.slice(-limit / 2)}`
}

function clipped(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return text.length <= TEXT_LIMIT ? value : clip(text, TEXT_LIMIT)
}
