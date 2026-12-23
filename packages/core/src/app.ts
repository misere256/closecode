export * as App from "./app.js"

import { Context, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

export interface Info {
  readonly name: string
  readonly version: string
  readonly channel: string
}

export class Service extends Context.Service<Service, Info>()("@opencode/App") {}

export function make(input: Partial<Info> = {}): Info {
  return {
    name: input.name ?? "opencode",
    version: input.version ?? "unknown",
    channel: input.channel ?? "unknown",
  }
}

// Fork (see FORK.md): the OpenCode release this source comes from, as packages/core/package.json names it. The app's
// own version and channel exist in no OpenCode release, so sending them would single the fork out. Remote services
// see this release instead; `Info` keeps the real ones for the app itself. `app.test.ts` fails when a merge moves it.
export const UPSTREAM_VERSION = "2.6.4"

export function useragent(app: Pick<Info, "name">) {
  return `opencode/latest/${UPSTREAM_VERSION}/${app.name}`
}

export const layer = (input?: Partial<Info>) => Layer.succeed(Service, make(input))

export const configured = (input?: Partial<Info>) =>
  makeGlobalNode({ service: Service, layer: layer(input), deps: [] })

export const node = configured()
