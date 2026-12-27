export * as AccountRotation from "./account-rotation.js"

// Fork (see FORK.md): which stored account takes over a Session whose account reached a limit. Every stored account
// of a provider that serves models takes part, whatever its provider, in the order the user saved (an account the
// user never placed comes after, in the order its provider lists it), unless the user switched it off. An account
// set aside for a limit, waiting for a new sign-in, or with no model to serve is skipped. The account that takes over
// keeps the Session's model when it belongs to the same provider, and otherwise serves the model chosen for it in
// the rotation settings, or its provider's first model.

import { AccountRotation as Schema } from "@opencode/schema/account-rotation"
import type { Credential } from "@opencode/schema/credential"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer } from "effect"
import type { AIError } from "@opencode/ai/effect"
import { AccountLimits } from "./account-limits.js"
import { Integration } from "./integration.js"
import { Model } from "./model.js"
import { Provider } from "./provider.js"

export type Info = Schema.Info
export type Settings = Schema.Settings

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

export interface Choices {
  /** The limited account's name. */
  readonly from: string | undefined
  readonly accounts: ReadonlyArray<Choice>
}

export interface Interface {
  /** Every account in rotation order, with what the settings page shows of it. */
  readonly info: () => Effect.Effect<Info>
  /** Saves the rotation order and switches. Accounts left out keep their default place after the others. */
  readonly update: (settings: Settings) => Effect.Effect<Info>
  /**
   * The first account of the rotation that can take over from `from`, a credential that is limited. `current` is the
   * model the Session runs on, kept when the account taking over belongs to the same provider.
   */
  readonly takeOver: (
    from: Credential.ID,
    current: { readonly integrationID: Integration.ID; readonly model: Model.Info; readonly variant?: Model.VariantID },
    needs?: Needs,
  ) => Effect.Effect<TakeOver | undefined>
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
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AccountRotation") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const limits = yield* AccountLimits.Service
    const integrations = yield* Integration.Service
    const providers = yield* Provider.Service
    const models = yield* Model.Service

    // The text models each integration's accounts can serve, in catalog order.
    const modelsByIntegration = Effect.fnUntraced(function* () {
      const byIntegration = new Map<string, Model.Info[]>()
      for (const model of yield* models.available()) {
        if (!Model.supportsText(model)) continue
        const integrationID = (yield* providers.get(model.providerID))?.integrationID ?? model.providerID
        const list = byIntegration.get(integrationID) ?? []
        list.push(model)
        byIntegration.set(integrationID, list)
      }
      return byIntegration
    })

    const accounts = Effect.fnUntraced(function* (byIntegration: ReadonlyMap<string, Model.Info[]>) {
      const settings = yield* limits.settings()
      const stored = (yield* integrations.list())
        .filter((integration) => byIntegration.has(integration.id))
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
        })),
        settings,
      )
    })

    const info = Effect.fn("AccountRotation.info")(function* () {
      const byIntegration = yield* modelsByIntegration()
      const settings = yield* limits.settings()
      const entries = yield* Effect.forEach(yield* accounts(byIntegration), (account) =>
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
          })),
        ),
      )
      return {
        enabled: settings.enabled,
        entries,
        models: Object.fromEntries(
          [...byIntegration].map(([integrationID, list]) => [
            integrationID,
            list.map((model) => ({
              ref: Model.Ref.make({ providerID: model.providerID, id: model.id }),
              name: model.name,
            })),
          ]),
        ),
      } satisfies Info
    })

    const takeOver = Effect.fn("AccountRotation.takeOver")(function* (
      from: Credential.ID,
      current: {
        readonly integrationID: Integration.ID
        readonly model: Model.Info
        readonly variant?: Model.VariantID
      },
      needs?: Needs,
    ) {
      if (!(yield* limits.settings()).enabled) return undefined
      const byIntegration = yield* modelsByIntegration()
      for (const account of yield* accounts(byIntegration)) {
        if (account.credentialID === from || !account.enabled || account.needsAuth) continue
        if ((yield* limits.until(account.credentialID)) !== undefined) continue
        if (account.integrationID === current.integrationID)
          return {
            credentialID: account.credentialID,
            integrationID: account.integrationID,
            model: current.model,
            variant: current.variant,
          }
        const served = serving(byIntegration.get(account.integrationID) ?? [], account.model, needs)
        if (!served) continue
        return { credentialID: account.credentialID, integrationID: account.integrationID, ...served }
      }
      return undefined
    })

    const choices = Effect.fn("AccountRotation.choices")(function* (from: Credential.ID, needs?: Needs) {
      const byIntegration = yield* modelsByIntegration()
      const list = yield* accounts(byIntegration)
      const limited = list.find((account) => account.credentialID === from)
      const free = yield* Effect.filter(list, (account) =>
        account.credentialID === from || account.needsAuth
          ? Effect.succeed(false)
          : limits.until(account.credentialID).pipe(Effect.map((until) => until === undefined)),
      )
      return {
        from: limited?.label,
        accounts: free.flatMap((account): Choice[] => {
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
        }),
      }
    })

    return Service.of({
      info,
      update: Effect.fn("AccountRotation.update")(function* (settings) {
        yield* limits.save(settings)
        return yield* info()
      }),
      takeOver,
      choices,
      rotate: Effect.fn("AccountRotation.rotate")(function* (credentialID, reason, needs) {
        if (credentialID === undefined || !AccountLimits.isLimit(reason)) return false
        yield* limits.mark(credentialID, reason)
        // Whatever model the next attempt runs on, any account able to take over is enough to retry at once.
        const byIntegration = yield* modelsByIntegration()
        if (!(yield* limits.settings()).enabled) return false
        const list = yield* accounts(byIntegration)
        const from = list.find((account) => account.credentialID === credentialID)
        for (const account of list) {
          if (account.credentialID === credentialID || !account.enabled || account.needsAuth) continue
          // `takeOver` skips it too: retrying for it would come back to the limited account at once, again and again.
          if (
            account.integrationID !== from?.integrationID &&
            !serving(byIntegration.get(account.integrationID) ?? [], account.model, needs)
          )
            continue
          if ((yield* limits.until(account.credentialID)) === undefined) return true
        }
        return false
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [AccountLimits.node, Integration.node, Provider.node, Model.node],
})

/**
 * The model an account serves another provider's Session with: the one chosen for it, else its provider's first. When
 * the Session needs images, a model that cannot see them gives way to the first that can.
 */
function serving(models: ReadonlyArray<Model.Info>, chosen: Model.Ref | undefined, needs?: Needs) {
  const able = needs?.images ? models.filter(Model.seesImages) : models
  const found = chosen && able.find((item) => item.providerID === chosen.providerID && item.id === chosen.id)
  const model = found ?? able[0]
  if (!model) return undefined
  return { model, ...(found && chosen?.variant !== undefined ? { variant: chosen.variant } : {}) }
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
