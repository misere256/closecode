import { describe, expect, test } from "bun:test"
import { Permission } from "@opencode/core/permission"
import { PermissionReview } from "@opencode/core/permission/review"
import { Agent } from "@opencode/schema/agent"
import { Document, Info } from "@opencode/schema/config"
import { Schema } from "effect"

const document = (approvals?: string) =>
  new Document({ type: "document", info: Schema.decodeUnknownSync(Info)({ experimental: approvals === undefined ? {} : { approvals } }) })

describe("PermissionReview", () => {
  test.each([
    "git status",
    "git log --oneline -5 2>/dev/null",
    "ls -la src",
    "cat package.json",
    "Get-ChildItem C:\\work",
    "grep -rn 'a b' src",
  ])("reads without a check: %s", (command) => expect(PermissionReview.readOnly(command)).toBe(true))

  test.each([
    "rm -rf build",
    "echo hi > notes.txt",
    "cat a.txt 2> b.txt",
    "ls $(rm x)",
    "echo $SECRET",
    "git push",
    "git diff --output=/tmp/x",
    "git -c core.pager=evil log",
    "FOO=1 git log",
    "cat \\\\evil\\share\\x",
    "find . -delete",
    "curl https://example.com",
    "",
  ])("checks: %s", (command) => expect(PermissionReview.readOnly(command)).toBe(false))

  test.each<[string, string[], boolean]>([
    ["read", ["/etc/hosts"], false],
    ["edit", ["src/a.ts", "docs/b.md"], false],
    ["edit", ["src/a.ts", ".git/hooks/pre-commit"], true],
    ["edit", ["packages\\x\\.opencode\\plugin.ts"], true],
    ["edit", ["opencode.json"], true],
    ["edit", ["C:\\Users\\me\\.bashrc"], true],
    ["edit", ["/home/me/.bashrc"], true],
    ["edit", ["../other/a.ts"], true],
    ["edit", ["box:/work/a.ts"], true],
    ["shell", ["git status", "ls"], false],
    ["shell", ["git status", "rm x"], true],
    ["shell", [], true],
    ["webfetch", ["https://example.com"], true],
    ["mail_send", ["*"], true],
  ])("%s %j checked: %p", (action, resources, checked) =>
    expect(PermissionReview.checks({ action, resources })).toBe(checked),
  )

  test("a blanket rule never settles an action, a rule naming it does", () => {
    const rule = (action: string, resource: string) => ({ action, resource, effect: "allow" as const })
    expect(PermissionReview.names(rule("*", "*"), "shell")).toBe(false)
    expect(PermissionReview.names(rule("shell", "*"), "shell")).toBe(false)
    expect(PermissionReview.names(rule("edit", "*"), "edit")).toBe(false)
    expect(PermissionReview.names(rule("shell", "npm run *"), "shell")).toBe(true)
    expect(PermissionReview.names(rule("mail_send", "*"), "mail_send")).toBe(true)
    expect(PermissionReview.names({ ...rule("shell", "npm run *"), effect: "ask" }, "shell")).toBe(false)
  })

  test("a project can turn the check on, never off", () => {
    expect(PermissionReview.enabled([])).toBe(false)
    expect(PermissionReview.enabled([document("rules")])).toBe(false)
    expect(PermissionReview.enabled([document("auto"), document("rules")])).toBe(true)
    expect(PermissionReview.enabled([document(), document("auto")])).toBe(true)
  })

  test("leaving the sandbox asks unless a rule names it", () => {
    const rules = Agent.Info.default(Agent.ID.make("build")).permissions
    expect(Permission.evaluate("shell", "rm x", rules).effect).toBe("allow")
    expect(Permission.evaluate("unsandboxed", "rm x", rules).effect).toBe("ask")
    const named = [...rules, { action: "unsandboxed", resource: "npm *", effect: "allow" as const }]
    expect(Permission.evaluate("unsandboxed", "npm ci", named).effect).toBe("allow")
  })
})
