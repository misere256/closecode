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
  return {
    global,
    project,
    memory: { global: path.join(base, "memory"), project: path.join(base, "memory", "projects", "shop-1") },
  }
}
const agent = (input: Partial<Parameters<typeof Customize.saveAgent>[1]>) => ({
  scope: "global" as const,
  name: "Créatifs & pub",
  description: "Write ads: hooks, visuals",
  brief: "Know the offer first.",
  mode: "all" as const,
  model: null,
  disabled: false,
  permissions: [],
  ...input,
})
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
    expect(text).toContain("description: 'Review code: find bugs'")
    const snap = await Customize.snapshot(r, true)
    expect(snap.skills).toHaveLength(1)
    expect(snap.skills[0]!.description).toBe("Review code: find bugs")
    expect(snap.skills[0]!.body.trim()).toBe("Read the diff.")
    await Customize.removeSkill(r, { scope: "global", name: "review" })
    expect((await Customize.snapshot(r, true)).skills).toHaveLength(0)
  })

  test("keeps what a hand-written skill says beyond the form, under its folder's name", async () => {
    const r = await roots()
    const file = path.join(r.global, "skills", "review", "SKILL.md")
    await mkdir(path.dirname(file), { recursive: true })
    const head =
      "---\nname: Code review\ndescription: >-\n  Reads the diff\n  first\nallowed-tools: [read, grep]\n---\n"
    await writeFile(file, `${head}\nRead.\n`)
    const [found] = (await Customize.snapshot(r, true)).skills
    expect(found).toMatchObject({ name: "review", description: "Reads the diff first", body: "Read.\n" })
    await Customize.saveSkill(r, { scope: "global", name: found!.name, description: "Reads it all", body: "Read all." })
    const text = await readFile(file, "utf8")
    expect(text).toContain("name: Code review")
    expect(text).toContain("description: Reads it all")
    expect(text).toMatch(/allowed-tools:\s+- read\s+- grep/)
    expect((await Customize.snapshot(r, true)).skills).toHaveLength(1)

    // One it can't read is left as it is.
    const broken = "---\nname: [review\n---\nRead.\n"
    await writeFile(file, broken)
    const lost = Customize.saveSkill(r, { scope: "global", name: "review", description: "New", body: "New." })
    expect(
      await lost.then(
        () => "saved",
        () => "refused",
      ),
    ).toBe("refused")
    expect(await readFile(file, "utf8")).toBe(broken)
  })

  test("a built-in agent keeps its own name and mode when its file gives none", async () => {
    const r = await roots()
    const file = path.join(r.global, "agents", "general.md")
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, "---\nmodel: acme/large\n---\n")
    const [found] = (await Customize.snapshot(r, true)).agents
    await Customize.saveAgent(r, agent({ ...found, model: "acme/small" }), new Set(["general"]))
    const text = await readFile(file, "utf8")
    expect(text).toContain("acme/small")
    expect(text).not.toMatch(/mode:|title:/)
  })

  test("servers saved at the same time are all kept", async () => {
    const r = await roots()
    const names = Array.from({ length: 8 }, (_, index) => `server-${index}`)
    await Promise.all(
      names.map((name) =>
        Customize.saveServer(r, {
          scope: "global",
          name,
          config: { type: "remote", url: "https://example.test" } as never,
        }),
      ),
    )
    expect((await Customize.snapshot(r, true)).servers.map((server) => server.name).toSorted()).toEqual(names)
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

  test("creates an agent under an id made from its name, then edits and removes it", async () => {
    const r = await roots()
    await Customize.saveAgent(r, agent({}), new Set())
    const file = path.join(r.global, "agents", "creatifs-pub.md")
    const text = await readFile(file, "utf8")
    expect(text).toContain("body: instructions")
    expect(text).not.toContain("permissions")
    const created = (await Customize.snapshot(r, true)).agents[0]!
    expect(created).toMatchObject({
      scope: "global",
      id: "creatifs-pub",
      name: "Créatifs & pub",
      description: "Write ads: hooks, visuals",
      brief: "Know the offer first.",
      replaces: false,
      mode: "all",
      model: null,
    })

    const permissions = [{ action: "edit", resource: "*", effect: "deny" as const }]
    await Customize.saveAgent(
      r,
      agent({ id: created.id, name: "Pub", model: "acme/large#high", permissions, team: ["writer", "designer"] }),
      new Set(),
    )
    // Saving without saying who works for it leaves its team alone; an empty list ends it.
    await Customize.saveAgent(
      r,
      agent({ id: created.id, name: "Pub", model: "acme/large#high", permissions }),
      new Set(),
    )
    const edited = (await Customize.snapshot(r, true)).agents
    expect(edited).toHaveLength(1)
    expect(edited[0]).toMatchObject({
      id: "creatifs-pub",
      name: "Pub",
      model: "acme/large#high",
      permissions,
      team: ["writer", "designer"],
    })
    await Customize.saveAgent(r, agent({ id: created.id, team: [] }), new Set())
    expect((await Customize.snapshot(r, true)).agents[0]?.team).toEqual([])
    expect(await readFile(file, "utf8")).not.toContain("team")

    await Customize.removeAgent(r, { scope: "global", id: created.id })
    expect((await Customize.snapshot(r, true)).agents).toHaveLength(0)
  })

  test("a new agent never takes an id in use", async () => {
    const r = await roots()
    await Customize.saveAgent(r, agent({ name: "Build" }), new Set(["build"]))
    await Customize.saveAgent(r, agent({ name: "Build" }), new Set(["build"]))
    expect((await Customize.snapshot(r, true)).agents.map((item) => item.id).toSorted()).toEqual(["build-2", "build-3"])
  })

  test("keeps what a hand-written agent file says beyond the form", async () => {
    const r = await roots()
    const file = path.join(r.project, ".opencode", "agent", "team", "review.md")
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, "---\nmodel: acme/large\nvariant: high\nsteps: 12\ncolor: '#112233'\n---\nReview only.\n")
    const [found] = (await Customize.snapshot(r, true)).agents
    expect(found).toMatchObject({ id: "team/review", replaces: true, model: "acme/large#high" })
    await Customize.saveAgent(
      r,
      agent({ scope: "project", id: "team/review", name: "Review", brief: "Review.", model: "acme/large#high" }),
      new Set(["team/review"]),
    )
    const text = await readFile(file, "utf8")
    expect(text).toContain("steps: 12")
    expect(text).toContain("#112233")
    expect(text).not.toContain("body:")
    expect((await Customize.snapshot(r, true)).agents[0]).toMatchObject({ replaces: true, brief: "Review." })
  })

  test("leaves OpenCode v1 agent files alone", async () => {
    const r = await roots()
    await mkdir(path.join(r.global, "agents"), { recursive: true })
    await writeFile(path.join(r.global, "agents", "old.md"), "---\ntemperature: 0.2\n---\nOld.\n")
    expect((await Customize.snapshot(r, true)).agents).toHaveLength(0)
  })

  test("notes: lists each one in its own folder's index and keeps projects apart", async () => {
    const r = await roots()
    await Customize.saveNote(r, { scope: "global", title: "Préférences", text: "Répondre en français." })
    await Customize.saveNote(r, { scope: "project", title: "Offre", text: "# Offre\n\nLivraison en 48 h.\n" })
    const memory = (await Customize.snapshot(r, true)).memory
    expect(memory.map((item) => [item.scope, item.notes.map((note) => note.name)])).toEqual([
      ["global", ["preferences.md"]],
      ["project", ["offre.md"]],
    ])
    const index = path.join(r.memory.project, "MEMORY.md")
    expect(await readFile(index, "utf8")).toBe("- [Offre](offre.md): Livraison en 48 h.\n")

    await Customize.saveNote(r, {
      scope: "project",
      name: "offre.md",
      title: "Notre offre",
      text: "Livraison en 24 h.",
    })
    expect(await readFile(index, "utf8")).toStartWith("- [Notre offre](offre.md)")
    await Customize.removeNote(r, { scope: "project", name: "offre.md" })
    expect((await readFile(index, "utf8")).trim()).toBe("")
    expect((await Customize.snapshot(r, true)).memory[1]!.notes).toHaveLength(0)
  })

  test("notes: refuses the index and paths outside the folder", async () => {
    const r = await roots()
    for (const name of ["MEMORY.md", "../secret.md", path.join(r.global, "x.md")])
      expect(Customize.saveNote(r, { scope: "global", name, title: "x", text: "x" })).rejects.toThrow(
        "Invalid note name",
      )
  })

  test("without a project, only global settings are read", async () => {
    const r = await roots()
    const snap = await Customize.snapshot({ global: r.global, project: undefined }, true)
    expect(snap.project).toBeNull()
    expect(snap.instructions.map((i) => i.scope)).toEqual(["global"])
  })
})
