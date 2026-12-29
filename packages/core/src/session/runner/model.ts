export * as SessionRunnerModel from "./model.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { LanguageModel } from "@opencode/ai/effect"
import { Model } from "@opencode/schema/model"
import { Clock, Context, Effect, Layer, Option, Result, Schema } from "effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { AccountLimits } from "../../account-limits.js"
import { AccountRotation } from "../../account-rotation.js"
import { Agent } from "../../agent.js"
import { Identity } from "../../identity.js"
import { Integration } from "../../integration.js"
import { ModelResolver } from "../../model-resolver.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { Provider } from "../../provider.js"
import { SessionAccount } from "../account.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"

export class ModelNotSelectedError extends Schema.TaggedError<ModelNotSelectedError>()(
  "SessionRunnerModel.ModelNotSelectedError",
  { sessionID: SessionSchema.ID },
) {
  override get message() {
    return `No model is available for session ${this.sessionID}`
  }
}

export class ModelUnavailableError extends Schema.TaggedError<ModelUnavailableError>()(
  "SessionRunnerModel.ModelUnavailableError",
  { providerID: Provider.ID, modelID: Model.ID },
) {
  override get message() {
    if (this.providerID === "azure-cognitive-services")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use azure/${this.modelID} instead.`
    if (this.providerID === "google-vertex-anthropic")
      return `Model unavailable: ${this.providerID}/${this.modelID}. This provider has been deprecated; use google-vertex/${this.modelID} instead.`
    return `Model unavailable: ${this.providerID}/${this.modelID}`
  }
}
export type Error = ModelNotSelectedError | ModelUnavailableError | ModelResolver.Error
export type Resolved = ModelResolver.Resolved

export interface Request {
  readonly kind: SessionRequestKind
  readonly agent: Agent.ID
  /** Fork: the request runs on a model of its own, not the Session's. A title always does. */
  readonly aside?: boolean
}

export interface Interface {
  readonly select: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
  ) => Effect.Effect<
    { readonly info: Model.Info; readonly variant: Model.VariantID | undefined },
    ModelNotSelectedError | ModelUnavailableError | Integration.AuthorizationError
  >
  /** Availability is sampled lazily for each explicitly selected model resolution. */
  readonly resolve: (
    session: SessionSchema.Info,
    available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    request: Request,
  ) => Effect.Effect<Resolved, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunnerModel") {}

/** Builds a Resolved whose catalog identity mirrors the route model. Test or embedding seam. */
export const resolved = (
  model: LanguageModel,
  options: {
    readonly capabilities: Model.Capabilities
    readonly variant?: Model.VariantID
    readonly credentialID?: Resolved["credentialID"]
    readonly cost: Model.Info["cost"]
    readonly limit: Model.Info["limit"]
    readonly compaction?: Provider.Compaction
    readonly transport?: Provider.Transport
  },
): Resolved => ({
  model,
  ref: Model.Ref.make({
    id: Model.ID.make(model.id),
    providerID: Provider.ID.make(model.provider),
    ...(options.variant === undefined ? {} : { variant: options.variant }),
  }),
  credentialID: options.credentialID,
  capabilities: options.capabilities,
  cost: options.cost,
  limit: options.limit,
  compaction: options.compaction,
  transport: options.transport,
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const resolver = yield* ModelResolver.Service
    const agents = yield* Agent.Service
    const hooks = yield* PluginHooks.Service
    const store = yield* SessionStore.Service
    const providers = yield* Provider.Service
    const identities = yield* Identity.Service
    const limits = Option.getOrUndefined(yield* Effect.serviceOption(AccountLimits.Service))
    const rotation = Option.getOrUndefined(yield* Effect.serviceOption(AccountRotation.Service))
    // Fork (see FORK.md): another account can serve the step in place of the Session's own: the next one of the rotation
    // while its own is set aside for a limit, or one the user assigned to its agent. The Session's model and pinned
    // accounts are left as they are, so it returns to them.
    const route = Effect.fnUntraced(function* (
      own: Result.Result<Resolved, ModelResolver.Error>,
      selected: { readonly info: Model.Info; readonly variant: Model.VariantID | undefined },
      accounts: ModelResolver.Accounts,
      session: SessionSchema.Info,
      aside: boolean,
    ) {
      if (!limits || !rotation) return yield* Effect.fromResult(own)
      const resolved = Result.getOrUndefined(own)
      const integrationID =
        (yield* providers.get(selected.info.providerID))?.integrationID ?? Integration.ID.make(selected.info.providerID)
      const relief = SessionAccount.relief(session, yield* Clock.currentTimeMillis)
      const next = yield* rotation.route({
        sessionID: session.id,
        child: session.parentID !== undefined,
        aside,
        agent: (yield* agents.select(session.agent)).id,
        ...(resolved?.credentialID === undefined ? {} : { credentialID: resolved.credentialID }),
        integrationID,
        pinned: accounts[integrationID] !== undefined,
        model: selected.info,
        ...(selected.variant === undefined ? {} : { variant: selected.variant }),
        images: limits.needImages.has(session.id),
        ...(relief === undefined ? {} : { relief: { credentialID: relief.credentialID, model: relief.model } }),
      })
      if (!next) return yield* Effect.fromResult(own)
      yield* Effect.logInfo("another account serves the step", {
        from: resolved?.credentialID,
        to: next.credentialID,
        model: `${next.model.providerID}/${next.model.id}`,
      })
      return yield* resolver.resolveModel(next.model, next.variant, {
        ...accounts,
        [next.integrationID]: next.credentialID,
      })
    })
    // Location plugins populate and filter the catalog asynchronously during layer startup.
    const select = Effect.fn("SessionRunnerModel.select")(function* (
      session: SessionSchema.Info,
      available: () => Effect.Effect<ReadonlyArray<Model.Info>>,
    ) {
      const find = (ref: Model.Ref) =>
        available().pipe(
          Effect.map((models) => models.find((model) => model.providerID === ref.providerID && model.id === ref.id)),
        )
      if (session.model) {
        const info = yield* find(session.model)
        if (info) return { info, variant: session.model.variant }
        // A provider that uses an identity has no models while it is signed out, so it asks for the sign-in, as chat does.
        const named = (yield* providers.get(session.model.providerID))?.experimental?.identity
        if (named !== undefined)
          yield* identities.token(named).pipe(Effect.mapError((cause) => new Integration.AuthorizationError({ cause })))
        return yield* new ModelUnavailableError({ providerID: session.model.providerID, modelID: session.model.id })
      }
      const agent = (yield* agents.select(session.agent)).info?.model
      const preferred = agent && (yield* find(agent))
      if (preferred) return { info: preferred, variant: agent.variant }
      // The server default follows the latest Session used anywhere, so a Session without a model stays on the model
      // its last step ran on instead of moving to a newer default mid-conversation.
      const ran = yield* store.lastModel(session.id)
      const previous = ran && (yield* find(ran))
      if (previous) return { info: previous, variant: ran.variant }
      const info = yield* resolver.fallback()
      if (info) return { info, variant: undefined }
      return yield* new ModelNotSelectedError({ sessionID: session.id })
    })
    return Service.of({
      select,
      resolve: Effect.fn("SessionRunnerModel.resolve")(function* (session, available, request) {
        const selected = yield* select(session, available)
        const ref = Model.Ref.make({
          providerID: selected.info.providerID,
          id: selected.info.id,
          ...(selected.variant === undefined ? {} : { variant: selected.variant }),
        })
        const model = (yield* hooks.trigger("session", "experimental.model.resolve", {
          sessionID: session.id,
          agent: request.agent,
          kind: request.kind,
          model: ref,
        })).model
        const accounts = SessionAccount.pinned(session.metadata)
        const aside = request.kind === "title" || request.aside === true
        if (model.providerID === ref.providerID && model.id === ref.id && model.variant === ref.variant)
          return yield* route(
            // The Session's own account may be signed out while its agent's are fine.
            yield* Effect.result(resolver.resolveModel(selected.info, selected.variant, accounts)),
            selected,
            accounts,
            session,
            aside,
          )
        // Same provider only: the model may be hidden from the picker, and its credentials and hooks stay the selection's.
        const resolved = model.providerID === ref.providerID ? yield* resolver.resolve(model, accounts) : undefined
        if (resolved) return yield* route(Result.succeed(resolved), selected, accounts, session, aside)
        return yield* new ModelUnavailableError({ providerID: model.providerID, modelID: model.id })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    ModelResolver.node,
    Agent.node,
    PluginHooks.node,
    SessionStore.node,
    Provider.node,
    Identity.node,
    AccountLimits.node,
    AccountRotation.node,
  ],
})
