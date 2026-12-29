export * as PushWeb from "./web.js"

import { createECDH, createCipheriv, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from "crypto"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { KV } from "../kv.js"

// Fork (see FORK.md): notifications for the web app installed on a phone's home screen (iOS 16.4 and later, Android),
// sent through the browser's own push service with the standard Web Push protocol (RFC 8030, 8291 and 8292). OpenCode's
// own push goes through its relay to its native phone app instead.

export const Subscription = Schema.Struct({
  endpoint: Schema.String,
  keys: Schema.Struct({ p256dh: Schema.String, auth: Schema.String }),
  name: Schema.optional(Schema.String),
})
export type Subscription = typeof Subscription.Type

/** `access`: what the browser signed in with, so that it stops with it. See `keep`. */
const Stored = Schema.Struct({ ...Subscription.fields, access: Schema.optional(Schema.String) })

/** What the service worker shows. `session` opens that session when the notification is tapped. */
export interface Message {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly session: string
}

export class InvalidError extends Schema.TaggedError<InvalidError>()("PushWeb.InvalidError", {
  reason: Schema.String,
}) {}

export interface Interface {
  /** The server's VAPID public key, base64url, for `pushManager.subscribe`. */
  readonly publicKey: () => Effect.Effect<string>
  readonly subscribe: (subscription: Subscription, access: string) => Effect.Effect<void, InvalidError>
  readonly unsubscribe: (endpoint: string) => Effect.Effect<void>
  /** Forgets the browsers whose access is none of these: a revoked device, or a password changed since. */
  readonly keep: (accesses: ReadonlyArray<string>) => Effect.Effect<void>
  /** Sends to every subscribed browser, dropping the ones their push service says are gone. */
  readonly send: (message: Message) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PushWeb") {}

const KEYS = "push:web:vapid"
const SUBSCRIPTIONS = "push:web:subscriptions"
// The push services require a contact; this one names no one.
const SUBJECT = "mailto:noreply@example.com"
const RECORD_SIZE = 4096

const Keys = Schema.Struct({ d: Schema.String, x: Schema.String, y: Schema.String })
const decodeKeys = Schema.decodeUnknownOption(Keys)
const decodeSubscriptions = Schema.decodeUnknownOption(Schema.Array(Stored))

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const http = yield* HttpClient.HttpClient

    const keys = Effect.fn("PushWeb.keys")(function* () {
      const stored = decodeKeys(yield* kv.get(KEYS))
      if (Option.isSome(stored)) return stored.value
      const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" })
      const created = { d: jwk.d ?? "", x: jwk.x ?? "", y: jwk.y ?? "" }
      yield* kv.set(KEYS, created)
      return created
    })

    const subscriptions = Effect.fn("PushWeb.subscriptions")(function* () {
      return Option.getOrElse(decodeSubscriptions(yield* kv.get(SUBSCRIPTIONS)), () => [])
    })

    const unsubscribe = Effect.fn("PushWeb.unsubscribe")(function* (endpoint: string) {
      const current = yield* subscriptions()
      if (!current.some((item) => item.endpoint === endpoint)) return
      yield* kv.set(
        SUBSCRIPTIONS,
        current.filter((item) => item.endpoint !== endpoint),
      )
    })

    const deliver = Effect.fn("PushWeb.deliver")(function* (subscription: Subscription, payload: string) {
      const vapid = yield* keys()
      const now = yield* Clock.currentTimeMillis
      const request = HttpClientRequest.post(subscription.endpoint).pipe(
        HttpClientRequest.setHeaders({
          TTL: "86400",
          Urgency: "high",
          "Content-Encoding": "aes128gcm",
          Authorization: `vapid t=${token(vapid, new URL(subscription.endpoint).origin, now)}, k=${publicKey(vapid)}`,
        }),
        HttpClientRequest.bodyUint8Array(encrypt(subscription, payload), "application/octet-stream"),
      )
      const status = yield* http.execute(request).pipe(
        Effect.flatMap((response) => response.text.pipe(Effect.ignore, Effect.as(response.status))),
        Effect.timeout("10 seconds"),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.orElseSucceed(() => undefined),
      )
      if (status === 404 || status === 410) return yield* unsubscribe(subscription.endpoint)
      if (status === undefined || status >= 300)
        yield* Effect.logWarning("push service rejected a web notification", { status })
    })

    return Service.of({
      publicKey: () => keys().pipe(Effect.map(publicKey)),
      subscribe: Effect.fn("PushWeb.subscribe")(function* (subscription: Subscription, access: string) {
        if (!subscription.endpoint.startsWith("https://"))
          return yield* new InvalidError({ reason: "A push endpoint is an https URL" })
        if (decode(subscription.keys.p256dh).length !== 65 || decode(subscription.keys.auth).length !== 16)
          return yield* new InvalidError({ reason: "Invalid push subscription keys" })
        const current = yield* subscriptions()
        yield* kv.set(SUBSCRIPTIONS, [
          ...current.filter((item) => item.endpoint !== subscription.endpoint),
          { ...subscription, access },
        ])
      }),
      unsubscribe,
      keep: Effect.fn("PushWeb.keep")(function* (accesses: ReadonlyArray<string>) {
        const current = yield* subscriptions()
        const kept = current.filter((item) => item.access !== undefined && accesses.includes(item.access))
        if (kept.length < current.length) yield* kv.set(SUBSCRIPTIONS, kept)
      }),
      send: Effect.fn("PushWeb.send")(function* (message: Message) {
        const payload = JSON.stringify(message)
        yield* Effect.forEach(yield* subscriptions(), (item) => deliver(item, payload), {
          concurrency: "unbounded",
          discard: true,
        })
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [KV.node, httpClient] })

const decode = (value: string) => Buffer.from(value, "base64url")

const publicKey = (keys: typeof Keys.Type) =>
  Buffer.concat([Buffer.from([4]), decode(keys.x), decode(keys.y)]).toString("base64url")

/** The VAPID JWT (RFC 8292), signed with the server's key for the push service's origin. */
function token(keys: typeof Keys.Type, audience: string, now: number) {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: audience,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: SUBJECT,
  })}`
  const key = createPrivateKey({ key: { kty: "EC", crv: "P-256", ...keys }, format: "jwk" })
  const signature = sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" })
  return `${unsigned}.${signature.toString("base64url")}`
}

/**
 * One aes128gcm record (RFC 8188) encrypted for the browser's keys as RFC 8291 describes, with a new key pair and salt
 * unless given (RFC 8291's example gives both).
 */
export function encrypt(subscription: Subscription, payload: string, salt = randomBytes(16), privateKey?: Buffer) {
  const browserKey = decode(subscription.keys.p256dh)
  const ecdh = createECDH("prime256v1")
  if (privateKey) ecdh.setPrivateKey(privateKey)
  const serverKey = privateKey ? ecdh.getPublicKey() : ecdh.generateKeys()
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), browserKey, serverKey])
  const ikm = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(browserKey), decode(subscription.keys.auth), info, 32))
  const derive = (label: string, length: number) =>
    Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(`Content-Encoding: ${label}\0`), length))
  const cipher = createCipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12))
  // 2 marks the last (and only) record.
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final()])
  const header = Buffer.alloc(21)
  salt.copy(header, 0)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header.writeUInt8(serverKey.length, 20)
  return new Uint8Array(Buffer.concat([header, serverKey, body, cipher.getAuthTag()]))
}
