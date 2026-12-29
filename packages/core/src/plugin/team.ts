export * as TeamPlugin from "./team.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Team } from "@opencode/schema/team"
import { Cause, Clock, Effect, Option, Schema, Stream } from "effect"
import path from "node:path"
import { Agent } from "../agent.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { Job } from "../job.js"
import { KV } from "../kv.js"
import { Location } from "../location.js"
import { Model } from "../model.js"
import { Session } from "../session.js"
import { SessionBackground } from "../session/background.js"
import { SessionStore } from "../session/store.js"
import { SubagentCompletion } from "../session/subagent-completion.js"
import { TeamBoard } from "../team/board.js"
import { SessionTeam } from "../team/roster.js"
import { Locale } from "../util/locale.js"

// CloseCode (see FORK.md): agents that work together. The lead hands out tasks, members do them each in a session of
// their own, write to one another and see one another's results. The server moves the work along by itself (`TeamBoard`),
// so nobody spends a turn waiting, asking for news or copying what a teammate found.

/** Storage key prefix of a team's board, by its lead's Session. */
const PREFIX = "team:"
const decode = Schema.decodeUnknownOption(TeamBoard.State)
// A board is shared by every Location's plugin instance of this process.
const locks = KeyedMutex.makeUnsafe<Session.ID>()
// Files members are working on, by lead Session and absolute path. Another member's edit is refused until the task that
// holds one ends.
const claims = new Map<Session.ID, Map<string, { readonly owner: string; readonly file: string }>>()
// Identifies this server process: work an earlier one left behind may have nobody doing it.
let processBoot: string | undefined
const boot = () => (processBoot ??= crypto.randomUUID())

const TaskID = Schema.String.check(Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,39}$/u))
const Input = Schema.Struct({
  tasks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: TaskID.annotate({ description: "Short, such as `design`" }),
        to: Schema.String.annotate({ description: "A member's ID" }),
        title: Schema.String.annotate({ description: "3-6 words, shown to the user" }),
        brief: Schema.String,
        after: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
          description: "IDs of the tasks whose results it needs",
        }),
        images: Schema.optionalKey(Schema.Boolean).annotate({ description: "Pass on the images the user sent" }),
      }),
    ),
  ).annotate({ description: "Lead only" }),
  messages: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        to: Schema.String,
        text: Schema.String,
        reply: Schema.optionalKey(Schema.Boolean).annotate({ description: "You can't go on without an answer" }),
      }),
    ),
  ),
  read: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: "IDs of tasks to read in full" }),
  cancel: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: "IDs of tasks to drop. Lead only" }),
})
type Input = typeof Input.Type

const DESCRIPTION =
  "Work with your team: hand out tasks, write to members, read results. Several of each fit in one call. Without input, it lists the tasks."

export const Plugin = define({
  id: "opencode.team",
  effect: Effect.fn("TeamPlugin")(function* (ctx) {
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    const jobs = yield* Job.Service
    const teams = yield* SessionTeam.Service
    const location = yield* Location.Service

    // Read before anything can write a board as this process's own.
    const found = yield* KV.scanAll(ctx.storage, PREFIX, 100).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to read the teams", { cause }).pipe(Effect.as([]))),
    )

    const read = Effect.fnUntraced(function* (root: Session.ID) {
      return Option.map(decode(yield* ctx.storage.get(PREFIX + root)), (state) => structuredClone(state) as Board).pipe(
        Option.getOrUndefined,
      )
    })

    /** What the app shows: the board, with the members nobody has called on yet. */
    const view = Effect.fnUntraced(function* (root: Session.ID, saved: Board | undefined) {
      const session = yield* store.get(root)
      if (!session) return null
      const team = yield* teams.load(session)
      if (!team) return saved && TeamBoard.working(saved) ? TeamBoard.view(saved, false) : null
      const board = saved ? structuredClone(saved) : TeamBoard.create({ ...team, boot: boot() })
      if (!saved) TeamBoard.leadOf(board).busy = (yield* sessions.active).has(root)
      for (const agent of team.agents) TeamBoard.enlist(board, agent.id, team.agents)
      return TeamBoard.view(board, SessionTeam.named(session).length > 0)
    })

    const publish = (root: Session.ID, board: Board | undefined): Effect.Effect<void> =>
      view(root, board).pipe(
        Effect.flatMap((team) => rpc.events.emit("changed", { sessionID: root, team })),
        Effect.catchCause((cause) => Effect.logWarning("failed to publish a team change", { root, cause })),
      )

    const save = Effect.fnUntraced(function* (board: Board) {
      board.boot = boot()
      const held = claims.get(board.root)
      for (const [file, claim] of held ?? []) if (!TeamBoard.engaged(board, claim.owner)) held?.delete(file)
      yield* ctx.storage.set(PREFIX + board.root, board)
      yield* publish(board.root, board)
    })

    /** The user's latest message, which every member who gets a task is given once. */
    const asked = Effect.fnUntraced(
      function* (root: Session.ID) {
        const message = (yield* store.messages({ sessionID: root, type: "user", order: "desc", limit: 1 }))[0]
        return message?.type === "user" ? message : undefined
      },
      Effect.orElseSucceed(() => undefined),
    )

    const act: (board: Board, action: TeamBoard.Action) => Effect.Effect<void, unknown> = Effect.fnUntraced(
      function* (board, action) {
        const member = TeamBoard.find(board, action.member)
        if (!member?.sessionID) return
        if (action.type === "interrupt") return yield* sessions.interrupt(member.sessionID).pipe(Effect.asVoid)
        const root = yield* sessions.get(board.root)
        if (action.joins) {
          const team = yield* teams.load(root)
          const agent = yield* agents.get(Agent.ID.make(member.agent))
          if (!team || !agent) return yield* new ToolFailure({ message: `The agent "${member.agent}" is gone.` })
          const model = yield* Model.forAgent(models, agent, root.model)
          yield* sessions.create({
            id: member.sessionID,
            parentID: root.id,
            title: member.name,
            agent: agent.id,
            ...(model === undefined ? {} : { model }),
            metadata: {
              ...root.metadata,
              [SessionTeam.MEMBER_KEY]: {
                sessionID: member.sessionID,
                root: root.id,
                id: member.id,
                lead: team.lead.id,
                agents: team.agents.map((item) => item.id),
              } satisfies SessionTeam.Marker,
            },
            // An agent only allowed a few tools still has to answer its team.
            permissions: [...(root.permissions ?? []), { action: SessionTeam.TOOL, resource: "*", effect: "allow" }],
          })
        }
        const text = TeamBoard.render(action)
        if (action.type === "task") {
          const images = action.task.images
            ? ((yield* asked(board.root))?.files ?? []).filter((file) => file.mime.startsWith("image/"))
            : []
          return yield* sessions
            .prompt({
              sessionID: member.sessionID,
              text,
              ...(images.length === 0
                ? {}
                : { files: images.map((file) => ({ uri: `data:${file.mime};base64,${file.data}`, name: file.name })) }),
              metadata: { source: "team", task: action.task.id },
            })
            .pipe(Effect.asVoid)
        }
        const french = Locale.french()
        const authors = [...new Set(action.notes.map((note) => TeamBoard.find(board, note.from)?.name ?? note.from))]
        yield* sessions.synthetic({
          sessionID: member.sessionID,
          text,
          description:
            action.tasks.length > 0
              ? french
                ? "Rapport de l'équipe"
                : "Team report"
              : `${french ? "Message de" : "Message from"} ${authors.join(", ")}`,
          metadata: { source: "team" },
        })
      },
    )

    /** Saves the board, then does what it calls for. A member that can't be reached has failed what it was given. */
    const perform: (board: Board, actions: ReadonlyArray<TeamBoard.Action>) => Effect.Effect<void> = Effect.fnUntraced(
      function* (board, first) {
        let actions = first
        yield* save(board)
        while (actions.length > 0) {
          const next = yield* Effect.forEach(actions, (action) =>
            act(board, action).pipe(
              Effect.as<TeamBoard.Action[]>([]),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("failed to reach a team member", { member: action.member, cause }).pipe(
                      Effect.as(
                        action.type === "interrupt"
                          ? []
                          : TeamBoard.idle(board, action.member, { status: "failed", text: Cause.pretty(cause) }),
                      ),
                    ),
              ),
            ),
          )
          actions = next.flat()
          if (actions.length > 0) yield* save(board)
        }
      },
      Effect.uninterruptible,
    )

    const execute = (input: Input, sessionID: Session.ID) =>
      Effect.gen(function* () {
        const session = yield* sessions.get(sessionID)
        const team = yield* teams.load(session)
        if (!team) return yield* new ToolFailure({ message: "This session has no team." })
        return yield* locks.withLock(team.root)(
          Effect.gen(function* () {
            const saved = yield* read(team.root)
            const board = saved ?? TeamBoard.create({ ...team, boot: boot() })
            const self = TeamBoard.bySession(board, sessionID)
            if (!self) return yield* new ToolFailure({ message: "This session is not in the team any more." })
            const check = (refused: string | undefined) =>
              refused === undefined ? Effect.void : Effect.fail(new ToolFailure({ message: refused }))
            if (!self.lead && (input.tasks?.length || input.cancel?.length))
              yield* check("Only the lead hands out and cancels tasks. Write to a member, or to the lead.")

            const last = self.lead ? yield* asked(team.root) : undefined
            TeamBoard.request(board, last && { id: last.id, text: last.text })
            // The user can hand the conversation to another agent: the lead is whoever runs it.
            const name = (id: string) => (id === team.lead.id ? TeamBoard.leadOf(board).id : id)
            for (const item of [...(input.tasks ?? []), ...(input.messages ?? [])])
              yield* check(TeamBoard.enlist(board, name(item.to), team.agents))

            const actions: TeamBoard.Action[] = []
            const output: string[] = []
            if (input.cancel?.length) {
              const dropped = TeamBoard.cancel(board, input.cancel)
              if ("refused" in dropped) return yield* new ToolFailure({ message: dropped.refused })
              actions.push(...dropped.actions)
              output.push(`Cancelled: ${input.cancel.join(", ")}.`)
            }
            const now = yield* Clock.currentTimeMillis
            for (const item of input.messages ?? []) {
              const to = name(item.to)
              const sent = TeamBoard.send(board, { ...item, from: self.id, to }, now)
              if ("refused" in sent) return yield* new ToolFailure({ message: sent.refused })
              actions.push(...sent.actions)
              if (sent.actions.length === 0)
                output.push(`${to} is not at work: it reads your message with its next task or question.`)
            }
            if (input.messages?.some((item) => item.reply))
              output.push("The answer will be your next message: end your response now.")
            if (input.tasks?.length) {
              yield* check(TeamBoard.assign(board, input.tasks))
              actions.push(...TeamBoard.proceed(board))
              output.push(
                TeamBoard.summary(board),
                "You get one <team-report> when every task has ended. End your response now, unless some of the work is yours.",
              )
            }
            for (const id of input.read ?? []) {
              const task = board.tasks.find((item) => item.id === id)
              if (!task) return yield* new ToolFailure({ message: `There is no task "${id}".` })
              output.push(
                [
                  `<result task="${id}" from="${task.to}" status="${task.status}">`,
                  task.result ?? "",
                  "</result>",
                ].join("\n"),
              )
            }
            if (saved || actions.length > 0 || input.messages?.length) yield* perform(board, actions)
            return output.join("\n") || (Object.keys(input).length > 0 ? "Done." : TeamBoard.summary(board))
          }),
        )
      })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: SessionTeam.TOOL,
          options: { codemode: false },
          description: DESCRIPTION,
          input: Input,
          output: Schema.String,
          execute: (input, context) =>
            execute(input, context.sessionID).pipe(
              Effect.map((output) => ({ output, content: output })),
              Effect.mapError((error) =>
                error instanceof ToolFailure
                  ? error
                  : new ToolFailure({ message: "The team can't be reached.", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)

    const stop = Effect.fn("TeamPlugin.stop")(
      function* (root: Session.ID) {
        const board = yield* read(root)
        if (!board) return
        claims.delete(root)
        const actions = TeamBoard.stop(board)
        TeamBoard.leadOf(board).busy = (yield* sessions.active).has(root)
        yield* perform(board, actions)
      },
      (effect, root) => locks.withLock(root)(effect),
    )
    yield* teams.onStop((root) =>
      Effect.gen(function* () {
        yield* stop(root)
        const members = (yield* read(root))?.members.filter((member) => !member.lead) ?? []
        yield* Effect.forEach(
          members.flatMap((member) => member.sessionID ?? []),
          (sessionID) => sessions.wait(sessionID).pipe(Effect.ignore),
          { discard: true },
        )
      }),
    )

    const rootOf = Effect.fnUntraced(function* (sessionID: Session.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return undefined
      return SessionTeam.marker(session)?.root ?? (session.parentID === undefined ? session.id : undefined)
    })
    const shown = Effect.fnUntraced(function* (root: Session.ID | undefined) {
      return root === undefined ? null : yield* view(root, yield* read(root))
    })

    const rpc = yield* ctx.rpc
      .register(Team.Definition, {
        get: (input) => rootOf(input.sessionID).pipe(Effect.flatMap(shown)),
        stop: Effect.fnUntraced(function* (input) {
          const root = yield* rootOf(input.sessionID)
          if (root !== undefined) yield* stop(root)
          return yield* shown(root)
        }),
        dissolve: Effect.fnUntraced(function* (input) {
          const root = yield* rootOf(input.sessionID)
          if (root === undefined) return null
          yield* stop(root)
          const session = yield* store.get(root)
          if (session) {
            const { [SessionTeam.NAMED_KEY]: _, ...metadata } = session.metadata ?? {}
            yield* sessions.setMetadata({ sessionID: root, metadata }).pipe(Effect.ignore)
          }
          yield* publish(root, yield* read(root))
          return yield* shown(root)
        }),
      })
      .pipe(Effect.orDie)

    /** Two agents named in one message work together. One more joins the team there is. */
    yield* ctx.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        const mentions = event.prompt.agents ?? []
        if (mentions.length === 0) return
        const session = yield* store.get(event.sessionID)
        if (!session || session.parentID !== undefined) return
        const team = yield* teams.load(session)
        const known = (yield* agents.list()).filter((agent) => !agent.hidden)
        const lead = (yield* agents.select(session.agent)).id
        const fresh = [
          ...new Set(
            mentions.flatMap((mention) => {
              const agent = known.find((item) => item.id === mention.name || item.name === mention.name)
              return !agent || agent.id === lead || team?.agents.some((item) => item.id === agent.id) ? [] : [agent.id]
            }),
          ),
        ]
        if (fresh.length < (team ? 1 : 2)) return
        yield* sessions.setMetadata({
          sessionID: session.id,
          metadata: {
            ...session.metadata,
            [SessionTeam.NAMED_KEY]: {
              sessionID: session.id,
              agents: [...SessionTeam.named(session), ...fresh],
            } satisfies typeof SessionTeam.Named.Type,
          },
        })
        yield* publish(session.id, yield* read(session.id))
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to form a team", { cause }))),
    )

    // A member's file is its own until its task ends: two agents writing one file would undo each other's work.
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.gen(function* () {
        if (event.action !== "edit" || event.effect === "deny") return
        const session = yield* store.get(event.sessionID)
        if (!session) return
        const member = SessionTeam.marker(session)
        const held = claims.get(member?.root ?? session.id)
        const files = event.resources.map((file) => {
          const absolute = path.resolve(location.directory, file)
          // Windows and macOS take Look.css and look.css for one file.
          return {
            file,
            key: process.platform === "win32" || process.platform === "darwin" ? absolute.toLowerCase() : absolute,
          }
        })
        const taken = files.flatMap((item) => held?.get(item.key) ?? []).find((claim) => claim.owner !== member?.id)
        if (taken) {
          event.effect = "deny"
          event.message = `${taken.file} belongs to the task ${taken.owner} is working on. Leave it, and tell ${taken.owner} with the \`team\` tool what you need changed there.`
          return
        }
        if (!member) return
        const own = held ?? new Map<string, { owner: string; file: string }>()
        for (const item of files) if (!own.has(item.key)) own.set(item.key, { owner: member.id, file: item.file })
        claims.set(member.root, own)
      }),
    )

    /** How a member's turn ended, or undefined when it goes on by itself. */
    const ending = Effect.fnUntraced(function* (session: Session.Info) {
      // What arrived as the turn ended starts another one.
      const pending = yield* sessions.inbox(session.id).pipe(Effect.orElseSucceed(() => []))
      if (pending.length > 0) return undefined
      // Its own subagents, scripts and images wake it again. A shell may be a server that never ends.
      const background = yield* SessionBackground.outstanding(jobs, store, session.id)
      if (background.some((work) => work.kind !== "shell" && work.sessionID === session.id)) return undefined
      const messages = yield* store
        .messages({ sessionID: session.id, type: "assistant", order: "desc", limit: 1 })
        .pipe(Effect.orElseSucceed((): SessionMessage.Info[] => []))
      return SubagentCompletion.text(messages[0])
    })

    const settle = Effect.fnUntraced(function* (
      board: Board,
      session: Session.Info,
      result: TeamBoard.Ending | undefined,
    ) {
      const member = TeamBoard.bySession(board, session.id)
      if (!member) return
      const files = [...(claims.get(board.root)?.values() ?? [])].flatMap((claim) =>
        claim.owner === member.id ? [claim.file] : [],
      )
      const done = result ?? { status: "done" as const, text: yield* ending(session) }
      if (done.text === undefined) return
      yield* perform(board, TeamBoard.idle(board, member.id, { status: done.status, text: done.text }, files))
    })

    yield* ctx.event
      .subscribe({
        types: [
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.deleted",
        ],
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event.type === "session.deleted") {
              claims.delete(event.data.sessionID)
              return yield* ctx.storage.remove(PREFIX + event.data.sessionID)
            }
            const session = yield* store.get(event.data.sessionID)
            const root = session && (yield* rootOf(session.id))
            if (!root) return
            // The user stopped the lead: the team stops too, unless the lead was only cut short to go on with a message.
            if (event.type === "session.execution.interrupted" && root === session.id) {
              if (event.data.reason !== "user") return
              return yield* Effect.sleep("1 second").pipe(
                Effect.andThen(sessions.active),
                Effect.flatMap((active) => (active.has(root) ? Effect.void : stop(root))),
                Effect.forkScoped,
                Effect.asVoid,
              )
            }
            yield* locks.withLock(root)(
              Effect.gen(function* () {
                const board = yield* read(root)
                const member = board && TeamBoard.bySession(board, session.id)
                if (!member) return
                if (event.type === "session.execution.started") {
                  if (member.busy && member.notes.length === 0) return
                  return yield* perform(board, TeamBoard.started(board, member.id))
                }
                if (event.type === "session.execution.succeeded") return yield* settle(board, session, undefined)
                if (event.type === "session.execution.failed")
                  return yield* settle(board, session, { status: "failed", text: event.data.error.message })
                // Work cut short by the app closing resumes with it; a superseded turn goes on in the next one.
                if (event.data.reason === "shutdown" || event.data.reason === "superseded") return
                yield* settle(board, session, { status: "stopped", text: "Stopped by the user." })
              }),
            )
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("failed to move a team along", { sessionID: event.data.sessionID, cause }),
            ),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )

    // The sessions an earlier process was running resume by themselves. A member that did not has nobody working for it.
    yield* Effect.gen(function* () {
      yield* Effect.sleep(teams.recovery)
      for (const entry of found) {
        const root = Session.ID.make(entry.key.slice(PREFIX.length))
        const session = yield* store.get(root)
        if (!session) {
          yield* ctx.storage.remove(entry.key)
          continue
        }
        const left = Option.getOrUndefined(decode(entry.value))
        if (session.location.directory !== location.directory || !left || left.boot === boot()) continue
        const busy = new Set(left.members.flatMap((member) => (member.busy ? [member.id] : [])))
        yield* locks.withLock(root)(
          Effect.gen(function* () {
            const board = yield* read(root)
            if (!board) return
            const active = yield* sessions.active
            const lost = board.members.filter(
              (member) => busy.has(member.id) && member.busy && (!member.sessionID || !active.has(member.sessionID)),
            )
            if (lost.length === 0) return
            const actions = lost.flatMap((member) =>
              TeamBoard.idle(board, member.id, { status: "stopped", text: "CloseCode closed before it finished." }),
            )
            yield* perform(board, actions)
          }),
        )
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to pick up the teams of an earlier process", { cause })),
      Effect.forkScoped,
    )
  }),
})

type Board = TeamBoard.Board
