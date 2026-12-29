export * as ServerAuth from "./auth"

import { Context, Layer, Option, Redacted } from "effect"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { ServerDevices } from "./devices"

export type DecodedCredentials = {
  readonly username: string
  readonly password: Redacted.Redacted
}

export type Info = {
  readonly password: Option.Option<string>
  readonly username: string
  // Fork (see FORK.md): the paired devices whose tokens are accepted. Without it no pairing token is.
  readonly devices?: ServerDevices.Registry
}

export const FILE_TICKET_TTL_SECONDS = 60 * 60

export class Config extends Context.Service<Config, Info>()("@opencode/ServerAuthConfig") {
  static configLayer(input: Pick<Info, "password">) {
    return Layer.succeed(this, this.of(make(input.password)))
  }

  static get layer() {
    return this.configLayer({ password: Option.none() })
  }
}

function passwordOf(config: Info) {
  if (Option.isNone(config.password) || config.password.value === "") return undefined
  return config.password.value
}

function equalSecret(actual: string, expected: string) {
  return timingSafeEqual(createHash("sha256").update(actual).digest(), createHash("sha256").update(expected).digest())
}

export function required(config: Info) {
  return passwordOf(config) !== undefined
}

// Session tokens issued by pairing links are accepted anywhere the password is.
export function authorized(credentials: DecodedCredentials, config: Info) {
  const expected = passwordOf(config)
  if (expected === undefined || credentials.username !== config.username) return false
  const password = Redacted.value(credentials.password)
  return equalSecret(password, expected) || verifySession(password, config)
}

// Fork (see FORK.md): a pairing token is `<device>.<mac>`, signed with a key derived from the server password, and
// works while its device is registered. Revoking the device cuts that token alone; rotating the password cuts them all.
export function issueSession(config: Info, device: { readonly userAgent?: string; readonly address?: string }) {
  const password = passwordOf(config)
  if (password === undefined || config.devices === undefined) return
  const id = config.devices.register(device)
  return `${id}.${sign(password, id, DEVICE_KEY)}`
}

export function verifySession(token: string, config: Info) {
  const id = sessionDevice(token, config)
  if (id === undefined) return false
  config.devices?.touch(id)
  return true
}

/** The registered device a pairing token names, when the token is valid. */
export function sessionDevice(token: string, config: Info) {
  const password = passwordOf(config)
  if (password === undefined || config.devices === undefined) return
  const parts = token.split(".")
  if (parts.length !== 2 || parts[0] === "") return
  const expected = Buffer.from(sign(password, parts[0], DEVICE_KEY))
  const actual = Buffer.from(parts[1])
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return
  if (!config.devices.active(parts[0])) return
  return parts[0]
}

/** Names what a browser signed in with: its device, or the password itself, without giving the password away. */
export function access(config: Info, device: string | undefined) {
  return device ?? `password:${sign(passwordOf(config) ?? "", "", ACCESS_KEY)}`
}

/** Every access that still works. */
export function accesses(config: Info) {
  return [access(config, undefined), ...(config.devices?.list() ?? []).map((device) => device.id)]
}

/** The auth a server with this password runs with, sharing one device list per password across the process. */
export function make(password: Option.Option<string>): Info {
  const value = Option.getOrUndefined(password)
  return { password, username: "opencode", devices: value ? ServerDevices.forPassword(value) : undefined }
}

// File tickets stand in for credentials on media URLs, which cannot carry a header. Each is signed with its own key
// over its expiry and the exact machine path, so it reads that one file, can't pass as a session or the reverse, and
// is revoked with the password like a session. `expires` is in milliseconds, as the API reports times.
export function issueFileTicket(config: Info, path: string, now = Date.now()) {
  const password = passwordOf(config)
  if (password === undefined) return
  const expires = String(Math.floor(now / 1000) + FILE_TICKET_TTL_SECONDS)
  return {
    ticket: `${expires}.${sign(password, `${expires}\n${path}`, FILE_TICKET_KEY)}`,
    expires: Number(expires) * 1000,
  }
}

export function verifyFileTicket(ticket: string, path: string, config: Info, now = Date.now()) {
  const password = passwordOf(config)
  if (password === undefined) return false
  const expires = verifySignature(ticket, (timestamp) => sign(password, `${timestamp}\n${path}`, FILE_TICKET_KEY))
  return expires !== undefined && expires * 1000 > now
}

function verifySignature(token: string, mac: (timestamp: string) => string) {
  const parts = token.split(".")
  if (parts.length !== 2 || !/^\d+$/.test(parts[0])) return undefined
  const timestamp = Number(parts[0])
  if (!Number.isSafeInteger(timestamp)) return undefined
  const expected = Buffer.from(mac(parts[0]))
  const actual = Buffer.from(parts[1])
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined
  return timestamp
}

const DEVICE_KEY = "closecode-device-v1"
const ACCESS_KEY = "closecode-access-v1"
const FILE_TICKET_KEY = "opencode-machine-file-v1"

function sign(password: string, payload: string, label: string) {
  const key = createHmac("sha256", password).update(label).digest()
  return createHmac("sha256", key).update(payload).digest("base64url")
}
