export * as CustomizeProviders from "./providers.js"

// CloseCode (see FORK.md): the API providers Settings › Accounts edits, in the `providers` of the same config files
// OpenCode reads. A provider keeps every field the form doesn't show. Its key goes to the credential store, never here.

import { ConfigProvider } from "@opencode/schema/config/provider"
import { Customize as Schema } from "@opencode/schema/customize"
import { isRecord } from "@opencode/util/record"
import { Effect, Result } from "effect"
import type { HttpClient } from "effect/http"
import { applyEdits, modify } from "jsonc-parser"
import type { App } from "../app.js"
import { ConfigNormalize } from "../config/normalize.js"
import { fetchModels, Rejected } from "../plugin/provider/discovery.js"

const FORMAT = { formattingOptions: { tabSize: 2, insertSpaces: true } }
const PACKAGES = {
  openai: "@opencode/ai/providers/openai-compatible",
  responses: "@opencode/ai/providers/openai-compatible/responses",
  anthropic: "@opencode/ai/providers/anthropic-compatible",
} as const

/** The providers of a config file that name their own address: the others only adjust one OpenCode knows. */
export function read(scope: Schema.Scope, value: Record<string, unknown>) {
  return Object.entries(entries(value)).flatMap(([id, item]) => {
    const settings = isRecord(item.settings) ? item.settings : {}
    if (typeof settings.baseURL !== "string") return []
    return [
      Schema.Provider.make({
        scope,
        id,
        name: typeof item.name === "string" ? item.name : id,
        url: settings.baseURL,
        api: apiOf(item.package),
        models: Object.keys(isRecord(item.models) ? item.models : {}),
        discovers: isRecord(item.discovery),
        fileKey:
          (typeof settings.apiKey === "string" && settings.apiKey !== "") ||
          (Array.isArray(item.env) && item.env.length > 0),
      }),
    ]
  })
}

/** Writes one provider into a config file's text, field by field so its comments and other fields stay. */
export function save(
  text: string,
  value: Record<string, unknown>,
  id: string,
  input: typeof Schema.ProviderInput.Type,
) {
  const current = entries(value)[id]
  const native = isRecord(value.providers) && id in value.providers
  // An entry under the older `provider` key moves to `providers` once it is edited.
  const start = native || !current ? text : set(remove(text, value, id), ["providers", id], current)
  const models = isRecord(current?.models) ? current.models : {}
  const changes: [string[], unknown][] = [
    [["name"], input.name.trim()],
    [["settings", "baseURL"], input.url.trim()],
    ...(input.api === "other" || (current && apiOf(current.package) === input.api)
      ? []
      : [[["package"], PACKAGES[input.api]] satisfies [string[], unknown]]),
    ...(input.discovery && !(isRecord(current?.discovery) && current.discovery.format === input.discovery)
      ? [[["discovery"], { format: input.discovery }] satisfies [string[], unknown]]
      : []),
    ...Object.keys(models)
      .filter((model) => !input.models.includes(model))
      .map((model): [string[], unknown] => [["models", model], undefined]),
    ...input.models.filter((model) => !(model in models)).map((model): [string[], unknown] => [["models", model], {}]),
  ]
  return changes.reduce((next, [path, field]) => set(next, ["providers", id, ...path], field), start)
}

export function remove(text: string, value: Record<string, unknown>, id: string) {
  return ["providers", "provider"].reduce((next, key) => {
    const list = value[key]
    return isRecord(list) && id in list ? set(next, [key, id], undefined) : next
  }, text)
}

/** An ID for a new provider, made from its name, that names no other one. */
export function identify(name: string, taken: ReadonlySet<string>) {
  const slug =
    name
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "provider"
  if (!taken.has(slug)) return slug
  const next = (count: number): string => (taken.has(`${slug}-${count}`) ? next(count + 1) : `${slug}-${count}`)
  return next(2)
}

/** Asks a provider for its models, as its automatic list will once it is saved. */
export const check = Effect.fn("CustomizeProviders.check")(function* (
  http: HttpClient.HttpClient,
  app: App.Info,
  input: { readonly url: string; readonly key: string | undefined },
) {
  const baseURL = URL.parse(input.url.trim())
  if (!baseURL) return Schema.ProviderCheck.make({ status: "unreachable", models: 0 })
  const url = `${baseURL.origin}${baseURL.pathname.replace(/\/+$/, "")}/models`
  const list = (format: ConfigProvider.Discovery["format"]) =>
    fetchModels(
      http,
      { url, baseURL, source: ConfigProvider.Discovery.make({ format }) },
      input.key ? { Authorization: `Bearer ${input.key}` } : {},
      app,
    )
  const plain = yield* list("openai").pipe(Effect.result)
  if (Result.isFailure(plain))
    return Schema.ProviderCheck.make({
      status: plain.failure instanceof Rejected ? "refused" : "unreachable",
      models: 0,
    })
  if (plain.success.length === 0) return Schema.ProviderCheck.make({ status: "empty", models: 0 })
  // Some also say each model's limits and prices, as OpenRouter does: that format reads them.
  const detailed = yield* list("openrouter").pipe(Effect.orElseSucceed(() => []))
  const richer = detailed.length === plain.success.length && detailed.some((model) => model.context !== undefined)
  return Schema.ProviderCheck.make({
    status: "found",
    models: plain.success.length,
    discovery: richer ? "openrouter" : "openai",
  })
})

function entries(value: Record<string, unknown>) {
  const normalized = ConfigNormalize.normalize({ provider: value.provider, providers: value.providers })
  const found = normalized.type === "normalized" ? normalized.encoded.providers : undefined
  return Object.fromEntries(
    Object.entries(isRecord(found) ? found : {}).flatMap(([id, item]) => (isRecord(item) ? [[id, item] as const] : [])),
  )
}

function apiOf(name: unknown): Schema.ProviderApi {
  if (name === undefined || name === "aisdk:@ai-sdk/openai-compatible") return "openai"
  if (name === PACKAGES.openai) return "openai"
  if (name === PACKAGES.responses) return "responses"
  return name === PACKAGES.anthropic ? "anthropic" : "other"
}

function set(text: string, path: string[], field: unknown) {
  return applyEdits(text, modify(text, path, field, FORMAT))
}
