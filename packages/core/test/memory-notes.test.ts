import { expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import { MemoryNotes } from "@opencode/core/memory-notes"

const data = path.join(os.tmpdir(), "closecode-data")
const home = os.homedir()
const folder = (canonical: string) => MemoryNotes.project({ data, home, canonical })

test("projects with the same folder name have their own memory", () => {
  const first = folder(path.join(home, "a", "My Shop"))!
  const second = folder(path.join(home, "b", "My Shop"))!
  expect(path.basename(first)).toStartWith("my-shop-")
  expect(first).not.toBe(second)
  expect(path.dirname(first)).toBe(path.join(MemoryNotes.general(data), "projects"))
})

test("sessions without a project have no project memory", () => {
  expect(folder(home)).toBeUndefined()
  expect(folder(path.join(data, "scratch", "5b0c"))).toBeUndefined()
})
