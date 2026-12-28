export * as SessionAccount from "./account.js"

import { Credential } from "@opencode/schema/credential"
import { Ref } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import { isRecord } from "@opencode/util/record"
import { Option, Schema } from "effect"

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
 * Fork: what the user answered once every account the Session may use had reached its limit. Another account with its
 * model, which serves it until `until`, when one of its own is back; or none, and the Session waits until then.
 */
export const RELIEF_KEY = "opencode_fork.relief"

export const Relief = Schema.Struct({
  /** Metadata is inherited, and an answer given for a Session is not one for those it starts. */
  sessionID: Session.ID,
  until: Schema.Finite,
  credentialID: Schema.optionalKey(Credential.ID),
  model: Schema.optionalKey(Ref),
})
export type Relief = typeof Relief.Type
const decodeRelief = Schema.decodeUnknownOption(Relief)

export const relief = (session: Pick<Session.Info, "id" | "metadata">, now: number): Relief | undefined => {
  const found = Option.getOrUndefined(decodeRelief(session.metadata?.[RELIEF_KEY]))
  return found?.sessionID === session.id && found.until > now ? found : undefined
}
