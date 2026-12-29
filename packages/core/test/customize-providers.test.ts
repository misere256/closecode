import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Customize } from "../src/customize"
import { CustomizeProviders } from "../src/customize/providers"

const dirs: string[] = []
async function roots() {
  const base = await mkdtemp(path.join(os.tmpdir(), "customize-providers-"))
  dirs.push(base)
  const global = path.join(base, "config")
  const project = path.join(base, "project")
  await mkdir(global, { recursive: true })
  await mkdir(project, { recursive: true })
  return { global, project }
}
const input = {
  scope: "global" as const,
  name: "My gateway",
  url: "https://gateway.test/v1",
  api: "openai" as const,
  models: ["fast"],
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("Customize providers", () => {
  test("adds a provider and never writes its key", async () => {
    const r = await roots()
    await Customize.saveProvider(r, "my-gateway", { ...input, discovery: "openai", key: "sk-test-value" })
    const text = await readFile(path.join(r.global, "opencode.json"), "utf8")
    expect(text).not.toContain("sk-test-value")
    expect(JSON.parse(text)).toEqual({
      providers: {
        "my-gateway": {
          name: "My gateway",
          settings: { baseURL: "https://gateway.test/v1" },
          package: "@opencode/ai/providers/openai-compatible",
          discovery: { format: "openai" },
          models: { fast: {} },
        },
      },
    })
  })

  test("keeps comments and the fields the form does not show", async () => {
    const r = await roots()
    const file = path.join(r.global, "opencode.jsonc")
    await writeFile(
      file,
      `{
  // my gateway
  "providers": {
    "gw": {
      "name": "Old",
      "package": "@opencode/ai/providers/openai-compatible/chat",
      "headers": { "x-team": "shop" },
      "settings": { "baseURL": "https://old.test/v1", "apiKey": "{env:GW_KEY}" },
      "models": { "fast": { "limit": { "context": 1000, "output": 10 } }, "gone": {} } // mine
    }
  }
}
`,
    )
    expect(await Customize.providers(r)).toMatchObject([
      { scope: "global", id: "gw", api: "other", fileKey: true, discovers: false, models: ["fast", "gone"] },
    ])
    await Customize.saveProvider(r, "gw", { ...input, api: "other", models: ["fast", "new"] })
    const text = await readFile(file, "utf8")
    expect(text).toContain("// my gateway")
    expect(text).toContain("// mine")
    expect(text).toContain('"x-team": "shop"')
    expect(text).toContain('"package": "@opencode/ai/providers/openai-compatible/chat"')
    expect(text).toContain('"apiKey": "{env:GW_KEY}"')
    expect(text).toContain('"context": 1000')
    expect(await Customize.providers(r)).toMatchObject([
      { name: "My gateway", url: "https://gateway.test/v1", models: ["fast", "new"] },
    ])
  })

  test("moves an entry of the older format to the current one when it changes", async () => {
    const r = await roots()
    const file = path.join(r.global, "opencode.json")
    await writeFile(
      file,
      JSON.stringify({
        provider: {
          lm: {
            name: "LM",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "http://127.0.0.1:1234/v1" },
            models: { qwen: { name: "Qwen", limit: { context: 32000, output: 4000 } } },
          },
        },
      }),
    )
    expect(await Customize.providers(r)).toMatchObject([{ id: "lm", name: "LM", api: "openai", models: ["qwen"] }])
    await Customize.saveProvider(r, "lm", { ...input, name: "LM Studio", models: ["qwen"] })
    const saved = JSON.parse(await readFile(file, "utf8"))
    expect(saved.provider).toEqual({})
    expect(saved.providers.lm.name).toBe("LM Studio")
    expect(saved.providers.lm.models.qwen.limit.context).toBe(32000)
  })

  test("reads a project's providers beside the global ones, and removes only the one asked for", async () => {
    const r = await roots()
    await mkdir(path.join(r.project, ".opencode"))
    await writeFile(path.join(r.project, ".opencode", "opencode.json"), "{}")
    await Customize.saveProvider(r, "gw", input)
    await Customize.saveProvider(r, "gw", { ...input, scope: "project" })
    expect((await Customize.providers(r)).map((item) => [item.scope, item.id])).toEqual([
      ["global", "gw"],
      ["project", "gw"],
    ])
    await Customize.removeProvider(r, { scope: "global", id: "gw" })
    expect((await Customize.providers(r)).map((item) => item.scope)).toEqual(["project"])
  })

  test("leaves out entries that only adjust a provider OpenCode knows", () => {
    expect(CustomizeProviders.read("global", { providers: { anthropic: { models: { mine: {} } } } })).toEqual([])
  })

  test("names a new provider after its name, without taking another's ID", () => {
    expect(CustomizeProviders.identify("Passerelle été !", new Set())).toBe("passerelle-ete")
    expect(CustomizeProviders.identify("OpenAI", new Set(["openai", "openai-2"]))).toBe("openai-3")
    expect(CustomizeProviders.identify("网关", new Set())).toBe("provider")
  })
})
