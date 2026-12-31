import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { CustomizeTransfer } from "@opencode/core/customize/transfer"
import type { Customize } from "@opencode/core/customize"
import { tmpdir } from "./fixture/tmpdir"

const write = async (root: string, files: Record<string, string | Uint8Array>) => {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await fs.writeFile(path.join(root, name), content)
  }
}

const roots = (base: string): Customize.Roots => ({
  global: path.join(base, "config"),
  project: path.join(base, "project"),
  memory: { global: path.join(base, "memory"), project: undefined },
})

const text = (base: string, name: string) => fs.readFile(path.join(base, name), "utf8")
const icon = new Uint8Array([137, 80, 78, 71, 0, 255, 254])

const filled = (base: string) =>
  write(base, {
    "config/AGENTS.md": "Be brief.\n",
    "config/agents/team/reviewer.md": "---\ndescription: Reads diffs\ncustom: kept\n---\nReview.\n",
    "config/skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Ships it\n---\nRun it.\n",
    "config/skills/deploy/scripts/run.sh": "echo go\n",
    "config/skills/deploy/icon.png": icon,
    "config/skills/deploy/node_modules/x/index.js": "no",
    "config/commands/hello.md": "Say hello\n",
    "config/plugins/mine.js": "module.exports = {}\n",
    "config/themes/night.json": "{}\n",
    "memory/MEMORY.md": "- [Tastes](tastes.md): what the user likes\n",
    "memory/tastes.md": "# Tastes\nTea.\n",
    "memory/projects/other/secret.md": "of a project\n",
    "config/opencode.jsonc": `{
  // mine
  "model": "openai/gpt",
  "permissions": [{ "action": "bash", "resource": "*", "effect": "ask" }],
  "agents": { "explore": { "model": "openai/mini" } },
  "plugins": ["a-plugin", { "package": "b-plugin", "options": { "apiKey": "hunter2" } }],
  "mcp": {
    "timeout": { "catalog": 5000 },
    "servers": {
      "local": { "type": "local", "command": ["run", "--token", "abc123"], "environment": { "TOKEN": "hunter2", "FROM_ENV": "{env:MINE}" } },
      "remote": { "type": "remote", "url": "https://x.test/mcp?api_key=hunter2&a=1", "headers": { "Authorization": "Bearer hunter2" } },
    },
  },
  "providers": { "mine": { "name": "Mine", "settings": { "baseURL": "https://api.test/v1", "apiKey": "hunter2" }, "models": { "big": {} } } },
}
`,
  })

describe("CustomizeTransfer", () => {
  test("takes a whole config to another computer, without its keys", async () => {
    await using from = await tmpdir()
    await using to = await tmpdir()
    await filled(from.path)

    const entries = await CustomizeTransfer.list(roots(from.path), "global")
    expect(entries.map((entry) => `${entry.kind}:${entry.name}`)).toEqual([
      "instructions:AGENTS.md",
      "agent:team/reviewer",
      "skill:deploy",
      "command:hello",
      "memory:tastes.md",
      "server:local",
      "server:remote",
      "plugin:a-plugin",
      "plugin:b-plugin",
      "provider:mine",
      "setting:agents",
      "setting:permissions",
      "setting:model",
      "setting:mcp",
      "plugin:mine.js",
      "theme:night.json",
    ])
    expect(entries.filter((entry) => entry.secrets).map((entry) => entry.name)).toEqual([
      "local",
      "remote",
      "b-plugin",
      "mine",
    ])
    expect(JSON.stringify(entries)).not.toMatch(/hunter2|abc123/)

    const items = await CustomizeTransfer.exported(roots(from.path), { scope: "global" })
    const file = JSON.stringify(items)
    expect(file).not.toMatch(/hunter2|abc123|of a project/)
    expect(file).toContain("{env:MINE}")

    // Through the file, as the app writes and reads it.
    const input = { scope: "global" as const, items: JSON.parse(file) }
    const backups = path.join(to.path, "backups")
    const preview = await CustomizeTransfer.imported(roots(to.path), { ...input, apply: false }, backups)
    expect(new Set(preview.entries.map((entry) => entry.status))).toEqual(new Set(["new"]))
    expect(await fs.readdir(to.path)).toEqual([])

    const done = await CustomizeTransfer.imported(roots(to.path), { ...input, apply: true }, backups)
    expect(done.entries.filter((entry) => entry.status === "failed")).toEqual([])
    expect(done.backup).toBeUndefined()
    expect(done.entries.filter((entry) => entry.secrets).map((entry) => entry.name)).toEqual([
      "local",
      "remote",
      "b-plugin",
    ])
    expect(await text(to.path, "config/AGENTS.md")).toBe("Be brief.\n")
    expect(await text(to.path, "config/agents/team/reviewer.md")).toContain("custom: kept")
    expect(await text(to.path, "config/skills/deploy/scripts/run.sh")).toBe("echo go\n")
    expect(new Uint8Array(await fs.readFile(path.join(to.path, "config/skills/deploy/icon.png")))).toEqual(icon)
    expect(await fs.readdir(path.join(to.path, "config/skills/deploy"))).not.toContain("node_modules")
    expect(await text(to.path, "memory/MEMORY.md")).toBe("- [Tastes](tastes.md): what the user likes\n")
    const config = JSON.parse(await text(to.path, "config/opencode.json"))
    expect(config.agents.explore.model).toBeDefined()
    expect(config.mcp.timeout.catalog).toBe(5000)
    expect(config.mcp.servers.local.command).toEqual(["run", "--token", "<SECRET>"])
    expect(config.mcp.servers.remote.url).toBe("https://x.test/mcp?api_key=<SECRET>&a=1")
    expect(config.providers.mine.settings).toEqual({ baseURL: "https://api.test/v1" })
    expect(config.plugins).toHaveLength(2)

    // A second time, nothing is left to do.
    const again = await CustomizeTransfer.imported(roots(to.path), { ...input, apply: false }, backups)
    expect(again.entries.filter((entry) => entry.status !== "same")).toEqual([])
  })

  test("keeps the keys and comments that are here, and a copy of what it replaces", async () => {
    await using base = await tmpdir()
    await filled(base.path)
    const items = JSON.parse(JSON.stringify(await CustomizeTransfer.exported(roots(base.path), { scope: "global" })))
    const same = await CustomizeTransfer.imported(roots(base.path), { scope: "global", items, apply: false }, "")
    expect(same.entries.filter((entry) => entry.status !== "same" || entry.secrets)).toEqual([])

    const changed = items.map((item: { kind: string; name: string; value: Record<string, unknown> }) =>
      item.name === "remote" ? { ...item, value: { ...item.value, disabled: true } } : item,
    )
    const backups = path.join(base.path, "backups")
    const done = await CustomizeTransfer.imported(
      roots(base.path),
      {
        scope: "global",
        items: [...changed, { kind: "setting", name: "agents", value: { plan: { model: "openai/big" } } }],
        apply: true,
      },
      backups,
    )
    const config = await text(base.path, "config/opencode.jsonc")
    expect(config).toContain("// mine")
    expect(config).toContain("Bearer hunter2")
    expect(config).toContain('"disabled": true')
    expect(config).toContain('"explore"')
    expect(config).toContain('"plan"')
    expect(
      JSON.parse(await fs.readFile(done.backup!, "utf8")).items.map((item: { name: string }) => item.name),
    ).toEqual(["remote", "agents"])
  })

  test("exports only what is asked for, with its keys when asked", async () => {
    await using base = await tmpdir()
    await filled(base.path)
    const items = await CustomizeTransfer.exported(roots(base.path), {
      scope: "global",
      items: [{ kind: "server", name: "remote" }],
      secrets: true,
    })
    expect(items).toHaveLength(1)
    expect(JSON.stringify(items)).toContain("Bearer hunter2")
  })

  test("writes nothing outside its folders, nor what can't be read", async () => {
    await using base = await tmpdir()
    const file = (name: string) => [{ path: name, content: "x" }]
    const items: CustomizeTransfer.Item[] = [
      { kind: "skill", name: "..", files: file("SKILL.md") },
      { kind: "skill", name: "ok", files: file("../../out.txt") },
      { kind: "skill", name: "ok", files: file("C:/out.txt") },
      { kind: "skill", name: "ok", files: file("a\\..\\..\\out.txt") },
      { kind: "agent", name: "a", files: file("b.md") },
      { kind: "plugin", name: "p.js", files: file("/out.js") },
      { kind: "memory", name: "../out.md", files: file("../out.md") },
      { kind: "memory", name: "MEMORY.md", files: file("MEMORY.md") },
      { kind: "server", name: "broken", value: { type: "local", command: 3 } },
      { kind: "setting", name: "nothing", value: true },
      { kind: "setting", name: "plugins", value: ["x"] },
      { kind: "setting", name: "model" },
    ]
    const done = await CustomizeTransfer.imported(
      roots(base.path),
      { scope: "global", items, apply: true },
      path.join(base.path, "backups"),
    )
    expect(done.entries.map((entry) => entry.status)).toEqual(items.map(() => "failed" as const))
    expect(await fs.readdir(base.path, { recursive: true })).toEqual(expect.not.arrayContaining(["out.txt", "out.md"]))
    expect(await Bun.file(path.join(base.path, "config/opencode.json")).exists()).toBe(false)
  })
})
