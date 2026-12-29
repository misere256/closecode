export * as SessionAccount from "./account.js"

import { Credential } from "@opencode/schema/credential"
import { Ref } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import { isRecord } from "@opencode/util/record"
import { DateTime, Option, Schema } from "effect"

/**
 * Fork (see FORK.md): the session metadata key holding the account a Session pins for each integration, as
 * `{ [integrationID]: credentialID }`. Metadata is inherited by child sessions and forks, so subagents run on the
 * account of the Session that started them. An integration missing from the map uses its active credential.
 */
export const METADATA_KEY = "opencode_fork.accounts"

/** The pinned credential per integration, keeping only well-formed entries. */
export const pinned = (metadata: Session.Metadata | undefined): Readonly<Record<string, Credential.ID>> => {
  const accounts = metadata?.[METADATA_KEY]
  if (!isRecord(accounts)) return {}
  return Object.fromEntries(
    Object.entries(accounts).flatMap(([integrationID, credentialID]) =>
      typeof credentialID === "string" && credentialID !== ""
        ? [[integrationID, Credential.ID.make(credentialID)]]
        : [],
    ),
  )
}

/**
 * Fork: the account the user lent the Session once every account it may use had reached its limit, with its model. It
 * serves the Session until `until`, when one of its own is back.
 */
export const RELIEF_KEY = "opencode_fork.relief"

export const Relief = Schema.Struct({
  /** Metadata is inherited, and an answer given for a Session is not one for those it starts. */
  sessionID: Session.ID,
  until: Schema.Finite,
  credentialID: Credential.ID,
  model: Ref,
})
export type Relief = typeof Relief.Type
const decodeRelief = Schema.decodeUnknownOption(Relief)

export const relief = (session: Pick<Session.Info, "id" | "metadata">, now: number): Relief | undefined => {
  const found = Option.getOrUndefined(decodeRelief(session.metadata?.[RELIEF_KEY]))
  return found?.sessionID === session.id && found.until > now ? found : undefined
}

/** Fork: the limited account the user chose to wait for, so that a restart meanwhile doesn't lose the choice. */
export const RESUME_KEY = "opencode_fork.resume"

export const Resume = Schema.Struct({
  sessionID: Session.ID,
  credentialID: Credential.ID,
  /** When the user chose it. */
  asked: Schema.Finite,
})
export type Resume = typeof Resume.Type
const decodeResume = Schema.decodeUnknownOption(Resume)

/** The wait a restart cut short. One the user stopped, or that went on since, is over: its turn has ended. */
export const resume = (session: Pick<Session.Info, "id" | "metadata" | "time">): Resume | undefined => {
  const found = Option.getOrUndefined(decodeResume(session.metadata?.[RESUME_KEY]))
  if (found?.sessionID !== session.id) return undefined
  return session.time.idle && DateTime.toEpochMillis(session.time.idle) > found.asked ? undefined : found
}
