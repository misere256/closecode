export * as ComputerHelper from "./helper.js"

import { execFile, spawn } from "child_process"
import { existsSync } from "fs"
import path from "path"
import { createInterface } from "readline"
import { Schema } from "effect"
import { ComputerApps } from "./apps.js"

// Fork (see FORK.md): drives closecode-computer.exe (packages/desktop/apps/computer), which takes the screenshots and
// sends the input. It enforces what the user approved; this side only carries requests.

const EXE = "closecode-computer.exe"
/** Longer than the longest action, a 30 second wait after the user's own use of the mouse. */
const TIMEOUT_MS = 90_000

/** The helper: `OPENCODE_COMPUTER_BIN`, else beside the server's executable, where the installer puts it. */
export function executable() {
  if (process.platform !== "win32") return undefined
  const configured = process.env.OPENCODE_COMPUTER_BIN
  if (configured) return existsSync(configured) ? configured : undefined
  const beside = path.join(path.dirname(process.execPath), EXE)
  return existsSync(beside) ? beside : undefined
}

const Message = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(Schema.Finite),
    ok: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    error: Schema.optionalKey(Schema.String),
    event: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
  }),
)
const decode = Schema.decodeUnknownOption(Message)

export type Grants = Readonly<Record<string, ComputerApps.Access>>
export type Answer = Readonly<Record<string, unknown>>
export type Request = { readonly op: string; readonly grants?: Grants } & Readonly<Record<string, unknown>>

export interface Helper {
  readonly call: (request: Request) => Promise<Answer>
  readonly close: () => void
}

const decodeApps = Schema.decodeUnknownPromise(
  Schema.Struct({
    open: Schema.Array(
      Schema.Struct({ id: Schema.String, name: Schema.String, program: Schema.String, elevated: Schema.Boolean }),
    ),
    installed: Schema.Array(
      Schema.Struct({ id: Schema.String, name: Schema.String, program: Schema.String, launch: Schema.String }),
    ),
  }),
)

/** The open and installed applications. Shows nothing and takes no lock: the user has not approved anything yet. */
export function apps(file: string) {
  const listed = Promise.withResolvers<unknown>()
  execFile(file, ["--apps"], { windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
    if (error) return listed.reject(error)
    listed.resolve(JSON.parse(stdout))
  })
  return listed.promise.then(decodeApps).then(ComputerApps.merge)
}

const decodeDisplays = Schema.decodeUnknownPromise(
  Schema.Array(
    Schema.Struct({ number: Schema.Int, primary: Schema.Boolean, width: Schema.Int, height: Schema.Int }),
  ),
)

/** The computer's screens, numbered as `experimental.computer_display` does. */
export function displays(file: string) {
  const listed = Promise.withResolvers<unknown>()
  execFile(file, ["--displays"], { windowsHide: true, timeout: 15_000 }, (error, stdout) => {
    if (error) return listed.reject(error)
    listed.resolve(JSON.parse(stdout))
  })
  return listed.promise.then(decodeDisplays)
}

/**
 * One helper per session, however many calls need it at once. Giving it back while it starts closes it as soon as it
 * has, and it does nothing more.
 */
export function pool(open: (session: string) => Promise<Helper>, idle: number) {
  const holders = new Map<string, { readonly helper: Promise<Helper>; calls: number; timer?: ReturnType<typeof setTimeout> }>()
  const release = (session: string) => {
    const holder = holders.get(session)
    if (!holder) return
    holders.delete(session)
    clearTimeout(holder.timer)
    holder.helper.then(
      (helper) => helper.close(),
      () => undefined,
    )
  }
  const call = async (session: string, request: Request) => {
    const holder = holders.get(session) ?? { helper: open(session), calls: 0 }
    holders.set(session, holder)
    clearTimeout(holder.timer)
    holder.calls++
    try {
      const helper = await holder.helper.catch((error) => {
        if (holders.get(session) === holder) release(session)
        throw error
      })
      if (holders.get(session) !== holder) throw new Error("Computer use ended.")
      return await helper.call(request)
    } finally {
      holder.calls--
      // Counted from the end of the last action: a long wait is not idleness.
      if (holder.calls === 0 && holders.get(session) === holder) {
        holder.timer = setTimeout(() => release(session), idle)
        holder.timer.unref()
      }
    }
  }
  /** Gives the computer back unless an action is running. */
  const rest = (session: string) => {
    if (holders.get(session)?.calls === 0) release(session)
  }
  return { call, release, rest, close: () => [...holders.keys()].forEach(release) }
}

/**
 * Starts the helper. `stopped` runs when the user presses Escape. Rejects when another agent has the computer: one
 * mouse serves one of them. With `background`, it works in windows without the mouse, and neither applies.
 */
export function start(file: string, stopped: () => void, background = false): Promise<Helper> {
  const child = spawn(file, background ? ["--background"] : [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
  const pending = new Map<number, { resolve: (value: Answer) => void; reject: (error: Error) => void }>()
  const counter = { id: 0 }
  const ready = Promise.withResolvers<void>()
  const fail = (error: Error) => {
    ready.reject(error)
    pending.forEach((request) => request.reject(error))
    pending.clear()
  }
  child.on("error", (error) => fail(new Error(`The computer use helper could not start: ${error.message}`)))
  child.on("exit", () => fail(new Error("Computer use ended.")))
  child.stdin.on("error", () => fail(new Error("Computer use ended.")))
  createInterface({ input: child.stdout }).on("line", (line) => {
    const decoded = decode(line)
    if (decoded._tag === "None") return
    const message = decoded.value
    if (message.event === "ready") return ready.resolve()
    if (message.event === "busy")
      return fail(new Error("Another session is using the computer. Wait for it to finish."))
    if (message.event === "stopped") return stopped()
    if (message.event !== undefined)
      return fail(new Error(`Computer use could not start: ${message.message ?? message.event}`))
    const request = pending.get(message.id ?? -1)
    if (!request) return
    pending.delete(message.id ?? -1)
    if (message.ok) return request.resolve(message.ok)
    request.reject(new Error(message.error ?? "The computer use helper gave no answer."))
  })
  // Closing its input lets it release the mouse button or keys it holds, or show again the window it hid. One that
  // hangs is ended, later than the 7 seconds an application may take to answer (background.rs).
  const close = () => {
    child.stdin.end()
    setTimeout(() => child.kill(), background ? 15_000 : 3_000).unref()
  }
  const call = (request: Request) => {
    const id = ++counter.id
    const answer = Promise.withResolvers<Answer>()
    const timer = setTimeout(() => {
      pending.delete(id)
      answer.reject(new Error(`${request.op} did not finish in ${TIMEOUT_MS / 1000} seconds.`))
    }, TIMEOUT_MS)
    pending.set(id, answer)
    child.stdin.write(`${JSON.stringify({ ...request, id })}\n`)
    return answer.promise.finally(() => clearTimeout(timer))
  }
  return ready.promise.then(
    () => ({ call, close }),
    (error) => {
      close()
      throw error
    },
  )
}
