import { describe, expect, test } from "bun:test"
import { Rules } from "../src/rules"

const paths = (front: string) => Rules.parse(`---\n${front}\n---\n\nText\n`).paths

describe("Rules", () => {
  test("a rule without front matter or patterns always applies", () => {
    expect(Rules.parse("# Style\n\nText\n")).toEqual({ paths: [], body: "# Style\n\nText" })
    expect(Rules.parse("---\ndescription: x\npaths:\n---\nText")).toEqual({
      paths: [],
      body: "Text",
    })
  })

  test("reads patterns however they are written", () => {
    const expected = ["src/**/*.{ts,tsx}", "**/*.md"]
    expect(paths('paths:\n  - "src/**/*.{ts,tsx}"\n  - **/*.md')).toEqual(expected)
    expect(paths("paths: src/**/*.{ts,tsx}, **/*.md")).toEqual(expected)
    expect(paths('paths: "src/**/*.{ts,tsx}, **/*.md"')).toEqual(expected)
    expect(paths("paths: ['src/**/*.{ts,tsx}', '**/*.md']\ndescription: x")).toEqual(expected)
    expect(paths("globs: ./src/")).toEqual(["src/**"])
    expect(paths("paths:\n  - app/[id]/**")).toEqual(["app/[id]/**"])
  })

  test("matches files relative to the rule's folder, whatever the separator", () => {
    expect(Rules.matches(["src/**/*.ts"], "src\\api\\users.ts")).toBe(true)
    expect(Rules.matches(["src/**/*.ts"], "test/users.ts")).toBe(false)
    expect(Rules.matches(["*.md"], "docs/a.md")).toBe(false)
  })
})
