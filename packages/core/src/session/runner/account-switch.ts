export * as SessionAccountSwitch from "./account-switch.js"

// Fork (see FORK.md): what a Session does when a provider refuses its account for a limit. With automatic rotation on,
// the next free account serves it (`AccountRotation`). With it off, the user is asked whether to go on with another
// account and which one: the Session then moves to that account for good, as if the user had picked it in the composer.
//
// Once every account the Session may use is used up (its agent's own, or the whole rotation), the user decides: an
// account that is not one of those, until one of them is back; a pause, which ends on its own at that time; or stopping.

import type { AIError } from "@opencode/ai/effect"
import type { Credential } from "@opencode/schema/credential"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, Layer } from "effect"
import { AccountLimits } from "../../account-limits.js"
import { AccountRotation } from "../../account-rotation.js"
import { Agent } from "../../agent.js"
import { Automation } from "@opencode/schema/automation"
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

/** `ready` tells whether an account is free before the `delay` is over. */
export interface Pause {
  readonly delay: number
  readonly ready: Effect.Effect<boolean>
}

/**
 * `moved`: another account serves the next attempt. `stopped`: the user keeps this one, so the turn ends. A pause: the
 * turn waits for an account to be back, then goes on.
 */
export type Answer = "moved" | "stopped" | Pause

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
    /** The model the account was serving. */
    readonly model: Model.Ref
    readonly reason: AIError["reason"]
  }) => Refused
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionAccountSwitch") {}

interface Answered {
  readonly order: number
  /** A credential ID, `PAUSE` or `STOP`. */
  readonly choice: string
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
    const agents = yield* Agent.Service
    const locks = KeyedMutex.makeUnsafe<string>()
    const answers = new Map<string, Answered>()
    const count = { value: 0 }
    // The Sessions this process put on pause. A pause it finds without having made it is one a restart cut short.
    const paused = new Set<SessionSchema.ID>()

    const rootOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      let root = sessionID
      while (true) {
        const parent = (yield* store.get(root))?.parentID
        if (!parent) return root
        root = parent
      }
    })

    const note = Effect.fnUntraced(function* (relief: SessionAccount.Relief) {
      const session = yield* store.get(relief.sessionID)
      if (!session) return
      yield* bus.publish(SessionEvent.MetadataUpdated, {
        sessionID: relief.sessionID,
        metadata: { ...session.metadata, [SessionAccount.RELIEF_KEY]: relief },
      })
    })

    const lend = (sessionID: SessionSchema.ID, choice: AccountRotation.Choice, running: Model.Ref, until: number) =>
      note({
        sessionID,
        until,
        credentialID: choice.credentialID,
        model: choice.model ? refOf(choice.model, choice.variant) : running,
      })

    const wait = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      from: Credential.ID,
      needs: AccountRotation.Needs,
      until: number,
    ) {
      paused.add(session.id)
      yield* note({ sessionID: session.id, until })
      return {
        delay: Math.max(0, until - (yield* Clock.currentTimeMillis)),
        ready: Effect.gen(function* () {
          if ((yield* limits.until(from)) === undefined || (yield* rotation.ready(from, needs))) return true
          // Picking another model or account in the composer ends the pause too.
          const current = yield* store.get(session.id)
          return current !== undefined && asked(current) !== asked(session)
        }),
      }
    })

    const apply = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, choice: AccountRotation.Choice) {
      const session = yield* store.get(sessionID)
      if (!session) return
      if (choice.model)
        yield* bus.publish(SessionEvent.ModelSelected, {
          sessionID,
          model: refOf(choice.model, choice.variant),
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
      running: Model.Ref,
      reason: AIError["reason"],
    ): Effect.fn.Return<Answer | undefined> {
      const session = yield* store.get(sessionID)
      if (!session || MemoryNotes.isMaintenance(session.metadata)) return undefined
      const agent = yield* agents.select(session.agent)
      const own = yield* rotation.assigned(agent.id)
      const automatic = own || (yield* limits.settings()).enabled
      // Nobody watches a scheduled run: it fails, and says why, as before the rotation existed.
      if (automatic && Automation.isRunSession(sessionID)) return undefined
      const needs = { images: limits.needImages.has(sessionID), agent: agent.id }
      const standing = SessionAccount.relief(session, yield* Clock.currentTimeMillis)
      if (standing && standing.credentialID === undefined && !paused.has(sessionID))
        return yield* wait(session, from, needs, standing.until)
      const key = [yield* rootOf(sessionID), from, own ? agent.id : ""].join("\n")
      const arrived = count.value
      // Subagents run at once and are refused together: they share one question and its answer.
      return yield* locks.withLock(key)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const choices = yield* rotation.choices(from, needs)
          const last = answers.get(key)
          if (last && last.order > arrived && last.choice === STOP) return "stopped"
          if (last && last.order > arrived && last.choice === PAUSE)
            return yield* wait(session, from, needs, choices.back ?? last.until)
          const move = (choice: AccountRotation.Choice) =>
            automatic
              ? lend(sessionID, choice, running, choices.back ?? AccountLimits.limitEnd(reason, now))
              : apply(sessionID, choice)
          const known = choices.accounts.find((account) => account.credentialID === last?.choice)
          if (last && known && now < last.until && !last.applied.has(sessionID)) {
            last.applied.add(sessionID)
            yield* move(known)
            return "moved"
          }
          if (choices.accounts.length === 0 && choices.back === undefined) return undefined
          const state = yield* forms
            .ask(
              question(sessionID, choices, {
                until: AccountLimits.asked(reason, now),
                scope: own ? { agent: agent.info?.name ?? agent.id } : automatic ? "rotation" : "account",
              }),
            )
            .pipe(Effect.orDie)
          const answer = state.status === "answered" ? String(state.answer.account) : STOP
          const picked = choices.accounts.find((account) => account.credentialID === answer)
          const pausing = answer === PAUSE && choices.back !== undefined
          answers.set(key, {
            order: ++count.value,
            choice: picked?.credentialID ?? (pausing ? PAUSE : STOP),
            until: AccountLimits.limitEnd(reason, now),
            applied: new Set([sessionID]),
          })
          if (pausing) return yield* wait(session, from, needs, choices.back)
          if (!picked) return "stopped"
          yield* move(picked)
          yield* Effect.logInfo("account limited, the user chose another one", { from, to: picked.credentialID })
          return "moved"
        }),
      )
    })

    return Service.of({
      refused: ({ sessionID, credentialID, model, reason }) => ({
        rotate: Effect.gen(function* () {
          const agent = yield* agents.select((yield* store.get(sessionID))?.agent)
          return yield* rotation.rotate(credentialID, reason, {
            images: limits.needImages.has(sessionID),
            agent: agent.id,
          })
        }),
        choose: {
          lasting: AccountLimits.isLasting(reason),
          ask:
            credentialID === undefined || !AccountLimits.isLimit(reason)
              ? Effect.succeed(undefined)
              : ask(sessionID, credentialID, model, reason),
        },
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [AccountLimits.node, AccountRotation.node, Agent.node, Form.node, SessionStore.node, Bus.node],
})

const refOf = (model: Model.Info, variant: Model.VariantID | undefined) =>
  Model.Ref.make({
    providerID: model.providerID,
    id: model.id,
    ...(variant === undefined ? {} : { variant }),
  })

/** The model and accounts the user picked for a Session, to tell when they pick others. */
const asked = (session: SessionSchema.Info) =>
  JSON.stringify([session.model, session.metadata?.[SessionAccount.METADATA_KEY]])

export const FORM_KIND = "account.limit"
/** The answer that keeps the account. Not a credential ID, and not empty: a required answer cannot be. */
export const STOP = "stop"
/** The answer that waits for an account to be back. */
export const PAUSE = "pause"

/** The question, in the computer's language: the server does not know the app's. */
export function question(
  sessionID: SessionSchema.ID,
  choices: AccountRotation.Choices,
  /** `scope`: what ran out, the one account of a Session that asks before it changes, the whole rotation, or an agent's accounts. */
  limit: {
    readonly until: number | undefined
    readonly scope: "account" | "rotation" | { readonly agent: string }
  },
  french = Locale.french(),
): Form.CreateInput {
  return {
    sessionID,
    title: french ? "Limite atteinte" : "Limit reached",
    metadata: { kind: FORM_KIND },
    fields: [
      {
        key: "account",
        type: "string",
        title: french ? "Compte" : "Account",
        description: explain(choices, limit, french),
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
          ...(choices.back === undefined
            ? []
            : [
                {
                  value: PAUSE,
                  label: french ? "Mettre en pause" : "Pause",
                  description: french
                    ? `Reprise automatique le ${clock(choices.back, french)}`
                    : `Goes on by itself on ${clock(choices.back, french)}`,
                },
              ]),
          {
            value: STOP,
            label: french ? "Arrêter ici" : "Stop here",
            description: french ? "La tâche s'interrompt, rien n'est perdu" : "The task ends here, nothing is lost",
          },
        ],
      },
    ],
  }
}

function explain(choices: AccountRotation.Choices, limit: Parameters<typeof question>[2], french: boolean) {
  if (limit.scope === "account") {
    const account = choices.from ?? (french ? "Ce compte" : "This account")
    const time = limit.until === undefined ? "" : ` ${french ? "jusqu'au" : "until"} ${clock(limit.until, french)}`
    return french
      ? `${account} a atteint sa limite${time}. Reprendre la tâche avec un autre compte ?`
      : `${account} reached its limit${time}. Go on with another account?`
  }
  const which =
    limit.scope === "rotation"
      ? french
        ? "Tous les comptes de la bascule automatique ont atteint leur limite."
        : "Every account of the automatic rotation reached its limit."
      : french
        ? `Tous les comptes attribués à ${limit.scope.agent} ont atteint leur limite.`
        : `Every account assigned to ${limit.scope.agent} reached its limit.`
  if (choices.accounts.length === 0) return which
  if (choices.back === undefined)
    return `${which} ${french ? "Continuer avec un autre compte ?" : "Go on with another account?"}`
  return french
    ? `${which} Continuer avec un autre compte jusqu'au ${clock(choices.back, french)} ?`
    : `${which} Go on with another account until ${clock(choices.back, french)}?`
}

function clock(until: number, french: boolean) {
  const locale = french ? "fr-FR" : "en-US"
  const date = new Date(until)
  const day = date.toLocaleDateString(locale, { day: "numeric", month: "long" })
  return `${day} ${french ? "à" : "at"} ${date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}`
}
