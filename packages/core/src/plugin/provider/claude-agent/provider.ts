export * as ClaudeProvider from "./provider.js"

import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema, Stream } from "effect"
import { IntegrationConnection } from "../../../integration/connection.js"
import { Model } from "../../../model.js"
import { Credential } from "../../../credential.js"
import { Provider } from "../../../provider.js"
import type { ClaudeIO } from "./claude/io.js"
import type { ClaudeProbe } from "./claude/probe.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import type { ClaudeStatus } from "./claude/status.js"

export const ID = Provider.ID.claudeAgent
export const PACKAGE = "@opencode/claude-agent"

// The model list we keep between starts, so opencode can list models without running `claude`
const CatalogModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  efforts: Schema.Array(Schema.String),
  contextWindow: Schema.optionalKey(Schema.Number),
  resolvedModel: Schema.optionalKey(Schema.String),
  hidden: Schema.optionalKey(Schema.Boolean),
})
type CatalogModel = typeof CatalogModel.Type
const Catalog = Schema.Struct({
  priceSource: Schema.optionalKey(Provider.ID),
  models: Schema.Array(CatalogModel),
  // Fork (see FORK.md): the context windows chats measured on the exact versions `versions` offers.
  windows: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
})
type Catalog = typeof Catalog.Type
const CATALOG_KEY = "models"
// Fork (see FORK.md): the connection that last needed a sign-in, whichever project found out.
export const PROBLEM_KEY = "needs-auth"

// Mantle is Bedrock serving Anthropic's API, and opencode drops most of its `anthropic.…` IDs from Bedrock's list,
// so it uses Anthropic's prices.
const PRICE_SOURCES: Partial<Record<NonNullable<AccountInfo["apiProvider"]>, Provider.ID>> = {
  firstParty: Provider.ID.anthropic,
  anthropicAws: Provider.ID.anthropic,
  anthropicGoogleCloud: Provider.ID.anthropic,
  mantle: Provider.ID.anthropic,
  bedrock: Provider.ID.amazonBedrock,
  vertex: Provider.ID.googleVertex,
  foundry: Provider.ID.azure,
}

export const register = Effect.fn("ClaudeProvider.register")(function* (
  ctx: Context,
  status: ClaudeStatus.Interface,
  io: ClaudeIO.Interface,
) {
  const saved = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
  const current = { catalog: Option.getOrElse(saved, (): Catalog => ({ models: [] })) }

  yield* ctx.provider.transform((editor) => {
    const source = current.catalog.priceSource
    // Subscriptions still use Anthropic’s family metadata, but never its API prices.
    const catalog = editor.get(source ?? Provider.ID.anthropic)?.models
    editor.add({
      info: {
        id: ID,
        name: "Claude Code",
        activation: "auto",
        package: Provider.aisdk(PACKAGE),
      },
      models: withVersions(
        current.catalog.models.map((model) => toModel(model, catalog, !!source)),
        versions(current.catalog, catalog, !!source),
      ),
    })
  })

  const checked = new Set<string>()
  yield* status.updates.pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        // Another project folder may have saved IDs since this one loaded
        const stored = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
        const previous = Option.getOrElse(stored, () => current.catalog)
        // A live switch only measures one window. Its process's startup list may already be stale.
        const next = { priceSource: previous.priceSource, models: previous.models, windows: previous.windows }
        if (state.type === "ready") {
          const baseURL = (yield* connection(ctx)).ANTHROPIC_BASE_URL ?? io.env().ANTHROPIC_BASE_URL
          next.priceSource = priceSource(state.probe.account, baseURL)
          next.models = fromClaude(state.probe.models, previous.models)
        }
        const context = state.context
        if (context) {
          // The chat and the picker can use different IDs for the same model.
          const resolved = next.models.find((model) => model.id === context.id)?.resolvedModel
          next.models = next.models.map((model) =>
            model.id === context.id || (resolved !== undefined && model.resolvedModel === resolved)
              ? { ...model, contextWindow: context.window }
              : model,
          )
          if (!next.models.some((model) => model.id === context.id && !model.hidden))
            next.windows = { ...next.windows, [context.id]: context.window }
        }
        const unknown = next.models.filter(
          (model) => !model.hidden && model.contextWindow === undefined && !checked.has(model.id),
        )
        if (state.type === "ready" && state.fromChat && unknown.length > 0) {
          for (const model of unknown) checked.add(model.id)
          yield* status.refresh().pipe(Effect.forkScoped)
        }
        if (JSON.stringify(next) === JSON.stringify(current.catalog)) return
        current.catalog = next
        yield* ctx.storage.set(CATALOG_KEY, current.catalog)
        yield* ctx.provider.reload()
      }),
    ),
    Effect.forkScoped,
  )

  // Without a saved list there is no model to pick, so the first message that would fill it can never be sent.
  // Fork: an account known to need a sign-in is checked again too, or this project would show it as working.
  const active = yield* ctx.integration.connection.active(ID)
  if (!active) return
  const broken = (yield* ctx.storage.get(PROBLEM_KEY)) === IntegrationConnection.key(active)
  if (current.catalog.models.length === 0 || broken) yield* status.refresh().pipe(Effect.forkScoped)
})

/** What the provider's settings pass to Claude Code, whichever account is active. */
export const settings = Effect.fn("ClaudeProvider.settings")(function* (ctx: Context) {
  const provider = yield* ctx.provider.get({ providerID: ID }).pipe(Effect.option)
  if (Option.isNone(provider)) return {}
  const info = provider.value.data
  return ClaudeQueryOptions.connectionEnv({ settings: info.settings, headers: info.headers, body: info.body })
})

export const connection = Effect.fn("ClaudeProvider.connection")(function* (ctx: Context) {
  // Fork (see FORK.md): the login check and the model list are the active account's.
  const active = yield* ctx.integration.connection.active(ID)
  return yield* account(
    ctx,
    active ? yield* ctx.integration.connection.resolve(active).pipe(Effect.orElseSucceed(() => undefined)) : undefined,
  )
})

/** Fork (see FORK.md): what runs Claude Code as an account. A subscription is signed in to a folder of its own. */
export const account = Effect.fn("ClaudeProvider.account")(function* (
  ctx: Context,
  credential: Credential.Value | undefined,
) {
  const env = yield* settings(ctx)
  const folder =
    credential?.type === "oauth" && credential.methodID === "claude-subscription"
      ? credential.metadata?.configDir
      : undefined
  return typeof folder === "string" ? { ...env, CLAUDE_CONFIG_DIR: folder } : env
})

export const configDirs = Effect.fn("ClaudeProvider.configDirs")(function* (ctx: Context) {
  const provider = yield* ctx.provider.get({ providerID: ID }).pipe(Effect.option)
  if (Option.isNone(provider)) return []
  return ClaudeQueryOptions.configDirs(provider.value.data.settings?.configDir)
})

// Claude Code lists Fable under whatever name the chat was started with, and each account caches its own list, while a
// chat or the config may hold any ID that was ever listed. So no ID is dropped, and a model already offered under one
// ID keeps it when Claude Code lists it under another.
// Chat initialization lists models without windows, so keep the saved measurements.
function fromClaude(models: readonly ClaudeProbe.Model[], saved: readonly CatalogModel[]): CatalogModel[] {
  // "default" follows Claude Code's own default, which can change under a running opencode session
  const listed = models.filter((model) => model.value !== "default")
  const result = new Map<string, CatalogModel>()
  for (const model of listed) {
    const own = saved.find((item) => item.id === model.value)
    const offered =
      own && !own.hidden
        ? undefined
        : saved.find(
            (item) =>
              !item.hidden &&
              item.resolvedModel !== undefined &&
              item.resolvedModel === model.resolvedModel &&
              // An alias that is still listed has moved to another version, and this row is the old one
              !listed.some((other) => other.value === item.id),
          )
    const entry = {
      id: model.value,
      name: model.displayName,
      efforts: model.supportedEffortLevels ?? [],
      contextWindow: model.contextWindow ?? (offered ?? own)?.contextWindow,
      resolvedModel: model.resolvedModel,
    }
    if (offered) result.set(offered.id, { ...entry, id: offered.id })
    result.set(entry.id, offered ? { ...entry, hidden: true } : entry)
  }
  for (const model of saved) {
    if (!result.has(model.id)) result.set(model.id, { ...model, hidden: true })
  }
  return [...result.values()]
}

// A subscription covers usage, and a custom base URL or an enterprise gateway can bill anything, so they show no cost.
function priceSource(account: AccountInfo, baseURL: string | undefined) {
  if (baseURL) return
  if (account.apiProvider === undefined) return
  if (account.apiProvider === "firstParty" && account.apiKeySource === undefined) return
  return PRICE_SOURCES[account.apiProvider]
}

// Claude Code's model list names a model by its `/model` picker label: "Opus 5.5", "Fable", "Sonnet 4.6 (1M context)".
// Every other provider says "Claude Opus 5.5", so a label that starts with a family gets the brand. A label that
// doesn't is a raw ID (`us.anthropic.claude-opus-4-6-v1` on Bedrock, Vertex or Foundry), a name the user set in
// `ANTHROPIC_DEFAULT_*_MODEL_NAME`, or one Anthropic's server sent, and stays as Claude Code gave it.
const FAMILY_LABEL = /^(Opus|Sonnet|Haiku|Fable|Mythos)\b/
const FAMILY_ALIAS = new RegExp(FAMILY_LABEL.source, "i")

function modelName(label: string) {
  return FAMILY_LABEL.test(label) ? `Claude ${label}` : label
}

// Fork (see FORK.md): Claude Code lists a family once, under an alias such as `opus` that moves to each new version.
// The alias says which version it stands for, and the family's versions are offered next to it: Claude Code runs any
// of them by its full ID. A Bedrock, Vertex or Foundry ID has another shape, so those accounts keep their own list.
const VERSION = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d{1,2}(?:-\d{1,2})?)$/
const EFFORTS = ["low", "medium", "high", "xhigh", "max"]
// What every version takes at least. A chat measures the real window as it starts.
const VERSION_WINDOW = 200_000

const versionName = (version: RegExpExecArray) =>
  `Claude ${version[1].charAt(0).toUpperCase()}${version[1].slice(1)} ${version[2].replace("-", ".")}`

const isAlias = (id: string) => FAMILY_ALIAS.exec(id)?.[0] === id

/** The versions of the families the account lists, newest first. */
function versions(
  saved: Catalog,
  catalog: ReadonlyMap<string, Model.Info> | undefined,
  billable: boolean,
): Model.Info[] {
  const aliases = saved.models.filter((model) => !model.hidden && isAlias(model.id))
  const current = new Map(aliases.map((model) => [model.resolvedModel ?? "", model]))
  const shown = new Set(saved.models.filter((model) => !model.hidden).map((model) => model.id))
  return [...new Set([...current.keys(), ...(catalog?.keys() ?? [])])]
    .flatMap((id) => {
      const version = VERSION.exec(id)
      const listed = catalog?.get(id)
      if (!version || shown.has(id) || listed?.status === "deprecated") return []
      if (!aliases.some((model) => VERSION.exec(model.resolvedModel ?? "")?.[1] === version[1])) return []
      const alias = current.get(id)
      const model = toModel(
        {
          id,
          name: versionName(version),
          efforts: alias?.efforts ?? efforts(listed),
          contextWindow: saved.windows?.[id] ?? alias?.contextWindow ?? VERSION_WINDOW,
          resolvedModel: id,
        },
        catalog,
        billable,
      )
      return [{ ...model, time: listed?.time ?? model.time }]
    })
    .sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }))
}

// The levels Claude Code takes, for a version whose list says nothing: a budget of thinking tokens is not one.
function efforts(listed: Model.Info | undefined) {
  return EFFORTS.filter((effort) =>
    listed?.variants.some((variant) => variant.id === effort && variant.settings?.effort !== undefined),
  )
}

/** Each family's versions after its alias; a version Claude Code listed once and dropped is offered again. */
function withVersions(listed: Model.Info[], exact: Model.Info[]) {
  const ids = new Set(exact.map((model) => model.id))
  const rows = listed.filter((model) => !ids.has(model.id))
  const placed = new Set<string>()
  return rows
    .flatMap((model) => {
      if (model.status === "deprecated" || !isAlias(model.id)) return [model]
      const own = exact.filter((item) => VERSION.exec(item.id)?.[1] === model.id.toLowerCase())
      for (const item of own) placed.add(item.id)
      return [model, ...own]
    })
    .concat(exact.filter((item) => !placed.has(item.id)))
}

function toModel(
  model: CatalogModel,
  catalog: ReadonlyMap<string, Model.Info> | undefined,
  billable: boolean,
): Model.Info {
  const defaults = Model.Info.default(ID, Model.ID.make(model.id))
  const version = isAlias(model.id) && !model.hidden ? VERSION.exec(model.resolvedModel ?? "") : null
  // The 1M context version's price tiers are on the base model
  const id = (model.resolvedModel ?? model.id).replace(/\[1m\]$/, "")
  // Mantle names models `anthropic.claude-…`, and Vertex lists current models as `claude-…@default`
  const listed = catalog?.get(id) ?? catalog?.get(id.replace(/^anthropic\./, "")) ?? catalog?.get(`${id}@default`)
  const preferred = listed?.experimental?.defaultVariant
  // A saved alias or provider-qualified ID may not have an exact catalog entry.
  const family = FAMILY_ALIAS.exec(id.replace(/^.*\bclaude-(?:\d+-)*/, ""))?.[1] ?? FAMILY_ALIAS.exec(model.id)?.[1]
  return {
    ...defaults,
    name: version ? `${versionName(version)} (latest)` : modelName(model.name),
    // The SDK reports context windows before a prompt, but not output limits. 0 means unknown in OpenCode.
    limit: { context: model.contextWindow ?? 1_000_000, output: 0 },
    family: listed?.family ?? (family ? Model.Family.make(`claude-${family.toLowerCase()}`) : undefined),
    capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
    ...(preferred && model.efforts.includes(preferred) && { experimental: { defaultVariant: preferred } }),
    variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
    cost: billable ? (listed?.cost ?? []) : [],
    // opencode keeps a deprecated model out of its pickers and still runs chats on it
    status: model.hidden ? "deprecated" : defaults.status,
  }
}
