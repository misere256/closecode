export * as Team from "./team.js"

// CloseCode (see FORK.md): what the app shows of a team at work. The team itself lives in the server's team plugin.

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"
import { Session } from "./session.js"

export const Member = Schema.Struct({
  /** What teammates call it: its agent's ID, with `#2` for a second one of the same agent. */
  id: Schema.String,
  name: Schema.String,
  lead: Schema.Boolean,
  /** None until it is given something to do. */
  sessionID: optional(Session.ID),
  /** `waiting`: it asked a teammate something it can't go on without. */
  status: Schema.Literals(["working", "waiting", "idle"]),
}).annotate({ identifier: "Team.Member" })
export interface Member extends Schema.Schema.Type<typeof Member> {}

export const TaskStatus = Schema.Literals(["waiting", "running", "done", "failed", "cancelled"])
export type TaskStatus = typeof TaskStatus.Type

export const Task = Schema.Struct({
  id: Schema.String,
  to: Schema.String,
  title: Schema.String,
  status: TaskStatus,
  /** The tasks it needs first. */
  after: Schema.Array(Schema.String),
  /** The start of its result, or why it did not finish. */
  summary: optional(Schema.String),
  files: Schema.Array(Schema.String),
}).annotate({ identifier: "Team.Task" })
export interface Task extends Schema.Schema.Type<typeof Task> {}

export const Message = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  text: Schema.String,
  at: Schema.Finite,
}).annotate({ identifier: "Team.Message" })
export interface Message extends Schema.Schema.Type<typeof Message> {}

export const View = Schema.Struct({
  /** The lead's Session, which talks with the user. */
  sessionID: Session.ID,
  /** Formed by naming agents in a message rather than from the agent's own team. */
  adhoc: Schema.Boolean,
  members: Schema.Array(Member),
  tasks: Schema.Array(Task),
  /** How far the work under way is. None once its lead heard that it ended. */
  progress: optional(Schema.Struct({ ended: Schema.Finite, total: Schema.Finite })),
  /** The latest ones, oldest first. */
  messages: Schema.Array(Message),
}).annotate({ identifier: "Team.View" })
export interface View extends Schema.Schema.Type<typeof View> {}

const Input = Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Session.ID }))
const Output = Schema.toStandardSchemaV1(Schema.NullOr(View))

/** The team plugin's RPC. Each method takes the Session of the lead or of any member. */
export const Definition = Rpc.define({
  id: "opencode.team",
  methods: {
    get: { input: Input, output: Output },
    /** Interrupts every member and drops the tasks that have not ended. */
    stop: { input: Input, output: Output },
    /** Ends a team formed by naming agents; an agent's own team stays. */
    dissolve: { input: Input, output: Output },
  },
  events: {
    changed: {
      schema: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Session.ID, team: Schema.NullOr(View) })),
    },
  },
})
