export * as SessionTeam from "./roster.js"

// CloseCode (see FORK.md): who works together. An agent given teammates (`team` in its file) leads them in the user's
// conversations, and naming two agents or more in a message forms a team for that conversation. The lead and its members
// read the same description of the team and have the same tools, so a provider caches that start of their requests once.

import { Session } from "@opencode/schema/session"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Agent } from "../agent.js"
import { Instructions } from "../instructions/index.js"
import RULES from "./rules.txt"

/** The tool only Sessions of a team see. */
export const TOOL = "team"
/** Metadata of a conversation whose user named the agents to work together. */
export const NAMED_KEY = "opencode_fork.team"
/** Metadata of a member's Session. */
export const MEMBER_KEY = "opencode_fork.team_member"

// Metadata is inherited by children and forks, so each marker says which Session it is about.
export const Named = Schema.Struct({ sessionID: Session.ID, agents: Schema.Array(Schema.String) })
export const Marker = Schema.Struct({
  sessionID: Session.ID,
  root: Session.ID,
  id: Schema.String,
  lead: Schema.String,
  agents: Schema.Array(Schema.String),
})
export type Marker = typeof Marker.Type
const decodeNamed = Schema.decodeUnknownOption(Named)
const decodeMarker = Schema.decodeUnknownOption(Marker)

type Marked = Pick<Session.Info, "id" | "metadata">

/** The agents the user named in this conversation. */
export const named = (session: Marked) => {
  const found = Option.getOrUndefined(decodeNamed(session.metadata?.[NAMED_KEY]))
  return found?.sessionID === session.id ? found.agents : []
}

/** Set on a member's Session only. */
export const marker = (session: Marked) => {
  const found = Option.getOrUndefined(decodeMarker(session.metadata?.[MEMBER_KEY]))
  return found?.sessionID === session.id ? found : undefined
}

export interface Team {
  /** The lead's Session. */
  readonly root: Session.ID
  /** What teammates call this Session. */
  readonly self: string
  readonly lead: Agent.Info
  /** The agents the lead can hand work to. */
  readonly agents: ReadonlyArray<Agent.Info>
}

export interface Interface {
  /** The team a Session leads or works in. */
  readonly load: (session: Session.Info) => Effect.Effect<Team | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionTeam") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service

    const known = Effect.fnUntraced(function* (lead: string, ids: ReadonlyArray<string>) {
      const found = yield* Effect.forEach([...new Set(ids)], (id) => agents.get(Agent.ID.make(id)))
      return found.filter((agent) => agent !== undefined).filter((agent) => agent.id !== lead)
    })

    return Service.of({
      load: Effect.fn("SessionTeam.load")(function* (session) {
        const member = marker(session)
        if (member) {
          const lead = yield* agents.get(Agent.ID.make(member.lead))
          if (!lead) return undefined
          return { root: member.root, self: member.id, lead, agents: yield* known(member.lead, member.agents) }
        }
        // A subagent works alone.
        if (session.parentID !== undefined) return undefined
        const selected = yield* agents.select(session.agent)
        if (!selected.info) return undefined
        const list = yield* known(selected.id, [...(selected.info.team ?? []), ...named(session)])
        if (list.length === 0) return undefined
        return { root: session.id, self: selected.id, lead: selected.info, agents: list }
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Agent.node] })

const describe = (agent: Agent.Info) => [`${agent.id} (${agent.name})`, agent.description].filter(Boolean).join(": ")

/** The same text for the lead and every member. */
export const text = (team: Team) =>
  [
    "<team>",
    "You work in a team. Each member is an agent with a session of its own, in the same project folder and with the same project memory.",
    "",
    `Lead: ${team.lead.id} (${team.lead.name}), who talks with the user, splits the work, checks it and answers.`,
    "Members:",
    ...team.agents.map((agent) => `- ${describe(agent)}`),
    "",
    RULES.trim(),
    "</team>",
  ].join("\n")

export const instructions = (team: Team | undefined): Instructions.List =>
  Instructions.make({
    key: Instructions.Key.make("core/team"),
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.succeed(team ? text(team) : Instructions.removed),
    render: {
      initial: (value) => value,
      changed: (_previous, value) => `The team changed. This replaces what you were told about it:\n${value}`,
      removed: () => "You no longer work in a team.",
    },
  })
