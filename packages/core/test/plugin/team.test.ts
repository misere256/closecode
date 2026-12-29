import { describe, expect } from "bun:test"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { ChatCompletions } from "@opencode/ai/apis"
import type { LLMRequest } from "@opencode/ai/effect"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { PluginHost } from "@opencode/core/plugin/host"
import { TeamPlugin } from "@opencode/core/plugin/team"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { TeamBoard } from "@opencode/core/team/board"
import { SessionTeam } from "@opencode/core/team/roster"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Deferred, Effect, Layer, Option, Schedule, Schema, Stream } from "effect"
import { languageModel } from "../../../ai/test/lib/model"
import { initGit } from "../fixture/git"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

// CloseCode (see FORK.md): agents working together, from the user's message to the lead's answer.
const llmLayer = TestLLM.layer({ fallback: TestLLM.text("Nothing to do", "idle") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node, KV.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      SessionTeam.node.replace(SessionTeam.configured({ recovery: "2 seconds" })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                languageModel({
                  id: "team",
                  provider: "test",
                  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const brief = (agent: string) => `BRIEF OF ${agent}`
const team = {
  chief: "description: Leads\nteam: [designer, writer, tester]",
  designer: "description: Draws",
  writer: "description: Writes",
  tester: "description: Checks",
}
type Name = keyof typeof team
const names: ReadonlyArray<Name> = ["chief", "designer", "writer", "tester"]

const start = Effect.fnUntraced(function* (agent: string, id?: Session.ID) {
  const tmp = yield* tmpdirScoped()
  yield* Effect.promise(async () => {
    const folder = path.join(tmp.path, ".opencode", "agents")
    await mkdir(folder, { recursive: true })
    for (const [id, head] of Object.entries(team))
      await Bun.write(path.join(folder, `${id}.md`), `---\nname: ${id}\n${head}\n---\n${brief(id)}\n`)
  })
  const sessions = yield* Session.Service
  const session = yield* sessions.create({
    ...(id ? { id } : {}),
    location: { directory: AbsolutePath.make(tmp.path) },
    title: "Shop",
    agent: Agent.ID.make(agent),
    model: Model.Ref.make({ id: Model.ID.make("team"), providerID: Provider.ID.make("test") }),
  })
  return { session, directory: tmp.path }
})

const said = (request: LLMRequest) => JSON.stringify(request.messages.at(-1))
const author = (request: LLMRequest) => {
  const all = JSON.stringify([request.system, request.messages])
  return names.find((name) => all.includes(brief(name)))
}
const tools = (request: LLMRequest) => request.tools.map((tool) => tool.name)
const call = (id: string, input: unknown) => TestLLM.toolCall(id, "team", input)
const task = (id: string, to: string, after: ReadonlyArray<string> = []) => ({
  id,
  to,
  title: `Task ${id}`,
  brief: `DO ${id}`,
  after,
})

/** Answers each agent from its own script; `asked` keeps what each one was sent. */
const script = Effect.fnUntraced(function* (
  replies: Partial<Record<Name, (last: string, request: LLMRequest) => TestLLM.Response>>,
) {
  const llm = yield* TestLLM.Test
  const asked: { readonly name: Name | undefined; readonly last: string; readonly request: LLMRequest }[] = []
  yield* llm.serve((request) => {
    const name = author(request)
    const last = said(request)
    // Titles and such are not the agents' work.
    if (request.tools.length === 0) return TestLLM.text("Title", "title")
    asked.push({ name, last, request })
    return (name && replies[name]?.(last, request)) ?? TestLLM.text("Nothing to do", "idle")
  })
  return { of: (name: Name) => asked.filter((item) => item.name === name), all: asked }
})

const decode = Schema.decodeUnknownOption(TeamBoard.State)
const board = (root: Session.ID) =>
  KV.Service.use((kv) => PluginHost.storage(kv, TeamPlugin.Plugin.id).get(`team:${root}`)).pipe(
    Effect.map((value) => Option.getOrUndefined(decode(value))),
  )

const eventually = <A, R>(effect: Effect.Effect<A, unknown, R>, done: (value: A) => boolean) =>
  effect.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("20 seconds"),
    Effect.orDie,
  )

/** Until nobody works and the lead was told everything. */
const settled = (root: Session.ID) =>
  eventually(
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      return { board: yield* board(root), active: (yield* sessions.active).size }
    }),
    (state) => state.active === 0 && state.board !== undefined && !TeamBoard.working(state.board),
  ).pipe(Effect.map((state) => state.board!))

describe("team plugin", () => {
  it.live("splits a request, lets members work together and ask each other, and wakes the lead once", () =>
    Effect.gen(function* () {
      const { session, directory } = yield* start("chief")
      const sessions = yield* Session.Service
      const asked = yield* script({
        chief: (last) =>
          last.includes("<team-report>")
            ? TestLLM.text("The shop is ready.", "answer")
            : last.includes("Build the shop")
              ? call("share", {
                  tasks: [
                    task("look", "designer"),
                    task("words", "writer"),
                    task("check", "tester", ["look", "words"]),
                  ],
                })
              : TestLLM.text("On it.", "shared"),
        designer: (last) =>
          last.includes("DO look")
            ? TestLLM.toolCall("draw", "write", { path: "look.css", content: "blue" })
            : last.includes("look.css")
              ? call("ask", { messages: [{ to: "writer", text: "TITLE LENGTH?", reply: true }] })
              : last.includes("40 CHARACTERS")
                ? TestLLM.text("LOOK DONE", "look")
                : TestLLM.text("Waiting.", "waiting"),
        writer: (last) =>
          last.includes("TITLE LENGTH?") ? TestLLM.text("40 CHARACTERS", "reply") : TestLLM.text("WORDS DONE", "words"),
        tester: () => TestLLM.text("ALL GOOD", "check"),
      })

      yield* sessions.prompt({ sessionID: session.id, text: "Build the shop" })
      const end = yield* settled(session.id)

      expect(end.tasks.map((item) => [item.id, item.status, item.files])).toEqual([
        ["look", "done", ["look.css"]],
        ["words", "done", []],
        ["check", "done", []],
      ])
      expect(yield* Effect.promise(() => readFile(path.join(directory, "look.css"), "utf8"))).toBe("blue")

      // The lead: its two steps to share the work out, then a single one for everything that came back.
      const lead = asked.of("chief")
      expect(lead).toHaveLength(3)
      expect(lead[2]?.last).toContain("LOOK DONE")
      expect(lead[2]?.last).toContain("ALL GOOD")
      const messages = yield* sessions.messages({ sessionID: session.id, order: "asc" })
      expect(messages.filter((message) => message.type === "synthetic")).toHaveLength(1)

      // The tester got the request and the results it needs with its task, and had nothing to look up.
      expect(asked.of("tester")).toHaveLength(1)
      for (const part of ["DO check", "Build the shop", "LOOK DONE", "look.css"])
        expect(asked.of("tester")[0]?.last).toContain(part)

      // Everyone has the same tools and the same start, so a provider reads it from its cache.
      const first = names.map((name) => asked.of(name)[0]!.request)
      expect(new Set(first.map((request) => tools(request).join())).size).toBe(1)
      expect(tools(first[0]!)).toContain("team")
      expect(tools(first[0]!)).not.toContain("subagent")
      const system = first.map((request) => JSON.stringify(request.system))
      const shared = system[0]!.indexOf(brief("chief"))
      expect(shared).toBeGreaterThan(0)
      for (const [index, text] of system.entries())
        expect(text.slice(0, text.indexOf(brief(names[index]!)))).toBe(system[0]!.slice(0, shared))

      // Members are sessions of the lead's, so the app opens them like any other.
      const members = end.members.filter((member) => !member.lead)
      for (const member of members) expect((yield* sessions.get(member.sessionID!)).parentID).toBe(session.id)

      // More work later goes to the same sessions.
      yield* script({
        chief: (last) =>
          last.includes("Now in green")
            ? call("again", { tasks: [task("green", "designer")] })
            : TestLLM.text("Fine.", "fine"),
        designer: () => TestLLM.text("GREEN DONE", "green"),
      })
      yield* sessions.prompt({ sessionID: session.id, text: "Now in green" })
      yield* eventually(board(session.id), (state) => state?.tasks.some((item) => item.id === "green") === true)
      const later = yield* settled(session.id)
      expect(later.members.map((member) => member.sessionID)).toEqual(end.members.map((member) => member.sessionID))
    }),
  )

  it.live("keeps a file for the member whose task it is part of", () =>
    Effect.gen(function* () {
      const { session, directory } = yield* start("chief")
      const sessions = yield* Session.Service
      const drawn = yield* Deferred.make<void>()
      const tried = yield* Deferred.make<void>()
      const asked = yield* script({
        chief: (last) =>
          last.includes("Build the shop")
            ? call("share", { tasks: [task("look", "designer"), task("words", "writer")] })
            : TestLLM.text("On it.", "shared"),
        designer: (last) =>
          last.includes("DO look")
            ? TestLLM.toolCall("draw", "write", { path: "look.css", content: "blue" })
            : Stream.fromEffect(Deferred.succeed(drawn, undefined).pipe(Effect.andThen(Deferred.await(tried)))).pipe(
                Stream.flatMap(() => Stream.fromIterable(TestLLM.text("LOOK DONE", "look"))),
              ),
        writer: (last) =>
          last.includes("DO words")
            ? Stream.fromEffect(Deferred.await(drawn)).pipe(
                Stream.flatMap(() =>
                  Stream.fromIterable(TestLLM.toolCall("undo", "write", { path: "look.css", content: "red" })),
                ),
              )
            : Stream.fromEffect(Deferred.succeed(tried, undefined)).pipe(
                Stream.flatMap(() => Stream.fromIterable(TestLLM.text("WORDS DONE", "words"))),
              ),
      })
      yield* sessions.prompt({ sessionID: session.id, text: "Build the shop" })
      yield* settled(session.id)
      expect(asked.of("writer")[1]?.last).toContain("belongs to the task designer is working on")
      expect(yield* Effect.promise(() => readFile(path.join(directory, "look.css"), "utf8"))).toBe("blue")
    }),
  )

  it.live("frees the files of a member whose task the lead cancels, whatever their case", () =>
    Effect.gen(function* () {
      const { session, directory } = yield* start("chief")
      const sessions = yield* Session.Service
      const asked = yield* script({
        chief: (last) =>
          last.includes("Build the shop")
            ? call("share", { tasks: [task("look", "designer")] })
            : last.includes("WHICH BLUE?")
              ? call("over", { cancel: ["look"], tasks: [task("words", "writer")] })
              : TestLLM.text("On it.", "shared"),
        designer: (last) =>
          last.includes("DO look")
            ? TestLLM.toolCall("draw", "write", { path: "look.css", content: "blue" })
            : last.includes("look.css")
              ? call("offer", { messages: [{ to: "writer", text: "TRY IT", reply: true }] })
              : last.includes("TRIED")
                ? call("ask", { messages: [{ to: "chief", text: "WHICH BLUE?", reply: true }] })
                : TestLLM.text("Waiting.", "waiting"),
        writer: (last) =>
          last.includes("TRY IT") || last.includes("DO words")
            ? TestLLM.toolCall(last.includes("TRY IT") ? "try" : "take", "write", { path: "Look.css", content: "red" })
            : TestLLM.text("TRIED", "words"),
      })
      yield* sessions.prompt({ sessionID: session.id, text: "Build the shop" })
      yield* eventually(board(session.id), (state) => state?.tasks.some((item) => item.id === "words") === true)
      yield* settled(session.id)
      const answers = asked.of("writer").map((item) => item.last)
      if (process.platform === "win32")
        expect(answers.some((last) => last.includes("belongs to the task designer is working on"))).toBe(true)
      expect(yield* Effect.promise(() => readFile(path.join(directory, "Look.css"), "utf8"))).toBe("red")
    }),
  )

  it.live("a rewind stops the team and puts back the files its members changed", () =>
    Effect.gen(function* () {
      const { session, directory } = yield* start("chief")
      yield* Effect.promise(async () => {
        await initGit(directory)
        await Bun.write(path.join(directory, "look.css"), "old")
      })
      const sessions = yield* Session.Service
      const checking = yield* Deferred.make<void>()
      const asked = yield* script({
        chief: (last) =>
          last.includes("Build the shop")
            ? call("share", {
                tasks: [
                  task("look", "designer"),
                  task("words", "writer", ["look"]),
                  task("check", "tester", ["words"]),
                ],
              })
            : TestLLM.text("On it.", "shared"),
        designer: (last) =>
          last.includes("DO look")
            ? TestLLM.toolCall("draw", "write", { path: "look.css", content: "blue" })
            : TestLLM.text("LOOK DONE", "look"),
        writer: (last) =>
          last.includes("DO words")
            ? TestLLM.toolCall("redo", "write", { path: "look.css", content: "red" })
            : TestLLM.text("WORDS DONE", "words"),
        tester: () => Stream.fromEffect(Deferred.succeed(checking, undefined)).pipe(Stream.flatMap(() => Stream.never)),
      })
      const prompt = yield* sessions.prompt({ sessionID: session.id, text: "Build the shop" })
      yield* Deferred.await(checking)
      yield* sessions.wait(session.id)
      const file = Effect.promise(() => readFile(path.join(directory, "look.css"), "utf8"))
      expect(yield* file).toBe("red")

      const reverted = yield* sessions.revert.stage({ sessionID: session.id, messageID: prompt.id })
      expect(yield* file).toBe("old")
      expect(reverted.files?.map((item) => item.file)).toEqual(["look.css"])
      const end = yield* settled(session.id)
      expect(end.tasks.map((item) => item.status)).toEqual(["done", "done", "cancelled"])
      expect(asked.of("chief")).toHaveLength(2)

      yield* sessions.revert.clear(session.id)
      expect(yield* file).toBe("red")
    }),
  )

  it.live("tells the lead about a member an earlier process left at work, even once the lead used the team", () =>
    Effect.gen(function* () {
      const root = Session.ID.create()
      const kv = yield* KV.Service
      const left = TeamBoard.create({ root, lead: { id: "chief", name: "chief" }, boot: "earlier" })
      TeamBoard.leadOf(left).busy = false
      TeamBoard.enlist(left, "designer", [{ id: "designer", name: "designer" }])
      TeamBoard.assign(left, [task("look", "designer")])
      TeamBoard.proceed(left)
      yield* PluginHost.storage(kv, TeamPlugin.Plugin.id).set(`team:${root}`, left)

      const { session } = yield* start("chief", root)
      const sessions = yield* Session.Service
      const asked = yield* script({
        chief: (last) =>
          last.includes("Where are we")
            ? call("look", { messages: [{ to: "writer", text: "Later" }] })
            : TestLLM.text("Fine.", "fine"),
      })
      yield* sessions.prompt({ sessionID: session.id, text: "Where are we" })
      yield* eventually(board(root), (state) => state !== undefined && state.boot !== "earlier")
      const end = yield* settled(root)
      expect(end.tasks.map((item) => item.status)).toEqual(["failed"])
      expect(asked.of("chief").at(-1)?.last).toContain("CloseCode closed before it finished.")
    }),
  )

  it.live("stops the whole team when the user stops the lead, and tells nobody", () =>
    Effect.gen(function* () {
      const { session } = yield* start("chief")
      const sessions = yield* Session.Service
      const drawing = yield* Deferred.make<void>()
      const asked = yield* script({
        chief: (last) =>
          last.includes("Build the shop")
            ? call("share", { tasks: [task("look", "designer"), task("check", "tester", ["look"])] })
            : TestLLM.hangAfter(),
        designer: () =>
          Stream.fromEffect(Deferred.succeed(drawing, undefined)).pipe(Stream.flatMap(() => Stream.never)),
      })
      yield* sessions.prompt({ sessionID: session.id, text: "Build the shop" })
      yield* Deferred.await(drawing)
      yield* eventually(
        Effect.sync(() => asked.of("chief").length),
        (count) => count === 2,
      )
      yield* sessions.interrupt(session.id)
      const end = yield* settled(session.id)
      expect(end.tasks.map((item) => item.status)).toEqual(["cancelled", "cancelled"])
      expect(asked.of("tester")).toEqual([])
      expect(asked.of("chief")).toHaveLength(2)
    }),
  )

  it.live("forms a team from the agents a message names, and leaves other sessions alone", () =>
    Effect.gen(function* () {
      const { session } = yield* start("build")
      const sessions = yield* Session.Service
      const asked = yield* script({})
      const say = Effect.fnUntraced(function* (text: string, ...agents: ReadonlyArray<string>) {
        yield* sessions.prompt({ sessionID: session.id, text, agents: agents.map((name) => ({ name })) })
        yield* sessions.wait(session.id)
        return asked.all.at(-1)!.request
      })
      const alone = yield* say("Hello")
      expect(tools(alone)).toContain("subagent")
      expect(tools(alone)).not.toContain("team")
      expect(JSON.stringify(alone.system)).not.toContain("<team>")
      // One agent is an ordinary subagent.
      expect(tools(yield* say("Ask @writer", "writer"))).not.toContain("team")

      const together = yield* say("@designer and @writer, build it", "designer", "writer")
      expect(tools(together)).toContain("team")
      expect(tools(together)).not.toContain("subagent")
      const known = JSON.stringify([together.system, together.messages])
      expect(known).toContain("- designer (designer): Draws")
      expect(known).not.toContain("- tester")
      // From then on, naming one more brings it in.
      const more = yield* say("@tester too", "tester")
      expect(JSON.stringify([more.system, more.messages])).toContain("- tester (tester): Checks")
    }),
  )
})
