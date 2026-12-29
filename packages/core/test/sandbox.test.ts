import { expect, test } from "bun:test"
import { existsSync } from "fs"
import fs from "node:fs/promises"
import path from "path"
import { Effect, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { Sandbox } from "@opencode/core/sandbox"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { AbsolutePath } from "@opencode/core/schema"
import { Shell } from "@opencode/core/shell"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Global } from "@opencode/util/global"
import { hostEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { location } from "./fixture/location"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// Fork (see FORK.md): runs real commands through closecode-sandbox.exe, so only on Windows with the helper built
// (cd packages/desktop && cargo build -p closecode-sandbox) and named by OPENCODE_SANDBOX_BIN, outside any
// low-integrity folder.
const helper = process.env.OPENCODE_SANDBOX_BIN
const runs = process.platform === "win32" && helper !== undefined && existsSync(helper)
const live = runs ? it.live : it.live.skip

const from = (file: string, sandbox?: ConfigExperimental.Info["sandbox"]) =>
  new Document({
    type: "document",
    path: AbsolutePath.make(file),
    info: new Info({ experimental: new ConfigExperimental.Info({ sandbox }) }),
  })

test("a project never turns off or loosens the sandbox the user turned on", () => {
  const home = path.join(import.meta.dir, "home")
  const own = from(path.join(home, "opencode.json"), { mode: "read-only" })
  const off = from(path.join(home, "opencode.json"), { mode: "off" })
  const project = (sandbox?: ConfigExperimental.Info["sandbox"]) =>
    from(path.join(import.meta.dir, "opencode.json"), sandbox)
  expect(Sandbox.settings([own, project()], home)).toEqual({ mode: "read-only" })
  expect(Sandbox.settings([own, project({ mode: "off" })], home)).toEqual({ mode: "read-only" })
  expect(Sandbox.settings([own, project({ mode: "workspace-write", network: true })], home)).toEqual({
    mode: "read-only",
  })
  expect(Sandbox.settings([off, project({ mode: "read-only" })], home)).toEqual({ mode: "read-only" })
  expect(Sandbox.settings([project()], home)).toBeUndefined()
})

const shells = (directory: string, sandbox: ConfigExperimental.Info["sandbox"]) =>
  AppNodeBuilder.build(Shell.node, [
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(location(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
      ),
    ),
    Global.node.replace(tempGlobalLayer),
    Config.node.replace(
      Config.testLayer([
        new Document({ type: "document", info: new Info({ experimental: new ConfigExperimental.Info({ sandbox }) }) }),
      ]),
    ),
    Environment.node.replace(hostEnvironmentLayer),
    PersistentPty.node.replace(disabledPersistentPtyLayer),
  ])

const run = (command: string, input: { readonly agent: boolean; readonly unsandboxed?: boolean }) =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    const info = yield* shell.create({
      shell: process.env.ComSpec ?? "cmd.exe",
      command,
      timeout: 0,
      ...input,
    })
    return yield* shell.wait(info.id)
  })

live("the agent's commands write in the project and nowhere else", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const project = path.join(root, "project")
    yield* Effect.promise(() => fs.mkdir(path.join(project, ".git"), { recursive: true }))
    yield* Effect.gen(function* () {
      expect((yield* run("echo in> inside.txt", { agent: true })).exit).toBe(0)
      expect((yield* run("echo out> ..\\outside.txt", { agent: true })).exit).not.toBe(0)
      expect((yield* run("echo probe> .git\\probe.txt", { agent: true })).exit).not.toBe(0)
      // Approved escapes and the user's own commands run as the user.
      expect((yield* run("echo out> ..\\escaped.txt", { agent: true, unsandboxed: true })).exit).toBe(0)
      expect((yield* run("echo out> ..\\mine.txt", { agent: false })).exit).toBe(0)
    }).pipe(Effect.provide(shells(project, { mode: "workspace-write" })))
    expect(existsSync(path.join(project, "inside.txt"))).toBe(true)
    expect(existsSync(path.join(root, "outside.txt"))).toBe(false)
    expect(existsSync(path.join(project, ".git", "probe.txt"))).toBe(false)
    expect(existsSync(path.join(root, "escaped.txt"))).toBe(true)
    expect(existsSync(path.join(root, "mine.txt"))).toBe(true)
  }),
)

live("the agent's commands can't change its own settings, and leave nothing behind", () =>
  Effect.gen(function* () {
    const project = (yield* tmpdirScoped()).path
    yield* Effect.promise(async () => {
      await fs.writeFile(path.join(project, "opencode.json"), "{}")
      await fs.mkdir(path.join(project, ".git"))
    })
    yield* Effect.gen(function* () {
      expect((yield* run("echo x> opencode.json", { agent: true })).exit).not.toBe(0)
      expect((yield* run("del opencode.json & echo x> opencode.json", { agent: true })).exit).not.toBe(0)
      expect((yield* run("rmdir .git", { agent: true })).exit).not.toBe(0)
      // One command ending doesn't free what another still holds.
      const other = yield* run("ping -n 3 127.0.0.1 > nul & mkdir .opencode\\agents", { agent: true }).pipe(
        Effect.forkChild,
      )
      yield* Effect.sleep("500 millis")
      expect((yield* run("mkdir .opencode\\agents", { agent: true })).exit).not.toBe(0)
      expect((yield* run("rmdir .agents & echo x> .agents", { agent: true })).exit).not.toBe(0)
      expect((yield* Fiber.join(other)).exit).not.toBe(0)
      expect((yield* run("mkdir src & echo in> src\\inside.txt", { agent: true })).exit).toBe(0)
    }).pipe(Effect.provide(shells(project, { mode: "workspace-write" })))
    expect(yield* Effect.promise(() => fs.readFile(path.join(project, "opencode.json"), "utf8"))).toBe("{}")
    expect((yield* Effect.promise(() => fs.readdir(project))).toSorted()).toEqual([".git", "opencode.json", "src"])
  }),
)

live("read-only commands change nothing but still read", () =>
  Effect.gen(function* () {
    const project = (yield* tmpdirScoped()).path
    yield* Effect.promise(() => fs.writeFile(path.join(project, "note.txt"), "hello"))
    yield* Effect.gen(function* () {
      expect((yield* run("type note.txt", { agent: true })).exit).toBe(0)
      expect((yield* run("echo in> inside.txt", { agent: true })).exit).not.toBe(0)
    }).pipe(Effect.provide(shells(project, { mode: "read-only" })))
    expect(existsSync(path.join(project, "inside.txt"))).toBe(false)
  }),
)
