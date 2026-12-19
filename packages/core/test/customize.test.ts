import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Customize } from "../src/customize"

const dirs: string[] = []
async function roots() {
  const base = await mkdtemp(path.join(os.tmpdir(), "customize-"))
  dirs.push(base)
  const global = path.join(base, "config")
  const project = path.join(base, "project")
  await mkdir(global, { recursive: true })
  await mkdir(project, { recursive: true })
  return { global, project }
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("Customize", () => {
  test("adds and removes an MCP server, keeping comments and other keys", async () => {
    const r = await roots()
    const file = path.join(r.global, "opencode.jsonc")
    await writeFile(file, `{\n  // my model\n  "model": "x/y"\n}\n`)
    await Customize.saveServer(r, {
      scope: "global",
      name: "github",
      config: { type: "remote", url: "https://example.test/mcp" } as never,
    })
    const added = await readFile(file, "utf8")
    expect(added).toContain("// my model")
    expect(added).toContain('"github"')
    const snap = await Customize.snapshot(r, true)
    expect(snap.servers.map((s) => [s.scope, s.name])).toEqual([["global", "github"]])
    await Customize.removeServer(r, { scope: "global", name: "github" })
    const removed = await readFile(file, "utf8")
    expect(removed).toContain("// my model")
    expect(removed).not.toContain("github")
  })

  test("writes a project server to the project config", async () => {
    const r = await roots()
    await Customize.saveServer(r, {
      scope: "project",
      name: "fs",
      config: { type: "local", command: ["npx", "-y", "server"] } as never,
    })
    const value = JSON.parse(await readFile(path.join(r.project, "opencode.json"), "utf8"))
    expect(value.mcp.servers.fs.command).toEqual(["npx", "-y", "server"])
  })

  test("saves, reads and removes a skill", async () => {
    const r = await roots()
    await Customize.saveSkill(r, {
      scope: "global",
      name: "review",
      description: "Review code: find bugs",
      body: "Read the diff.\n",
    })
    const text = await readFile(path.join(r.global, "skills", "review", "SKILL.md"), "utf8")
    expect(text).toContain('description: "Review code: find bugs"')
    const snap = await Customize.snapshot(r, true)
    expect(snap.skills).toHaveLength(1)
    expect(snap.skills[0]!.description).toBe("Review code: find bugs")
    expect(snap.skills[0]!.body.trim()).toBe("Read the diff.")
    await Customize.removeSkill(r, { scope: "global", name: "review" })
    expect((await Customize.snapshot(r, true)).skills).toHaveLength(0)
  })

  test("instructions: writes AGENTS.md, empty text removes it", async () => {
    const r = await roots()
    await Customize.saveInstructions(r, { scope: "project", text: "Réponds en français." })
    let snap = await Customize.snapshot(r, true)
    expect(snap.instructions.find((i) => i.scope === "project")!.text).toBe("Réponds en français.\n")
    await Customize.saveInstructions(r, { scope: "project", text: "  " })
    snap = await Customize.snapshot(r, true)
    expect(snap.instructions.find((i) => i.scope === "project")!.text).toBe("")
  })

  test("plugins: adds once and removes", async () => {
    const r = await roots()
    await Customize.addPlugin(r, { scope: "global", package: "opencode-foo@1.0.0" })
    await Customize.addPlugin(r, { scope: "global", package: "opencode-foo@1.0.0" })
    let snap = await Customize.snapshot(r, true)
    expect(snap.plugins.map((p) => p.package)).toEqual(["opencode-foo@1.0.0"])
    await Customize.removePlugin(r, { scope: "global", package: "opencode-foo@1.0.0" })
    snap = await Customize.snapshot(r, true)
    expect(snap.plugins).toHaveLength(0)
  })

  test("without a project, only global settings are read", async () => {
    const r = await roots()
    const snap = await Customize.snapshot({ global: r.global, project: undefined }, true)
    expect(snap.project).toBeNull()
    expect(snap.instructions.map((i) => i.scope)).toEqual(["global"])
  })
})
