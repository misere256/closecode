export * as ServerDevices from "./devices"

// Fork (see FORK.md): the devices paired with this server. Each pairing code redeemed registers one, and its token
// names it, so a device can be listed with when it was last seen and revoked alone. Rotating the server password
// still revokes them all.

import { PairedDevice } from "@opencode/protocol/groups/devices"
import { Global } from "@opencode/util/global"
import { Option, Schema } from "effect"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

// lastSeen moves on every request; the file follows at most this often.
const SAVE_SEEN_MS = 60_000

export type Registry = ReturnType<typeof memory>

export function memory(initial: ReadonlyArray<PairedDevice> = [], save: (devices: PairedDevice[]) => void = () => {}) {
  const devices = new Map(initial.map((device) => [device.id, device]))
  let savedAt = 0
  const persist = () => {
    savedAt = Date.now()
    save([...devices.values()])
  }
  return {
    register(input: { readonly userAgent?: string; readonly address?: string }, now = Date.now()) {
      const id = randomBytes(16).toString("base64url")
      devices.set(id, { id, userAgent: input.userAgent, address: input.address, created: now, lastSeen: now })
      persist()
      return id
    },
    active(id: string) {
      return devices.has(id)
    },
    touch(id: string, now = Date.now()) {
      const device = devices.get(id)
      if (device === undefined) return
      devices.set(id, { ...device, lastSeen: now })
      if (now - savedAt >= SAVE_SEEN_MS) persist()
    },
    list() {
      return [...devices.values()].toSorted((a, b) => b.lastSeen - a.lastSeen)
    },
    revoke(id: string) {
      if (devices.delete(id)) persist()
    },
  }
}

const shared = new Map<string, Registry>()

// One file per server password: servers sharing a state directory keep their own devices, and a rotated password,
// which already invalidates every token, starts an empty list. The file is in the server's state directory, never
// in the user's documents.
export function forPassword(password: string) {
  const file = path.join(
    Global.Path.state,
    `paired-devices-${createHash("sha256").update(password).digest("hex").slice(0, 16)}.json`,
  )
  const existing = shared.get(file)
  if (existing) return existing
  const registry = memory(load(file), (devices) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(devices, null, 2) + "\n", { mode: 0o600 })
  })
  shared.set(file, registry)
  return registry
}

const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(PairedDevice)))

function load(file: string) {
  if (!existsSync(file)) return []
  return Option.getOrElse(decodeFile(readFileSync(file, "utf8")), () => [])
}
