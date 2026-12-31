import { describe, expect, test } from "bun:test"
import { TeamBoard } from "@opencode/core/team/board"
import { Session } from "@opencode/schema/session"

// CloseCode (see FORK.md): how a team's work moves along, without a model or a Session.
const root = Session.ID.make("ses_root")
const agents = [
  { id: "designer", name: "Designer" },
  { id: "writer", name: "Writer" },
  { id: "tester", name: "Tester" },
]
const board = () => {
  const made = TeamBoard.create({ root, lead: { id: "chief", name: "Chief" }, boot: "test" })
  for (const agent of agents) TeamBoard.enlist(made, agent.id, agents)
  TeamBoard.request(made, { id: "msg_1", text: "Build the shop" })
  return made
}
const task = (id: string, to: string, after: string[] = []) => ({ id, to, title: id, brief: `Do ${id}`, after })
const done = (text: string): TeamBoard.Ending => ({ status: "done", text })
const seen = (actions: ReadonlyArray<TeamBoard.Action>) =>
  actions.map((action) => `${action.type} ${action.member}${action.type === "task" ? ` ${action.task.id}` : ""}`)
const text = (action: TeamBoard.Action | undefined) =>
  action && action.type !== "interrupt" ? TeamBoard.render(action) : ""

describe("TeamBoard", () => {
  test("runs tasks together, hands results on, and reports once when all of them have ended", () => {
    const team = board()
    expect(
      TeamBoard.assign(team, [
        task("look", "designer"),
        task("words", "writer"),
        task("check", "tester", ["look", "words"]),
      ]),
    ).toBeUndefined()
    const first = TeamBoard.proceed(team)
    expect(seen(first)).toEqual(["task designer look", "task writer words"])
    expect(text(first[0])).toBe(
      [
        'You are "designer" in the team your instructions describe.',
        '<team-task id="look" title="look">\nDo look\n</team-task>',
        "<user-request>\nBuild the shop\n</user-request>",
      ].join("\n\n"),
    )
    TeamBoard.idle(team, "chief", done("Handed out."))

    // Nobody is told anything while work goes on.
    expect(seen(TeamBoard.idle(team, "designer", done("Blue, in look.css"), ["look.css"]))).toEqual([])
    expect(TeamBoard.view(team, false).progress).toEqual({ ended: 1, total: 3 })
    const second = TeamBoard.idle(team, "writer", done("Copy in copy.md"))
    expect(seen(second)).toEqual(["task tester check"])
    expect(text(second[0])).toContain('<result task="look" from="designer" status="done" files="look.css">\nBlue')
    expect(text(second[0])).toContain('<result task="words" from="writer" status="done">\nCopy in copy.md\n</result>')

    const last = TeamBoard.idle(team, "tester", done("All good"))
    expect(seen(last)).toEqual(["tell chief"])
    expect(text(last[0])).toStartWith("<team-report>\n<result")
    expect(text(last[0]).match(/<result /g)).toHaveLength(3)
    expect(TeamBoard.working(team)).toBe(false)

    // A second round goes to the same Sessions, without the request they already have nor the old results.
    TeamBoard.assign(team, [task("fix", "designer", ["check"])])
    const again = TeamBoard.proceed(team)[0]
    expect(TeamBoard.view(team, false).progress).toEqual({ ended: 0, total: 1 })
    expect(text(again)).not.toContain("Build the shop")
    expect(text(again)).not.toContain("You are")
    expect(text(TeamBoard.idle(team, "designer", done("Fixed"))[0]).match(/<result /g)).toHaveLength(1)
  })

  test("keeps the tasks of one member in order, and gives a second copy of it its own", () => {
    const team = board()
    expect(TeamBoard.enlist(team, "designer#2", agents)).toBeUndefined()
    TeamBoard.assign(team, [task("a", "designer"), task("b", "designer"), task("c", "designer#2")])
    expect(seen(TeamBoard.proceed(team))).toEqual(["task designer a", "task designer#2 c"])
    expect(seen(TeamBoard.idle(team, "designer", done("a")))).toEqual(["task designer b"])
    expect(TeamBoard.find(team, "designer#2")).toMatchObject({ agent: "designer", name: "Designer 2" })
    expect(TeamBoard.enlist(team, "cook", agents)).toContain('No member is called "cook"')
    // As many as the work needs.
    for (let copy = 3; copy <= 40; copy++) expect(TeamBoard.enlist(team, `designer#${copy}`, agents)).toBeUndefined()
  })

  test("routes a question and its answer without the lead, and only then ends the task", () => {
    const team = board()
    TeamBoard.assign(team, [task("look", "designer"), task("words", "writer")])
    TeamBoard.proceed(team)
    TeamBoard.idle(team, "chief", done("Handed out."))
    TeamBoard.idle(team, "writer", done("Copy ready"))

    const asked = TeamBoard.send(
      team,
      { from: "designer", to: "writer", text: "How long is the title?", reply: true },
      1,
    )
    expect("actions" in asked && seen(asked.actions)).toEqual(["tell writer"])
    expect("actions" in asked && text(asked.actions[0])).toContain("your final response is sent to them")
    // The designer ends its turn to wait: its task goes on.
    expect(TeamBoard.idle(team, "designer", done("Waiting for the writer."))).toEqual([])
    expect(TeamBoard.view(team, false).members.find((member) => member.id === "designer")?.status).toBe("waiting")

    // The writer just answers: its final response goes to who asked, not to the lead.
    const answer = TeamBoard.idle(team, "writer", done("40 characters"))
    expect(seen(answer)).toEqual(["tell designer"])
    expect(text(answer[0])).toBe('<team-message from="writer">\n40 characters\n</team-message>')
    expect(seen(TeamBoard.idle(team, "designer", done("Title fits")))).toEqual(["tell chief"])
  })

  test("doesn't wake a member for plain information, and brings all its answers at once", () => {
    const team = board()
    TeamBoard.assign(team, [task("look", "designer")])
    TeamBoard.proceed(team)
    const told = TeamBoard.send(team, { from: "designer", to: "tester", text: "I use blue" }, 1)
    expect(told).toEqual({ actions: [] })

    for (const to of ["writer", "tester"])
      TeamBoard.send(team, { from: "designer", to, text: "Ready?", reply: true }, 1)
    TeamBoard.idle(team, "designer", done("Waiting"))
    // The first answer waits for the second one.
    const early = TeamBoard.send(team, { from: "writer", to: "designer", text: "Yes" }, 1)
    expect(early).toEqual({ actions: [] })
    const late = TeamBoard.send(team, { from: "tester", to: "designer", text: "Yes too" }, 1)
    expect("actions" in late && text(late.actions[0]).match(/<team-message/g)).toHaveLength(2)
  })

  test("never leaves a member waiting: failures, a silent lead and used up messages end the wait", () => {
    const team = board()
    TeamBoard.assign(team, [task("look", "designer"), task("words", "writer"), task("check", "tester", ["look"])])
    TeamBoard.proceed(team)
    TeamBoard.send(team, { from: "writer", to: "chief", text: "French or English?", reply: true }, 1)
    TeamBoard.idle(team, "writer", done("Waiting"))
    // One that reaches the designer in the middle of its task must not become that task's result.
    const busy = TeamBoard.send(team, { from: "chief", to: "designer", text: "Which blue?", reply: true }, 1)
    expect("actions" in busy && text(busy.actions[0])).toContain("send it with the `team` tool, then go on")
    team.asks = team.asks.filter((ask) => ask.from !== "chief")
    const silent = TeamBoard.idle(team, "chief", done("Handed out."))
    expect(seen(silent)).toEqual(["tell writer"])
    expect(text(silent[0])).toContain("best judgment")

    TeamBoard.send(team, { from: "writer", to: "designer", text: "Which font?", reply: true }, 1)
    TeamBoard.idle(team, "writer", done("Waiting"))
    // The designer fails: the writer hears it, and the task that needed the designer's never starts.
    const failed = TeamBoard.idle(team, "designer", { status: "failed", text: "quota" })
    expect(text(failed[0])).toContain("(It could not answer: quota)")
    const report = TeamBoard.idle(team, "writer", done("Words done"))
    expect(seen(report)).toEqual(["tell chief"])
    expect(text(report[0])).toContain('<result task="check" from="tester" status="cancelled">')
    expect(text(report[0])).toContain('it needs "look", which did not finish')

    team.sent = TeamBoard.MAX_MESSAGES
    expect(TeamBoard.send(team, { from: "writer", to: "tester", text: "Hi" }, 1)).toHaveProperty("refused")
    // Something new from the user starts a fresh count.
    TeamBoard.request(team, { id: "msg_2", text: "Now in green" })
    expect(TeamBoard.send(team, { from: "writer", to: "tester", text: "Hi" }, 1)).toHaveProperty("actions")
  })

  test("cancels and stops without a report", () => {
    const team = board()
    TeamBoard.assign(team, [task("look", "designer"), task("words", "writer"), task("check", "tester", ["look"])])
    TeamBoard.proceed(team)
    const cancelled = TeamBoard.cancel(team, ["look"])
    expect("actions" in cancelled && seen(cancelled.actions)).toEqual(["interrupt designer"])
    expect(TeamBoard.cancel(team, ["nope"])).toHaveProperty("refused")
    expect(TeamBoard.idle(team, "designer", { status: "stopped", text: "Stopped" })).toEqual([])
    expect(seen(TeamBoard.stop(team))).toEqual(["interrupt writer"])
    expect(TeamBoard.idle(team, "writer", { status: "stopped", text: "Stopped" })).toEqual([])
    expect(TeamBoard.working(team)).toBe(false)
  })

  test("refuses tasks it could never finish and leaves the board as it was", () => {
    const team = board()
    expect(TeamBoard.assign(team, [task("a", "designer", ["b"]), task("b", "writer", ["a"])])).toContain(
      "wait for itself",
    )
    expect(TeamBoard.assign(team, [task("a", "designer", ["zzz"])])).toContain('needs "zzz"')
    expect(TeamBoard.assign(team, [task("a", "chief")])).toContain("for the lead")
    expect(TeamBoard.assign(team, [task("a", "designer"), task("a", "writer")])).toContain("already is a task")
    expect(team.tasks).toEqual([])
  })

  test("cuts long results where they are passed on and keeps them whole for reading", () => {
    const team = board()
    TeamBoard.assign(team, [task("look", "designer")])
    TeamBoard.proceed(team)
    const report = text(TeamBoard.idle(team, "designer", done("x".repeat(10_000)))[0])
    expect(report.length).toBeLessThan(TeamBoard.RESULT_CHARS + 300)
    expect(report).toContain('`team` with read: "look"')
    expect(team.tasks[0]?.result).toHaveLength(10_000)
  })
})
