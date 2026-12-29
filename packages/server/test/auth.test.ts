import { expect, test } from "bun:test"
import { ServerAuth } from "@opencode/server/auth"
import { Option, Redacted } from "effect"
import { ServerDevices } from "@opencode/server/devices"

const pairing = () => ({ username: "opencode", devices: ServerDevices.memory() })

test("accepts only the fixed opencode username", () => {
  const config = { password: Option.some("secret"), username: "opencode" }
  expect(ServerAuth.authorized({ username: "opencode", password: Redacted.make("secret") }, config)).toBe(true)
  expect(ServerAuth.authorized({ username: "custom", password: Redacted.make("secret") }, config)).toBe(false)
})

test("pairing tokens name a registered device, resist tampering, and stop with the device or the password", () => {
  const config = { ...pairing(), password: Option.some("secret") }
  const token = ServerAuth.issueSession(config, { userAgent: "iPhone" })
  if (!token) throw new Error("Expected a session token")
  const id = token.split(".")[0]
  expect(ServerAuth.verifySession(token, config)).toBe(true)
  expect(ServerAuth.sessionDevice(token, config)).toBe(id)
  expect(ServerAuth.authorized({ username: "opencode", password: Redacted.make(token) }, config)).toBe(true)
  expect(config.devices.list()).toMatchObject([{ id, userAgent: "iPhone" }])
  expect(ServerAuth.verifySession(`${token}x`, config)).toBe(false)
  expect(ServerAuth.verifySession(`x${token}`, config)).toBe(false)
  expect(ServerAuth.verifySession(token, { ...config, password: Option.some("rotated") })).toBe(false)
  expect(ServerAuth.verifySession(token, { password: config.password, username: "opencode" })).toBe(false)
  const other = ServerAuth.issueSession(config, {})
  if (!other) throw new Error("Expected a second session token")
  config.devices.revoke(id)
  expect(ServerAuth.verifySession(token, config)).toBe(false)
  expect(ServerAuth.authorized({ username: "opencode", password: Redacted.make(token) }, config)).toBe(false)
  expect(ServerAuth.verifySession(other, config)).toBe(true)
  expect(ServerAuth.issueSession({ ...config, password: Option.none() }, {})).toBeUndefined()
})

test("a browser's access ends with its device, or with the password it was given", () => {
  const config = { ...pairing(), password: Option.some("secret") }
  const token = ServerAuth.issueSession(config, {})
  const device = token?.split(".")[0]
  const rotated = { ...pairing(), password: Option.some("rotated") }
  expect(ServerAuth.accesses(config)).toContain(ServerAuth.access(config, device))
  expect(ServerAuth.accesses(config)).toContain(ServerAuth.access(config, undefined))
  expect(ServerAuth.accesses(rotated)).not.toContain(ServerAuth.access(config, undefined))
  config.devices.revoke(device ?? "")
  expect(ServerAuth.accesses(config)).not.toContain(ServerAuth.access(config, device))
})

test("a device's last use moves with each verified request", () => {
  const config = { ...pairing(), password: Option.some("secret") }
  const token = ServerAuth.issueSession(config, {})
  if (!token) throw new Error("Expected a session token")
  const created = config.devices.list()[0].lastSeen
  config.devices.touch(token.split(".")[0], created + 5_000)
  expect(config.devices.list()[0]).toMatchObject({ created, lastSeen: created + 5_000 })
})

test("file tickets are scoped to one path, expire, resist tampering, and never pass as sessions", () => {
  const config = { ...pairing(), password: Option.some("secret") }
  const now = Date.now()
  const path = "gpu:~/clip.mp4"
  const issued = ServerAuth.issueFileTicket(config, path, now)
  if (!issued) throw new Error("Expected a file ticket")
  const { ticket } = issued
  expect(issued.expires).toBe((Math.floor(now / 1000) + ServerAuth.FILE_TICKET_TTL_SECONDS) * 1000)
  expect(ServerAuth.verifyFileTicket(ticket, path, config, now)).toBe(true)
  expect(ServerAuth.verifyFileTicket(ticket, "gpu:~/other.mp4", config, now)).toBe(false)
  expect(ServerAuth.verifyFileTicket(ticket, path, config, issued.expires)).toBe(false)
  expect(ServerAuth.verifyFileTicket(`${ticket}x`, path, config, now)).toBe(false)
  const parts = ticket.split(".")
  expect(ServerAuth.verifyFileTicket(`${Number(parts[0]) + 1}.${parts[1]}`, path, config, now)).toBe(false)
  expect(ServerAuth.verifyFileTicket(ticket, path, { ...config, password: Option.some("rotated") }, now)).toBe(false)
  expect(ServerAuth.verifySession(ticket, config)).toBe(false)
  expect(ServerAuth.authorized({ username: "opencode", password: Redacted.make(ticket) }, config)).toBe(false)
  const session = ServerAuth.issueSession(config, {})
  if (!session) throw new Error("Expected a session token")
  expect(ServerAuth.verifyFileTicket(session, path, config, now)).toBe(false)
  expect(ServerAuth.issueFileTicket({ ...config, password: Option.none() }, path)).toBeUndefined()
})

test("empty passwords disable auth consistently and non-canonical expiry strings are rejected", () => {
  const empty = { ...pairing(), password: Option.some("") }
  expect(ServerAuth.required(empty)).toBe(false)
  expect(ServerAuth.authorized({ username: "opencode", password: Redacted.make("") }, empty)).toBe(false)
  expect(ServerAuth.issueSession(empty, {})).toBeUndefined()
  expect(ServerAuth.verifySession("1.abc", empty)).toBe(false)
  expect(ServerAuth.issueFileTicket(empty, "gpu:~/a.png")).toBeUndefined()
  expect(ServerAuth.verifyFileTicket("1.abc", "gpu:~/a.png", empty)).toBe(false)

  const config = { password: Option.some("secret"), username: "opencode" }
  const now = Date.now()
  const file = ServerAuth.issueFileTicket(config, "gpu:~/a.png", now)
  if (!file) throw new Error("Expected a file ticket")
  const [fileExp, fileMac] = file.ticket.split(".")
  expect(ServerAuth.verifyFileTicket(` ${fileExp}.${fileMac}`, "gpu:~/a.png", config, now)).toBe(false)
  expect(ServerAuth.verifyFileTicket(`+${fileExp}.${fileMac}`, "gpu:~/a.png", config, now)).toBe(false)
})
