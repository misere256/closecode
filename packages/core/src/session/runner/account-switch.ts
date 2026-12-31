export * as SessionAccountSwitch from "./account-switch.js"

// Fork (see FORK.md): what a Session does when a provider refuses its account for a limit. With automatic rotation on,
// the next free account serves it (`AccountRotation`). With it off, the user is asked whether to go on with another
// account and which one: the Session then moves to that account for good, as if the user had picked it in the composer.
//
// Once every account the Session may use is used up (its agent's own, or the whole rotation), the user decides: an
// account that is not one of those, until one of them is back; or stopping. Either way they can also choose a limited
// subscription, and the Session goes on with it, on its own, when its limit lifts.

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
import { SessionUsage } from "../usage.js"

/** The Session goes on, once the `delay` is over, with the account the user chose. */
export interface Pause {
  readonly delay: number
  /** Whether the user picked another model or account meanwhile, which ends the wait. */
  readonly dropped: Effect.Effect<boolean>
  /** Whether the account waited for turned out to work again already. */
  readonly early: Effect.Effect<boolean>
  /** Hands the Session to the account waited for. */
  readonly resume: Effect.Effect<void>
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
  /** To run once a call on this account succeeded: the limit it had before the call is over. */
  readonly lift: (credentialID: Credential.ID | undefined) => Effect.Effect<Effect.Effect<void>>
  /** Notes how a step ended: how long its provider keeps the conversation cached, and whether the turn is over. */
  readonly settled: (input: {
    readonly sessionID: SessionSchema.ID
    readonly credentialID: Credential.ID | undefined
    readonly ttl: string | undefined
    readonly done: boolean
  }) => Effect.Effect<void>
  /** Whether the account is about to hand the Session over for a limit. See `AccountRotation.nearing`. */
  readonly nearing: (input: {
    readonly sessionID: SessionSchema.ID
    readonly credentialID: Credential.ID | undefined
    readonly agent: string
  }) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionAccountSwitch") {}

/** An account refused this soon after its limit was to lift has not been used since: the reset was announced too early. */
const EARLY_MS = 5 * 60 * 1000

interface Answered {
  readonly order: number
  /** A credential ID, one after `RESUME`, or `STOP`. */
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
    // The account each Session went on with after a wait, and when.
    const resumed = new Map<SessionSchema.ID, { readonly credentialID: Credential.ID; readonly at: number }>()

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

    const apply = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      choice: AccountRotation.Choice,
      model: Model.Ref | undefined,
    ) {
      const session = yield* store.get(sessionID)
      if (!session) return
      if (model) yield* bus.publish(SessionEvent.ModelSelected, { sessionID, model, previous: session.model })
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

    const record = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      resume: SessionAccount.Resume | undefined,
    ) {
      const { [SessionAccount.RESUME_KEY]: _, ...metadata } = (yield* store.get(sessionID))?.metadata ?? {}
      yield* bus.publish(SessionEvent.MetadataUpdated, {
        sessionID,
        metadata: resume ? { ...metadata, [SessionAccount.RESUME_KEY]: resume } : metadata,
      })
    })

    const wait = Effect.fnUntraced(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly from: Credential.ID
      readonly running: Model.Ref
      readonly choice: AccountRotation.Choice
      readonly at: number
      /** The Session works for another with accounts its agent was given: only a loan adds one to them. */
      readonly lent: boolean
    }) {
      const { sessionID, from, running, choice } = input
      const now = yield* Clock.currentTimeMillis
      const session = yield* store.get(sessionID)
      yield* record(sessionID, { sessionID, credentialID: choice.credentialID, asked: now })
      return {
        delay: Math.max(0, input.at - now),
        dropped: Effect.gen(function* () {
          const current = yield* store.get(sessionID)
          if (!session || !current || asked(current) === asked(session)) return false
          yield* record(sessionID, undefined)
          return true
        }),
        // Told by the clearing, not by the limit being over: a full window may outlast the limit.
        early: Effect.gen(function* () {
          const cleared = limits.cleared(choice.credentialID)
          return cleared !== undefined && cleared >= now && (yield* limits.until(choice.credentialID)) === undefined
        }),
        resume: Effect.gen(function* () {
          resumed.set(sessionID, { credentialID: choice.credentialID, at: yield* Clock.currentTimeMillis })
          yield* record(sessionID, undefined)
          yield* Effect.logInfo("the account the user waited for is back", { from, to: choice.credentialID })
          if (input.lent) {
            const until = yield* limits.until(from)
            if (until !== undefined) yield* lend(sessionID, choice, running, until)
            return
          }
          const model = choice.model ? refOf(choice.model, choice.variant) : running
          // The Session's own model serves again when the account is one of its provider's.
          const kept = session?.model?.providerID === model.providerID
          // It never left the account: nothing to change.
          if (choice.credentialID === from && kept) return
          yield* apply(sessionID, choice, kept ? undefined : model)
        }),
      } satisfies Pause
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
      const root = yield* rootOf(sessionID)
      // Nobody watches a scheduled run, nor its subagents: it fails, and says why, as before the rotation existed.
      if (Automation.isRunSession(root)) return undefined
      const needs = { images: limits.needImages.has(sessionID), agent: agent.id }
      const lent = own && session.parentID !== undefined
      const key = [root, from, own ? agent.id : ""].join("\n")
      const arrived = count.value
      // Subagents run at once and are refused together: they share one question and its answer.
      return yield* locks.withLock(key)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const choices = yield* rotation.choices(from, needs)
          const last = answers.get(key)
          if (last && last.order > arrived && last.choice === STOP) return "stopped"
          const awaited = (credentialID: string | undefined) =>
            choices.resumes.find((account) => account.credentialID === credentialID)
          const waitFor = (choice: AccountRotation.Choice, at: number) =>
            wait({ sessionID, from, running, choice, at, lent })
          const early = resumed.get(sessionID)
          const again = early?.credentialID === from && now - early.at < EARLY_MS ? awaited(from) : undefined
          if (again) return yield* waitFor(again, again.at)
          // A wait survives a restart. Its time may have come meanwhile.
          const standing = SessionAccount.resume(session)?.credentialID
          const still = awaited(standing)
          if (still) return yield* waitFor(still, still.at)
          const due = choices.accounts.find((account) => account.credentialID === standing)
          if (due) return yield* waitFor(due, now)
          const shared = last && now < last.until && !last.applied.has(sessionID) ? last : undefined
          const joined = shared?.choice.startsWith(RESUME) ? awaited(shared.choice.slice(RESUME.length)) : undefined
          if (shared && joined) {
            shared.applied.add(sessionID)
            return yield* waitFor(joined, joined.at)
          }
          const move = (choice: AccountRotation.Choice) =>
            automatic
              ? lend(sessionID, choice, running, choices.back ?? AccountLimits.limitEnd(reason, now))
              : apply(sessionID, choice, choice.model && refOf(choice.model, choice.variant))
          const known = choices.accounts.find((account) => account.credentialID === shared?.choice)
          if (shared && known) {
            shared.applied.add(sessionID)
            yield* move(known)
            return "moved"
          }
          if (choices.accounts.length === 0 && choices.resumes.length === 0) return undefined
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
          const resuming = answer.startsWith(RESUME) ? awaited(answer.slice(RESUME.length)) : undefined
          answers.set(key, {
            order: ++count.value,
            choice: picked || resuming ? answer : STOP,
            until: AccountLimits.limitEnd(reason, now),
            applied: new Set([sessionID]),
          })
          if (resuming) return yield* waitFor(resuming, resuming.at)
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
          const own = limits.served.get(sessionID)?.own
          return yield* rotation.rotate(credentialID, reason, {
            images: limits.needImages.has(sessionID),
            agent: agent.id,
            ...(own === undefined ? {} : { own }),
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
      lift: Effect.fnUntraced(function* (credentialID) {
        const end = credentialID && (yield* limits.until(credentialID))
        return credentialID && end ? limits.clear(credentialID, end) : Effect.void
      }),
      settled: ({ sessionID, credentialID, ttl, done }) =>
        Effect.sync(() => {
          const served = limits.served.get(sessionID)
          if (!served || served.credentialID !== credentialID) return
          limits.served.set(sessionID, {
            ...served,
            done,
            ...(ttl === undefined ? {} : { ttl: SessionUsage.cacheLifetime(ttl) }),
          })
        }),
      nearing: ({ sessionID, credentialID, agent }) =>
        credentialID === undefined
          ? Effect.succeed(false)
          : rotation.nearing(credentialID, { images: limits.needImages.has(sessionID), agent }),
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
/** Before the credential ID of an account to wait for. */
export const RESUME = "resume:"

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
          ...choices.resumes.map((choice) => ({
            value: RESUME + choice.credentialID,
            label: french ? `Attendre ${choice.label}` : `Wait for ${choice.label}`,
            description: [
              french
                ? `Reprise automatique le ${clock(choice.at, french)}`
                : `Goes on by itself on ${clock(choice.at, french)}`,
              ...(choice.model ? [choice.model.name] : []),
            ].join(" · "),
          })),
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
    if (choices.accounts.length === 0)
      return french ? `${account} a atteint sa limite${time}.` : `${account} reached its limit${time}.`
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
