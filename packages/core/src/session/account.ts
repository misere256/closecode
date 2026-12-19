export * as SessionAccount from "./account.js"

import { Credential } from "@opencode/schema/credential"
import type { Session } from "@opencode/schema/session"
import { isRecord } from "@opencode/util/record"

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
      typeof credentialID === "string" && credentialID !== "" ? [[integrationID, Credential.ID.make(credentialID)]] : [],
    ),
  )
}
