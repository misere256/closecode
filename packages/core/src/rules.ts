export * as Rules from "./rules.js"

// CloseCode (see FORK.md): rules are short instruction files in a `rules` folder, as Claude Code has them. One whose
// front matter names `paths` only applies to the files those patterns match; without any it always applies.

import path from "node:path"
import { Glob } from "@opencode/util/glob"

/** The folders a project keeps rules in, the first winning over a file of the same name in the next. */
export const OWN = path.join(".opencode", "rules")
export const CLAUDE = path.join(".claude", "rules")

/** The patterns and the text they apply to. */
export function parse(content: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  const body = (match ? content.slice(match[0].length) : content).trim()
  const lines = match ? match[1]!.split(/\r?\n/) : []
  const start = lines.findIndex((line) => /^(?:paths|globs)\s*:/.test(line))
  if (start === -1) return { paths: [], body }
  const next = lines.findIndex((line, index) => index > start && /^[^\s\-\]#]/.test(line))
  const end = next === -1 ? lines.length : next
  return {
    paths: patterns([
      lines[start]!.slice(lines[start]!.indexOf(":") + 1),
      ...lines
        .slice(start + 1, end)
        .filter((line) => !/^\s*#/.test(line))
        .map((line) => line.replace(/^\s*-\s+/, "")),
    ]),
    body,
  }
}

/** Whether a file the rule's patterns name, given relative to the folder the rule belongs to. */
export function matches(paths: ReadonlyArray<string>, file: string) {
  const target = file.replaceAll("\\", "/")
  return paths.some((pattern) => Glob.match(pattern, target))
}

// Read without a YAML parser: people write `paths: **/*.ts`, which is not valid YAML, and Claude Code accepts it.
function patterns(lines: string[]) {
  const text = lines
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(",")
  const list = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text
  return split(list)
    .map((item) => /^(["'])(.*)\1$/.exec(item)?.[2] ?? item)
    .flatMap(split)
    .map((item) => item.replace(/^\.\//, "").replace(/\/$/, "/**"))
}

/** At the commas, but for those inside quotes or braces (`*.{ts,tsx}`). */
function split(text: string) {
  return (text.match(/(?:"[^"]*"|'[^']*'|\{[^}]*\}|[^,])+/g) ?? [])
    .map((item) => item.trim())
    .filter((item) => item !== "")
}
