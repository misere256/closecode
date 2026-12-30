export * as AccountRotation from "./account-rotation.js"

// Fork (see FORK.md): which stored account takes over a Session whose account reached a limit. Every stored account
// of a provider that serves models takes part, whatever its provider, in the order the user saved (an account the
// user never placed comes after, in the order its provider lists it), unless the user switched it off. An account
// set aside for a limit, waiting for a new sign-in, or with no model to serve is skipped, and so is an OpenAI account
// that signs in otherwise than the default one (see `endpoint`). The account that takes over
// keeps the Session's model when it belongs to the same provider, and otherwise serves the model chosen for it in
// the rotation settings, or its provider's first model that the user did not hide.
//
// An agent can have accounts of its own, each with a model fit for its work: it goes through those only, in their order,
// and the user is asked once they are all used up (`SessionAccountSwitch`). Agents working for another are shared out
// over the free accounts of the same kind, so several at once don't drain one. Whatever is picked stays for as long as
// the provider keeps the conversation cached: going back and forth between accounts would bill the whole history again.

import { AccountRotation as Schema } from "@opencode/schema/account-rotation"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, Layer } from "effect"
import type { AIError } from "@opencode/ai/effect"
import { AccountLimits } from "./account-limits.js"
import { AccountUsage } from "./account-usage.js"
import { Credential } from "./credential.js"
import { Integration } from "./integration.js"
import { Location } from "./location.js"
import { Model } from "./model.js"
import { Provider } from "./provider.js"

export type Info = Schema.Info
export type Settings = Schema.Settings
export type Update = Schema.Update

/** The account that takes over, with the model it serves the Session with. */
export interface TakeOver {
  readonly credentialID: Credential.ID
  readonly integrationID: Integration.ID
  readonly model: Model.Info
  readonly variant?: Model.VariantID
}

/** What the Session needs from the account that takes over. */
export interface Needs {
  /** The Session uses the computer, so the model has to see images. */
  readonly images?: boolean
  /** The Session's agent, which may have accounts of its own. */
  readonly agent?: string
  /** The Session's own account: it serves again once the one that stood in for it is limited in turn. */
  readonly own?: Credential.ID
}

/** A step about to run: whose it is, and what would serve it if every account were free. */
export interface Step extends Omit<Needs, "own">, Omit<TakeOver, "credentialID"> {
  readonly sessionID: string
  /** The stored account, or none when the model needs no account or gets its key elsewhere. */
  readonly credentialID?: Credential.ID
  /** The Session works for another one. */
  readonly child: boolean
  /** A request beside the conversation, on a model of its own, such as the one that titles it. */
  readonly aside?: boolean
  /** The user picked this account for the Session, rather than leaving it the default one. */
  readonly pinned: boolean
  /** The account the user let the Session use until one of its own is back. */
  readonly relief?: { readonly credentialID: Credential.ID; readonly model: Model.Ref }
}

/** An account the user can go on with, and the model it serves with when it is another provider's. */
export interface Choice {
  readonly credentialID: Credential.ID
  readonly integrationID: Integration.ID
  readonly provider: string
  readonly label: string
  readonly model?: Model.Info
  readonly variant?: Model.VariantID
  /** The Session needs a model that sees images, and this account has none. */
  readonly blind: boolean
}

/** A limited account the Session can wait for. */
export interface Resume extends Choice {
  /** When its limit lifts. */
  readonly at: number
}

export interface Choices {
  /** The limited account's name. */
  readonly from: string | undefined
  readonly accounts: ReadonlyArray<Choice>
  /**
   * The limited subscriptions, `from` included, soonest first. A key is left out: it runs out of credit, which no
   * date brings back.
   */
  readonly resumes: ReadonlyArray<Resume>
  /** When the first of the accounts the Session may use is back. */
  readonly back?: number
}

export interface Interface {
  /** Every account in rotation order, with what the settings page shows of it. */
  readonly info: () => Effect.Effect<Info>
  /** Changes the settings given and keeps the others. Accounts saved before and left out come after those given. */
  readonly update: (settings: Update) => Effect.Effect<Info>
  /** The account and model that serve a step in place of its own, or undefined when its own do. */
  readonly route: (step: Step) => Effect.Effect<TakeOver | undefined>
  /** Whether the agent has accounts of its own. */
  readonly assigned: (agent: string | undefined) => Effect.Effect<boolean>
  /**
   * Every account free to go on in place of `from`, in rotation order, for the user to choose from: those kept out of
   * the automatic rotation included.
   */
  readonly choices: (from: Credential.ID, needs?: Needs) => Effect.Effect<Choices>
  /**
   * Sets aside the credential that served a call the provider refused for a limit, and tells whether another account
   * can take over the next attempt. Any other failure, or an unknown credential, leaves the rotation as it is.
   */
  readonly rotate: (
    credentialID: Credential.ID | undefined,
    reason: AIError["reason"],
    needs?: Needs,
  ) => Effect.Effect<boolean>
  /** Whether an account can take over from `from` on its own now. */
  readonly ready: (from: Credential.ID, needs?: Needs) => Effect.Effect<boolean>
  /** Whether the account that takes over from `from` belongs to another provider. */
  readonly leaves: (from: Credential.ID, needs?: Needs) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AccountRotation") {}

/** How long providers keep a conversation cached between two steps. */
const CACHE_MS = 5 * 60 * 1000
/** An account that served a step this recently is taken to be at work. */
const BUSY_MS = 2 * 60 * 1000
/** How much a Session at work on an account weighs against what the account has used, in percent of its limit. */
const BUSY_WEIGHT = 15

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const limits = yield* AccountLimits.Service
    const credentials = yield* Credential.Service
    const integrations = yield* Integration.Service
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const usage = yield* AccountUsage.Service
    const location = yield* Location.Service
    // The same for every worktree of a repository.
    const project = location.project.canonical

    // The text models each integration's accounts can serve, in catalog order, those the user hid last.
    const modelsByIntegration = Effect.fnUntraced(function* () {
      const byIntegration = new Map<string, Model.Info[]>()
      for (const model of yield* models.available()) {
        if (!Model.supportsText(model)) continue
        const integrationID = (yield* providers.get(model.providerID))?.integrationID ?? model.providerID
        const list = byIntegration.get(integrationID) ?? []
        list.push(model)
        byIntegration.set(integrationID, list)
      }
      const hidden = new Set((yield* limits.settings()).hidden?.map(named))
      return new Map(
        [...byIntegration].map(([integrationID, list]) => [
          integrationID,
          list.toSorted((a, b) => Number(hidden.has(named(a))) - Number(hidden.has(named(b)))),
        ]),
      )
    })

    const accounts = Effect.fnUntraced(function* (listed: { readonly has: (integrationID: string) => boolean }) {
      const settings = yield* limits.settings()
      // The last one listed is the default one, whose endpoint the provider calls.
      const openai = yield* credentials.list(OPENAI)
      const apart = new Set(
        openai.filter((item) => endpoint(item.value) !== endpoint(openai.at(-1)!.value)).map((item) => item.id),
      )
      const stored = (yield* integrations.list())
        .filter((integration) => listed.has(integration.id))
        .flatMap((integration) =>
          integration.connections.flatMap((connection) =>
            connection.type === "credential"
              ? [{ integration, connection: connection as Extract<typeof connection, { type: "credential" }> }]
              : [],
          ),
        )
      return order(
        stored.map(({ integration, connection }) => ({
          credentialID: connection.id,
          integrationID: integration.id,
          provider: integration.name,
          label: connection.label,
          method: connection.method,
          needsAuth: connection.status !== undefined,
          needsDefault: apart.has(connection.id),
          able: connection.status === undefined && !apart.has(connection.id),
        })),
        settings,
      )
    })

    const info = Effect.fn("AccountRotation.info")(function* () {
      const byIntegration = yield* modelsByIntegration()
      const settings = yield* limits.settings()
      // An account whose provider lists no model yet, such as one waiting for its sign-in, is shown all the same: the
      // page is where the user finds out why.
      const known = new Set([
        ...byIntegration.keys(),
        ...(yield* providers.all()).map((provider) => provider.integrationID ?? provider.id),
      ])
      const entries = yield* Effect.forEach(yield* accounts(known), (account) =>
        limits.until(account.credentialID).pipe(
          Effect.map((until) => ({
            credentialID: account.credentialID,
            integrationID: account.integrationID,
            provider: account.provider,
            label: account.label,
            method: account.method,
            enabled: account.enabled,
            ...(account.model === undefined ? {} : { model: account.model }),
            ...(until === undefined ? {} : { limitedUntil: until }),
            ...(account.needsAuth ? { needsAuth: true } : {}),
            ...(account.needsDefault ? { needsDefault: true } : {}),
          })),
        ),
      )
      return {
        enabled: settings.enabled,
        entries,
        agents: settings.agents ?? {},
        project,
        spread: settings.spread ?? true,
        hidden: settings.hidden ?? [],
        models: Object.fromEntries(
          [...byIntegration].map(([integrationID, list]) => [
            integrationID,
            list.filter(offered).map((model) => ({
              ref: Model.Ref.make({ providerID: model.providerID, id: model.id }),
              name: model.name,
              variants: model.variants.map((variant) => variant.id),
            })),
          ]),
        ),
      } satisfies Info
    })

    const free = (account: { readonly credentialID: Credential.ID }) =>
      limits.until(account.credentialID).pipe(Effect.map((until) => until === undefined))

    // The agent's own accounts that can serve it, in order. One removed or signed out since, or whose model is gone, is
    // left out; an agent left without any follows the general order again.
    const given = Effect.fnUntraced(function* (
      agent: string | undefined,
      list: ReadonlyArray<{ credentialID: Credential.ID; integrationID: Integration.ID; able: boolean }>,
      byIntegration: ReadonlyMap<string, Model.Info[]>,
    ) {
      if (agent === undefined) return []
      const saved = (yield* limits.settings()).agents ?? {}
      return (saved[`${project}#${agent}`] ?? saved[agent] ?? []).flatMap((entry): TakeOver[] => {
        const account = list.find((item) => item.credentialID === entry.credentialID)
        if (!account?.able) return []
        return offer(account, entry.model, byIntegration)
      })
    })

    // The least used of several accounts. What an account has used is what its provider last reported; one that
    // reports nothing counts as unused, and Sessions at work on it now count for both.
    const lightest = Effect.fnUntraced(function* (list: ReadonlyArray<TakeOver>, sessionID: string) {
      if (list.length < 2) return list[0]
      const now = yield* Clock.currentTimeMillis
      const known = yield* usage.list()
      const load = (account: TakeOver) =>
        Math.max(
          0,
          ...(known.find((item) => item.credentialID === account.credentialID)?.windows ?? []).map(
            (window) => window.usedPercent,
          ),
        ) +
        BUSY_WEIGHT *
          [...limits.served].filter(
            ([id, served]) =>
              id !== sessionID && served.credentialID === account.credentialID && now - served.at < BUSY_MS,
          ).length
      return list
        .map((account) => ({ account, load: load(account) }))
        .reduce((best, item) => (item.load < best.load ? item : best)).account
    })

    const find = Effect.fnUntraced(function* (step: Step, last: AccountLimits.Served | undefined) {
      const settings = yield* limits.settings()
      const byIntegration = yield* modelsByIntegration()
      const list = yield* accounts(byIntegration)
      const mine = {
        integrationID: step.integrationID,
        model: step.model,
        ...(step.variant === undefined ? {} : { variant: step.variant }),
      }
      const from = step.credentialID
      const own = list.find((account) => account.credentialID === from)
      const freeNow = from === undefined || (!own?.needsDefault && (yield* free({ credentialID: from })))
      const isLast = (item: TakeOver) => item.credentialID === last?.credentialID && key(item) === last.model
      const relief = Effect.gen(function* () {
        const account = step.relief && list.find((item) => item.credentialID === step.relief?.credentialID)
        if (!step.relief || !account?.able || !(yield* free(account))) return undefined
        return offer(account, step.relief.model, byIntegration)[0]
      })
      // In the user's own conversation, the reasoning level they picked for the model wins over the agent's.
      const assigned = (yield* given(step.agent, list, byIntegration)).map((item) =>
        !step.child && step.variant !== undefined && sameModel(item, mine) ? { ...item, variant: step.variant } : item,
      )
      if (assigned.length > 0) {
        const named = assigned.some((item) => sameModel(item, mine) && (!step.pinned || item.credentialID === from))
        // In the user's own conversation, another model or account they picked wins while it lasts.
        if (!step.child && !named && freeNow) return undefined
        const able = (yield* Effect.filter(assigned, free)).filter(
          (item) => !step.images || Model.seesImages(item.model),
        )
        if (step.aside) {
          const same = able.find((item) => item.integrationID === mine.integrationID)
          return same ? { ...mine, credentialID: same.credentialID } : (able[0] ?? (yield* relief) ?? assigned[0])
        }
        if (able.length === 0) return (yield* relief) ?? assigned[0]
        const kept = able.find(isLast)
        if (kept) return kept
        const first =
          (step.child
            ? undefined
            : (able.find((item) => sameModel(item, mine) && item.credentialID === from) ??
              able.find((item) => sameModel(item, mine)))) ?? able[0]!
        if (!step.child || settings.spread === false) return first
        return yield* lightest(
          able.filter((item) => sameModel(item, first)),
          step.sessionID,
        )
      }
      // Sharing the work out changes nothing of whose limit it is: it goes on with the rotation off.
      const shares = step.child && settings.spread !== false
      if (from === undefined || (!settings.enabled && !shares)) return undefined
      // Only accounts of the same kind: a subscription's work never goes to a key that is billed by use.
      const peer = (account: (typeof list)[number]) =>
        account.integrationID === mine.integrationID && account.method === own?.method
      const usable = yield* Effect.filter(
        list.filter((account) => account.enabled && account.able && (settings.enabled || peer(account))),
        free,
      )
      if (last?.credentialID === from && freeNow) return undefined
      const offers = usable
        .filter((account) => account.credentialID !== from)
        .flatMap((account): TakeOver[] => {
          if (account.integrationID === mine.integrationID) return [{ ...mine, credentialID: account.credentialID }]
          const served = serving(byIntegration.get(account.integrationID) ?? [], account.model, step)
          return served ? [{ credentialID: account.credentialID, integrationID: account.integrationID, ...served }] : []
        })
      // The user chose the Session's model: another provider's gives way to it as soon as its account is free.
      const kept = offers.find((item) => isLast(item) && (!freeNow || item.integrationID === mine.integrationID))
      if (kept) return kept
      if (!freeNow) return settings.enabled ? (offers[0] ?? (yield* relief)) : undefined
      if (!shares) return undefined
      const peers = usable.filter((account) => account.credentialID !== from && peer(account))
      return yield* lightest(
        [from, ...peers.map((account) => account.credentialID)].map((credentialID) => ({ ...mine, credentialID })),
        step.sessionID,
      )
    })

    const route = Effect.fn("AccountRotation.route")(function* (step: Step) {
      if (step.aside) return yield* find(step, undefined)
      const now = yield* Clock.currentTimeMillis
      const basis = `${step.agent ?? ""} ${step.credentialID ?? ""} ${key(step)}`
      const last = limits.served.get(step.sessionID)
      const found = yield* find(step, last && last.basis === basis && now - last.at < CACHE_MS ? last : undefined)
      const credentialID = found?.credentialID ?? step.credentialID
      if (credentialID === undefined) return undefined
      limits.served.set(step.sessionID, {
        credentialID,
        ...(step.credentialID === undefined ? {} : { own: step.credentialID }),
        model: key(found ?? step),
        basis,
        at: now,
      })
      // Only the last minutes matter, so records of Sessions gone quiet are dropped as others come in.
      for (const [id, item] of limits.served) if (now - item.at >= CACHE_MS) limits.served.delete(id)
      return found && (found.credentialID !== step.credentialID || key(found) !== key(step)) ? found : undefined
    })

    const choices = Effect.fn("AccountRotation.choices")(function* (from: Credential.ID, needs?: Needs) {
      const byIntegration = yield* modelsByIntegration()
      const list = yield* accounts(byIntegration)
      const limited = list.find((account) => account.credentialID === from)
      const others = yield* Effect.filter(
        list.filter((account) => account.credentialID !== from && account.able),
        free,
      )
      const assigned = yield* given(needs?.agent, list, byIntegration)
      const awaited = yield* Effect.forEach(
        assigned.length > 0
          ? assigned
          : list.filter((account) => account.credentialID === from || (account.enabled && account.able)),
        (account) => limits.until(account.credentialID),
      )
      const ends = awaited.filter((until) => until !== undefined)
      const choose = (account: (typeof list)[number]): Choice[] => {
        const shown = {
          credentialID: account.credentialID,
          integrationID: account.integrationID,
          provider: account.provider,
          label: account.label,
        }
        // The Session keeps its model on another account of the same provider.
        if (account.integrationID === limited?.integrationID) return [{ ...shown, blind: false }]
        const models = byIntegration.get(account.integrationID) ?? []
        const served = serving(models, account.model, needs)
        if (served) return [{ ...shown, ...served, blind: false }]
        const blind = serving(models, account.model)
        return blind ? [{ ...shown, ...blind, blind: true }] : []
      }
      const known = yield* usage.list()
      const resumes = yield* Effect.forEach(
        list.filter((account) => account.method !== "key" && account.able),
        Effect.fnUntraced(function* (account) {
          const until = yield* limits.until(account.credentialID)
          if (until === undefined) return []
          // The refusal may not say when the limit lifts, or name the 5-hour window while the week is used up too.
          const resets = (known.find((item) => item.credentialID === account.credentialID)?.windows ?? []).flatMap(
            (window) =>
              window.model === undefined && window.usedPercent >= 100 && window.resetsAt !== undefined
                ? [window.resetsAt]
                : [],
          )
          return choose(account)
            .filter((choice) => !choice.blind)
            .map((choice) => ({ ...choice, at: Math.max(until, ...resets) }))
        }),
      )
      return {
        from: limited?.label,
        ...(ends.length === 0 ? {} : { back: Math.min(...ends) }),
        accounts: others.flatMap(choose),
        resumes: resumes.flat().toSorted((a, b) => a.at - b.at),
      }
    })

    // The accounts able to take over from `from`, the next one first unless they are the agent's own.
    const relays = Effect.fnUntraced(function* (from: Credential.ID, needs?: Needs) {
      // Whatever model the next attempt runs on, any account able to take over is enough to retry at once.
      const byIntegration = yield* modelsByIntegration()
      const list = yield* accounts(byIntegration)
      const limited = list.find((account) => account.credentialID === from)
      const assigned = yield* given(needs?.agent, list, byIntegration)
      if (assigned.length > 0) {
        const able = assigned.filter((item) => !needs?.images || Model.seesImages(item.model))
        return { limited, own: true, able: yield* Effect.filter(able, free) }
      }
      const own = list.find((account) => account.credentialID === needs?.own)
      if (own?.able && own.credentialID !== from && (yield* free(own))) return { limited, own: false, able: [own] }
      if (!(yield* limits.settings()).enabled) return { limited, own: false, able: [] }
      const able = list.filter(
        (account) =>
          account.credentialID !== from &&
          account.enabled &&
          account.able &&
          // `route` skips it too: retrying for it would come back to the limited account at once, again and again.
          (account.integrationID === limited?.integrationID ||
            serving(byIntegration.get(account.integrationID) ?? [], account.model, needs) !== undefined),
      )
      return { limited, own: false, able: yield* Effect.filter(able, free) }
    })

    const ready = Effect.fn("AccountRotation.ready")(function* (from: Credential.ID, needs?: Needs) {
      return (yield* relays(from, needs)).able.length > 0
    })

    return Service.of({
      info,
      update: Effect.fn("AccountRotation.update")(function* (settings) {
        const saved = yield* limits.settings()
        const placed = new Set(settings.entries?.map((entry) => entry.credentialID))
        const stored = new Set((yield* credentials.all()).map((credential) => credential.id))
        yield* limits.save({
          ...saved,
          ...settings,
          entries: [
            ...(settings.entries ?? []),
            ...saved.entries.filter((entry) => !placed.has(entry.credentialID) && stored.has(entry.credentialID)),
          ],
          agents: Object.fromEntries(
            Object.entries({ ...saved.agents, ...settings.agents }).flatMap(([agent, choices]) =>
              choices === null ? [] : [[agent, choices]],
            ),
          ),
        })
        return yield* info()
      }),
      route,
      assigned: Effect.fn("AccountRotation.assigned")(function* (agent) {
        const byIntegration = yield* modelsByIntegration()
        return (yield* given(agent, yield* accounts(byIntegration), byIntegration)).length > 0
      }),
      choices,
      rotate: Effect.fn("AccountRotation.rotate")(function* (credentialID, reason, needs) {
        if (credentialID === undefined || !AccountLimits.isLimit(reason)) return false
        yield* limits.mark(credentialID, reason)
        return yield* ready(credentialID, needs)
      }),
      ready,
      leaves: Effect.fn("AccountRotation.leaves")(function* (from, needs) {
        const { limited, own, able } = yield* relays(from, needs)
        // Which of its own accounts an agent goes on with depends on the step, so all of them have to be elsewhere.
        const next = own ? able : able.slice(0, 1)
        return (
          limited !== undefined &&
          next.length > 0 &&
          next.every((account) => account.integrationID !== limited.integrationID)
        )
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    AccountLimits.node,
    AccountUsage.node,
    Credential.node,
    Integration.node,
    Location.node,
    Provider.node,
    Model.node,
  ],
})

const OPENAI = Integration.ID.make("openai")

/**
 * What an OpenAI account signs in to: the API with a key, Codex's own address, or the API with a ChatGPT sign-in. The
 * provider's address, models and prices are those of its default account, so an account of another kind cannot serve.
 */
const endpoint = (value: Credential.Value) => {
  if (value.type !== "oauth") return "key"
  return value.methodID === "chatgpt-token-sharing" ? "sharing" : "codex"
}

const named = (model: Model.Ref | Model.Info) => `${model.providerID}/${model.id}`

const key = (item: Pick<TakeOver, "model" | "variant">) =>
  `${item.model.providerID}/${item.model.id}#${item.variant ?? ""}`

const sameModel = (a: Pick<TakeOver, "model">, b: Pick<TakeOver, "model">) =>
  a.model.providerID === b.model.providerID && a.model.id === b.model.id

/** Not one its provider has retired, which only the conversations that already use it keep. */
const offered = (model: Model.Info) => model.status !== "deprecated"

/** The reasoning level saved for a model, unless the model no longer has it: asking for it would fail the step. */
const level = (model: Model.Info, variant: Model.VariantID | undefined) =>
  model.variants.some((item) => item.id === variant) ? { variant } : {}

/** The account serving this very model, when its provider still has it. */
function offer(
  account: { readonly credentialID: Credential.ID; readonly integrationID: Integration.ID },
  ref: Model.Ref,
  byIntegration: ReadonlyMap<string, Model.Info[]>,
): TakeOver[] {
  const model = byIntegration
    .get(account.integrationID)
    ?.find((item) => item.providerID === ref.providerID && item.id === ref.id)
  if (!model) return []
  return [
    {
      credentialID: account.credentialID,
      integrationID: account.integrationID,
      model,
      ...level(model, ref.variant),
    },
  ]
}

/**
 * The model an account serves another provider's Session with: the one chosen for it, else its provider's first. When
 * the Session needs images, a model that cannot see them gives way to the first that can.
 */
function serving(models: ReadonlyArray<Model.Info>, chosen: Model.Ref | undefined, needs?: Needs) {
  const able = needs?.images ? models.filter(Model.seesImages) : models
  const found = chosen && able.find((item) => item.providerID === chosen.providerID && item.id === chosen.id)
  const model = found ?? able.find(offered) ?? able[0]
  if (!model) return undefined
  return { model, ...(found ? level(found, chosen?.variant) : {}) }
}

/**
 * Accounts in rotation order: those the user placed first, in the saved order, with their switch and model; then the
 * others, switched on, in the order their providers list them. Saved entries of removed accounts are dropped.
 */
export function order<A extends { readonly credentialID: Credential.ID }>(
  stored: ReadonlyArray<A>,
  settings: Settings,
): Array<A & { readonly enabled: boolean; readonly model?: Model.Ref }> {
  const byID = new Map(stored.map((account) => [account.credentialID as string, account]))
  const placed = settings.entries.flatMap((entry) => {
    const account = byID.get(entry.credentialID)
    if (!account) return []
    byID.delete(entry.credentialID)
    return [{ ...account, enabled: entry.enabled, ...(entry.model === undefined ? {} : { model: entry.model }) }]
  })
  return [...placed, ...[...byID.values()].map((account) => ({ ...account, enabled: true }))]
}
