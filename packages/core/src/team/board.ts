export * as TeamBoard from "./board.js"

// CloseCode (see FORK.md): what a team has to do and who does what. Nothing here talks to a model or a Session: each
// function changes the board and returns what has to happen next, so the server runs the team by itself. A model is only
// called for actual work: a task starts as soon as what it needs is done, a teammate that only gets some information is
// not woken for it, and the lead hears back once, when everything has ended.

import { Schema, type Types } from "effect"
import { Session } from "@opencode/schema/session"
import { Team } from "@opencode/schema/team"

/** What a result keeps when it is passed on. The rest is a `read` away. */
export const RESULT_CHARS = 3_000
/** What the user's request keeps when it is passed on. */
export const REQUEST_CHARS = 4_000
/** Messages the members can send for one request of the user, so two of them can't talk forever. */
export const MAX_MESSAGES = 40
export const MAX_MEMBERS = 12
const MAX_OPEN_TASKS = 30
/** Ended tasks and messages kept for the app and for `read`. */
const MAX_KEPT = 60
/** What the board keeps of a result, for `read`. */
const KEPT_CHARS = 20_000

const Note = Schema.Struct({ from: Schema.String, text: Schema.String, reply: Schema.optionalKey(Schema.Boolean) })
export type Note = typeof Note.Type

const Member = Schema.Struct({
  id: Schema.String,
  agent: Schema.String,
  name: Schema.String,
  lead: Schema.Boolean,
  sessionID: Schema.optionalKey(Session.ID),
  /** A model is at work in its Session, or about to be. */
  busy: Schema.Boolean,
  /** Told to it at its next turn. */
  notes: Schema.Array(Note),
  /** The user's request it was last given. */
  seen: Schema.optionalKey(Schema.String),
})

const Task = Schema.Struct({
  id: Schema.String,
  to: Schema.String,
  title: Schema.String,
  brief: Schema.String,
  after: Schema.Array(Schema.String),
  /** Passes the images of the user's request on. */
  images: Schema.optionalKey(Schema.Boolean),
  status: Team.TaskStatus,
  result: Schema.optionalKey(Schema.String),
  files: Schema.Array(Schema.String),
  /** The lead knows how it ended. */
  reported: Schema.Boolean,
})
export type Task = typeof Task.Type

export const State = Schema.Struct({
  root: Session.ID,
  members: Schema.Array(Member),
  tasks: Schema.Array(Task),
  /** Questions whose author can't go on without the answer. */
  asks: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
  messages: Schema.Array(Team.Message),
  /** The user's request the team works on, and the messages sent for it. */
  request: Schema.optionalKey(Schema.Struct({ id: Schema.String, text: Schema.String })),
  sent: Schema.Finite,
  /** The server process that last wrote it. */
  boot: Schema.String,
})
export type State = typeof State.Type
export type Board = Types.DeepMutable<State>
type BoardMember = Board["members"][number]
type BoardTask = Board["tasks"][number]

export type Action =
  | {
      readonly type: "task"
      readonly member: string
      /** Its Session has yet to be created. */
      readonly joins: boolean
      readonly task: Task
      readonly request?: string
      readonly results: ReadonlyArray<Task>
      readonly notes: ReadonlyArray<Note>
    }
  | {
      readonly type: "tell"
      readonly member: string
      readonly joins: boolean
      readonly notes: ReadonlyArray<Note>
      /** Tasks that ended since the lead was last told. */
      readonly tasks: ReadonlyArray<Task>
      /** How a question is to be answered: a turn of its own is the answer, but not one that works on a task. */
      readonly answer: "response" | "tool"
    }
  | { readonly type: "interrupt"; readonly member: string }

export interface Assignment {
  readonly id: string
  readonly to: string
  readonly title: string
  readonly brief: string
  readonly after?: ReadonlyArray<string>
  readonly images?: boolean
}

export const create = (input: {
  readonly root: Session.ID
  readonly lead: { readonly id: string; readonly name: string }
  readonly boot: string
}): Board => ({
  root: input.root,
  members: [
    {
      id: input.lead.id,
      agent: input.lead.id,
      name: input.lead.name,
      lead: true,
      sessionID: input.root,
      busy: true,
      notes: [],
    },
  ],
  tasks: [],
  asks: [],
  messages: [],
  sent: 0,
  boot: input.boot,
})

export const find = (board: State, id: string) => board.members.find((member) => member.id === id)
export const bySession = (board: State, sessionID: string) =>
  board.members.find((member) => member.sessionID === sessionID)
export const leadOf = <B extends State>(board: B): B["members"][number] => board.members.find((member) => member.lead)!

const mutable = (board: Board, id: string) => board.members.find((member) => member.id === id)!
const running = (board: Board, member: string) =>
  board.tasks.find((task) => task.to === member && task.status === "running")
const open = (task: Pick<Task, "status">) => task.status === "waiting" || task.status === "running"

/**
 * The member `to` names, added to the board the first time it is given something. Its reason when there is none:
 * `agents` are those the team has now.
 */
export const enlist = (
  board: Board,
  to: string,
  agents: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): string | undefined => {
  if (find(board, to)) return undefined
  const [, id, copy] = /^(.*?)(?:#([2-9]))?$/.exec(to) ?? []
  const agent = agents.find((item) => item.id === id)
  if (!agent)
    return `No member is called "${to}". Members: ${[leadOf(board).id, ...agents.map((item) => item.id)].join(", ")}.`
  if (board.members.length >= MAX_MEMBERS) return `A team has ${MAX_MEMBERS} members at most.`
  board.members.push({
    id: to,
    agent: agent.id,
    name: copy ? `${agent.name} ${copy}` : agent.name,
    lead: false,
    busy: false,
    notes: [],
  })
  return undefined
}

/** The user asked for something new: what the team is told of it, and a fresh allowance of messages. */
export const request = (board: Board, next: { readonly id: string; readonly text: string } | undefined) => {
  if (!next || board.request?.id === next.id) return
  board.request = { id: next.id, text: clip(next.text, REQUEST_CHARS) }
  board.sent = 0
}

/** Adds the lead's tasks. The reason when one can't be: nothing is added then. */
export const assign = (board: Board, items: ReadonlyArray<Assignment>): string | undefined => {
  if (board.tasks.filter(open).length + items.length > MAX_OPEN_TASKS)
    return `A team works on ${MAX_OPEN_TASKS} tasks at most.`
  const ids = new Set(board.tasks.map((task) => task.id))
  for (const item of items) {
    if (ids.has(item.id)) return `There already is a task "${item.id}". Give the new one another id.`
    ids.add(item.id)
    if (mutable(board, item.to).lead) return `Task "${item.id}" is for the lead: only members get tasks.`
  }
  for (const item of items) {
    const unknown = (item.after ?? []).find((id) => !ids.has(id))
    if (unknown !== undefined) return `Task "${item.id}" needs "${unknown}", which is not a task.`
  }
  const needs = new Map(items.map((item) => [item.id, item.after ?? []]))
  const circular = (id: string, seen: ReadonlySet<string>): boolean =>
    seen.has(id) || (needs.get(id) ?? []).some((next) => circular(next, new Set([...seen, id])))
  const stuck = items.find((item) => circular(item.id, new Set()))
  if (stuck) return `Task "${stuck.id}" would wait for itself.`
  board.tasks.push(
    ...items.map(
      (item): BoardTask => ({
        id: item.id,
        to: item.to,
        title: item.title,
        brief: item.brief,
        after: [...(item.after ?? [])],
        ...(item.images ? { images: true } : {}),
        status: "waiting",
        files: [],
        reported: false,
      }),
    ),
  )
  return undefined
}

/** Starts what can start, and tells the lead once nothing is left to do. */
export const proceed = (board: Board): Action[] => {
  const actions: Action[] = []
  let changed = true
  while (changed) {
    changed = false
    for (const task of board.tasks) {
      if (task.status !== "waiting") continue
      const needs = task.after.map((id) => board.tasks.find((item) => item.id === id))
      const broken = needs.find((need) => need?.status === "failed" || need?.status === "cancelled")
      if (broken) {
        task.status = "cancelled"
        task.result = `Not started: it needs "${broken.id}", which did not finish.`
        changed = true
        continue
      }
      const owner = mutable(board, task.to)
      if (needs.some((need) => need && need.status !== "done") || owner.busy || running(board, owner.id)) continue
      task.status = "running"
      const joins = enter(owner)
      const news = board.request && owner.seen !== board.request.id ? board.request : undefined
      if (news) owner.seen = news.id
      actions.push({
        type: "task",
        member: owner.id,
        joins,
        task: snapshot(task),
        ...(news ? { request: news.text } : {}),
        results: needs.flatMap((need) => (need ? [snapshot(need)] : [])),
        notes: owner.notes.splice(0),
      })
    }
  }
  const ended = board.tasks.filter((task) => !open(task) && !task.reported)
  if (ended.length > 0 && !board.tasks.some(open)) actions.push(tell(board, leadOf(board).id))
  trim(board)
  return actions
}

/** Sends a message. The reason when it can't be. */
export const send = (
  board: Board,
  message: { readonly from: string; readonly to: string; readonly text: string; readonly reply?: boolean },
  now: number,
): { readonly refused: string } | { readonly actions: Action[] } => {
  const from = mutable(board, message.from)
  const to = mutable(board, message.to)
  if (from === to) return { refused: "You can't write to yourself." }
  if (!from.lead && board.sent >= MAX_MESSAGES)
    return {
      refused:
        "The team used up its messages for this request. Finish with what you have, and name what is left open in your result.",
    }
  board.sent += 1
  board.messages.push({ from: from.id, to: to.id, text: clip(message.text, 600), at: now })
  const answers = board.asks.some((ask) => ask.from === to.id && ask.to === from.id)
  board.asks = board.asks.filter((ask) => ask.from !== to.id || ask.to !== from.id)
  if (message.reply) board.asks.push({ from: from.id, to: to.id })
  to.notes.push({ from: from.id, text: message.text, ...(message.reply ? { reply: true } : {}) })
  const waits = board.asks.some((ask) => ask.from === to.id)
  // Plain information waits for the next turn of a member that is not at work: it doesn't cost a turn by itself.
  return { actions: to.busy || message.reply || (answers && !waits) ? [tell(board, to.id)] : [] }
}

/** A member's Session started working, whoever made it. */
export const started = (board: Board, id: string): Action[] => {
  const member = mutable(board, id)
  member.busy = true
  return member.notes.length > 0 ? [tell(board, id)] : []
}

export interface Ending {
  readonly status: "done" | "failed" | "stopped"
  /** Its final response, or what went wrong. */
  readonly text: string
}

/** A member's Session ended its turn. */
export const idle = (board: Board, id: string, ending: Ending, files: ReadonlyArray<string> = []): Action[] => {
  const member = mutable(board, id)
  member.busy = false
  const actions: Action[] = []
  // A question it did not answer with the tool is answered by how its turn ended, so nobody waits for ever.
  const asked = board.asks.filter((ask) => ask.to === id)
  board.asks = board.asks.filter((ask) => ask.to !== id)
  for (const ask of asked) {
    const author = mutable(board, ask.from)
    author.notes.push({
      from: id,
      text: member.lead
        ? "(No answer. Go on with your best judgment, and say in your result what you assumed.)"
        : ending.status === "done"
          ? clip(ending.text, RESULT_CHARS)
          : `(It could not answer: ${ending.text})`,
    })
    if (author.busy || !board.asks.some((other) => other.from === author.id)) actions.push(tell(board, author.id))
  }
  const task = running(board, id)
  if (task && (ending.status !== "done" || !board.asks.some((ask) => ask.from === id))) {
    task.status = ending.status === "done" ? "done" : "failed"
    task.result = clip(ending.text, KEPT_CHARS)
    task.files = [...files]
    board.asks = board.asks.filter((ask) => ask.from !== id)
  }
  return [...actions, ...proceed(board)]
}

/** Drops tasks at the lead's request. */
export const cancel = (board: Board, ids: ReadonlyArray<string>): { refused: string } | { actions: Action[] } => {
  const tasks = ids.map((id) => board.tasks.find((task) => task.id === id))
  const unknown = ids.find((_, index) => !tasks[index])
  if (unknown !== undefined) return { refused: `There is no task "${unknown}".` }
  return { actions: [...tasks.flatMap((task) => (task && open(task) ? drop(board, task) : [])), ...proceed(board)] }
}

/** Ends all work, without telling the lead: the user asked for it. */
export const stop = (board: Board): Action[] => {
  const actions = board.tasks.filter(open).flatMap((task) => drop(board, task))
  board.asks = []
  for (const member of board.members) member.notes = []
  for (const task of board.tasks) task.reported = true
  const stopped = new Set(actions.flatMap((action) => (action.type === "interrupt" ? [action.member] : [])))
  return [
    ...actions,
    ...board.members
      .filter((member) => !member.lead && member.busy && !stopped.has(member.id))
      .map((member): Action => ({ type: "interrupt", member: member.id })),
  ]
}

/** At work, or paused in the middle of a task. */
export const engaged = (board: State, id: string) =>
  find(board, id)?.busy === true || board.tasks.some((task) => task.to === id && task.status === "running")

export const working = (board: State) =>
  board.tasks.some(open) || board.members.some((member) => !member.lead && member.busy)

function drop(board: Board, task: BoardTask): Action[] {
  const at = task.status === "running"
  task.status = "cancelled"
  task.reported = true
  if (!at) return []
  board.asks = board.asks.filter((ask) => ask.from !== task.to)
  return mutable(board, task.to).busy ? [{ type: "interrupt", member: task.to }] : []
}

/** Hands a member everything it has not been told, and counts it as at work. */
function tell(board: Board, id: string): Action {
  const member = mutable(board, id)
  const idle = !member.busy
  const joins = enter(member)
  const tasks = member.lead ? board.tasks.filter((task) => !open(task) && !task.reported) : []
  for (const task of tasks) task.reported = true
  return {
    type: "tell",
    member: id,
    joins,
    notes: member.notes.splice(0),
    tasks: tasks.map(snapshot),
    answer: member.lead || (!idle && running(board, id)) ? "tool" : "response",
  }
}

function enter(member: BoardMember) {
  const joins = member.sessionID === undefined
  if (joins) member.sessionID = Session.ID.create()
  member.busy = true
  return joins
}

const snapshot = (task: BoardTask): Task => structuredClone(task)

/** Old tasks go once the lead was told of them and nothing needs them. */
function trim(board: Board) {
  const needed = new Set(board.tasks.filter(open).flatMap((task) => task.after))
  const old = board.tasks.filter((task) => !open(task) && task.reported && !needed.has(task.id))
  const dropped = new Set(old.slice(0, Math.max(0, board.tasks.length - MAX_KEPT)).map((task) => task.id))
  if (dropped.size > 0) board.tasks = board.tasks.filter((task) => !dropped.has(task.id))
  if (board.messages.length > MAX_KEPT) board.messages = board.messages.slice(-MAX_KEPT)
}

export const clip = (text: string, max: number, more = "…") =>
  // Never half of a character such as an emoji.
  text.length <= max
    ? text
    : `${text
        .slice(0, max)
        .replace(/[\uD800-\uDBFF]$/, "")
        .trimEnd()}${more}`

/** A task's result as teammates get it. */
const result = (task: Task) =>
  [
    `<result task="${task.id}" from="${task.to}" status="${task.status}"${task.files.length > 0 ? ` files="${task.files.join(", ")}"` : ""}>`,
    clip(task.result ?? "", RESULT_CHARS, `\n[Cut here. The rest: \`team\` with read: "${task.id}"]`),
    "</result>",
  ].join("\n")

const message = (note: Note, answer: "response" | "tool") =>
  [
    `<team-message from="${note.from}">`,
    note.text,
    "</team-message>",
    ...(note.reply
      ? [
          answer === "response"
            ? `(${note.from} waits for your answer: your final response is sent to them.)`
            : `(${note.from} waits for your answer: send it with the \`team\` tool, then go on with your work.)`,
        ]
      : []),
  ].join("\n")

/** What a member is told by an action. */
export const render = (action: Exclude<Action, { type: "interrupt" }>) =>
  [
    ...(action.joins ? [`You are "${action.member}" in the team your instructions describe.`] : []),
    ...(action.type === "task"
      ? [
          `<team-task id="${action.task.id}" title="${action.task.title}">\n${action.task.brief}\n</team-task>`,
          ...(action.request ? [`<user-request>\n${action.request}\n</user-request>`] : []),
          ...action.results.map(result),
        ]
      : action.tasks.length > 0
        ? [["<team-report>", ...action.tasks.map(result), "</team-report>"].join("\n")]
        : []),
    ...action.notes.map((note) => message(note, action.type === "tell" ? action.answer : "tool")),
  ].join("\n\n")

/** The board as a member reads it. */
export const summary = (board: State) => {
  const lines = board.tasks.map((task) => {
    const needs = task.after.filter((id) => board.tasks.some((item) => item.id === id && item.status !== "done"))
    return `- ${task.id} (${task.to}): ${task.title} [${task.status}${task.status === "waiting" && needs.length > 0 ? ` for ${needs.join(", ")}` : ""}]`
  })
  return lines.length > 0 ? lines.join("\n") : "No task yet."
}

/** What the app shows. */
export const view = (board: State, adhoc: boolean): Team.View => ({
  ...(board.tasks.some(open)
    ? {
        progress: {
          ended: board.tasks.filter((task) => !open(task) && !task.reported).length,
          total: board.tasks.filter((task) => !task.reported).length,
        },
      }
    : {}),
  sessionID: board.root,
  adhoc,
  members: board.members.map((member) => ({
    id: member.id,
    name: member.name,
    lead: member.lead,
    ...(member.sessionID === undefined ? {} : { sessionID: member.sessionID }),
    status: member.busy ? "working" : board.asks.some((ask) => ask.from === member.id) ? "waiting" : "idle",
  })),
  tasks: board.tasks.map((task) => ({
    id: task.id,
    to: task.to,
    title: task.title,
    status: task.status,
    after: task.after,
    ...(task.result ? { summary: clip(task.result.replace(/\s+/g, " ").trim(), 280) } : {}),
    files: task.files,
  })),
  messages: board.messages.slice(-20),
})
