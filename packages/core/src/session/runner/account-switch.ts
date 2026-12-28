export * as SessionAccountSwitch from "./account-switch.js"

// Fork (see FORK.md): what a Session does when a provider refuses its account for a limit. With automatic rotation on,
// the next free account serves it (`AccountRotation`). With it off, the user is asked whether to go on with another
// account and which one: the Session then moves to that account for good, as if the user had picked it in the composer.

import type { AIError } from "@opencode/ai/effect"
import type { Credential } from "@opencode/schema/credential"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, Layer } from "effect"
import { AccountLimits } from "../../account-limits.js"
import { AccountRotation } from "../../account-rotation.js"
import { Bus } from "../../bus.js"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { Form } from "../../form.js"
import { MemoryNotes } from "../../memory-notes.js"
import { Model } from "../../model.js"
import { Locale } from "../../util/locale.js"
import { SessionAccount } from "../account.js"
import { SessionEvent } from "../event.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"

/** `moved`: another account serves the next attempt. `stopped`: the user keeps this one, so the turn ends. */
export type Answer = "moved" | "stopped"

export interface Refused {
  /** Sets the account aside, and tells whether another one takes over on its own. */
  readonly rotate: Effect.Effect<boolean>
  readonly choose: {
    /** The limit outlasts a short throttle, so asking comes before any retry. */
    readonly lasting: boolean
    /** Asks the user for another account. Undefined when there is nothing to ask. */
    readonly ask: Effect.Effect<Answer | undefined>
  }
}

export interface Interface {
  readonly refused: (input: {
    readonly sessionID: SessionSchema.ID
    readonly credentialID: Credential.ID | undefined
    readonly reason: AIError["reason"]
  }) => Refused
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionAccountSwitch") {}

interface Answered {
  readonly order: number
  readonly choice: Credential.ID | undefined
  /** When the refused account's limit lifts: after that, a new refusal is a new question. */
  readonly until: number
  /** The Sessions that took the choice. One refused again on the same account went back to it, so it is asked again. */
  readonly applied: Set<SessionSchema.ID>
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const limits = yield* AccountLimits.Service
    const rotation = yield* AccountRotation.Service
    const forms = yield* Form.Service
    const store = yield* SessionStore.Service
    const bus = yield* Bus.Service
    const locks = KeyedMutex.makeUnsafe<string>()
    const answers = new Map<string, Answered>()
    const count = { value: 0 }

    const rootOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      let root = sessionID
      while (true) {
        const parent = (yield* store.get(root))?.parentID
        if (!parent) return root
        root = parent
      }
    })

    const apply = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, choice: AccountRotation.Choice) {
      const session = yield* store.get(sessionID)
      if (!session) return
      if (choice.model)
        yield* bus.publish(SessionEvent.ModelSelected, {
          sessionID,
          model: Model.Ref.make({
            providerID: choice.model.providerID,
            id: choice.model.id,
            ...(choice.variant === undefined ? {} : { variant: choice.variant }),
          }),
          previous: session.model,
        })
      yield* bus.publish(SessionEvent.MetadataUpdated, {
        sessionID,
        metadata: {
          ...session.metadata,
          [SessionAccount.METADATA_KEY]: {
            ...SessionAccount.pinned(session.metadata),
            [choice.integrationID]: choice.credentialID,
          },
        },
      })
    })

    const ask = Effect.fn("SessionAccountSwitch.ask")(function* (
      sessionID: SessionSchema.ID,
      from: Credential.ID,
      reason: AIError["reason"],
    ): Effect.fn.Return<Answer | undefined> {
      if ((yield* limits.settings()).enabled) return undefined
      if (MemoryNotes.isMaintenance((yield* store.get(sessionID))?.metadata)) return undefined
      const key = `${yield* rootOf(sessionID)}\n${from}`
      const arrived = count.value
      // Subagents run at once and are refused together: they share one question and its answer.
      return yield* locks.withLock(key)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const choices = yield* rotation.choices(from, { images: limits.needImages.has(sessionID) })
          const last = answers.get(key)
          if (last && last.order > arrived && last.choice === undefined) return "stopped"
          const known = choices.accounts.find((account) => account.credentialID === last?.choice)
          if (last && known && now < last.until && !last.applied.has(sessionID)) {
            last.applied.add(sessionID)
            yield* apply(sessionID, known)
            return "moved"
          }
          if (choices.accounts.length === 0) return undefined
          const state = yield* forms
            .ask(question(sessionID, choices, AccountLimits.asked(reason, now)))
            .pipe(Effect.orDie)
          const picked =
            state.status === "answered"
              ? choices.accounts.find((account) => account.credentialID === state.answer.account)
              : undefined
          answers.set(key, {
            order: ++count.value,
            choice: picked?.credentialID,
            until: AccountLimits.limitEnd(reason, now),
            applied: new Set([sessionID]),
          })
          if (!picked) return "stopped"
          yield* apply(sessionID, picked)
          yield* Effect.logInfo("account limited, the user chose another one", { from, to: picked.credentialID })
          return "moved"
        }),
      )
    })

    return Service.of({
      refused: ({ sessionID, credentialID, reason }) => ({
        rotate: rotation.rotate(credentialID, reason, { images: limits.needImages.has(sessionID) }),
        choose: {
          lasting: AccountLimits.isLasting(reason),
          ask:
            credentialID === undefined || !AccountLimits.isLimit(reason)
              ? Effect.succeed(undefined)
              : ask(sessionID, credentialID, reason),
        },
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [AccountLimits.node, AccountRotation.node, Form.node, SessionStore.node, Bus.node],
})

export const FORM_KIND = "account.limit"
/** The answer that keeps the account. Not a credential ID, and not empty: a required answer cannot be. */
export const STOP = "stop"

/** The question, in the computer's language: the server does not know the app's. */
export function question(
  sessionID: SessionSchema.ID,
  choices: AccountRotation.Choices,
  until: number | undefined,
  french = Locale.french(),
): Form.CreateInput {
  const account = choices.from ?? (french ? "Ce compte" : "This account")
  const time = until === undefined ? "" : ` ${french ? "jusqu'au" : "until"} ${clock(until, french)}`
  return {
    sessionID,
    title: french ? "Limite atteinte" : "Limit reached",
    metadata: { kind: FORM_KIND },
    fields: [
      {
        key: "account",
        type: "string",
        title: french ? "Compte" : "Account",
        description: french
          ? `${account} a atteint sa limite${time}. Reprendre la tâche avec un autre compte ?`
          : `${account} reached its limit${time}. Go on with another account?`,
        required: true,
        custom: false,
        options: [
          ...choices.accounts.map((choice) => ({
            value: choice.credentialID,
            label: choice.label,
            description: [
              choice.provider,
              choice.model?.name ?? (french ? "même modèle" : "same model"),
              ...(choice.blind
                ? [
                    french
                      ? "ne voit pas l'écran : plus de contrôle de l'ordinateur"
                      : "cannot see the screen: no more computer use",
                  ]
                : []),
            ].join(" · "),
          })),
          {
            value: STOP,
            label: french ? "Arrêter ici" : "Stop here",
            description: french ? "La session garde son compte" : "The session keeps its account",
          },
        ],
      },
    ],
  }
}

function clock(until: number, french: boolean) {
  const locale = french ? "fr-FR" : "en-US"
  const date = new Date(until)
  const day = date.toLocaleDateString(locale, { day: "numeric", month: "long" })
  return `${day} ${french ? "à" : "at"} ${date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}`
}
