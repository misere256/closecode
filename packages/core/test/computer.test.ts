import { describe, expect, test } from "bun:test"
import { ComputerApps } from "@opencode/core/computer/apps"
import { Permission } from "@opencode/core/permission"
import { ComputerPlugin } from "@opencode/core/plugin/computer"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/schema/agent"
import { Document, Info } from "@opencode/schema/config"
import { Schema } from "effect"
import path from "path"

const app = (id: string, name = "App", launch?: string): ComputerApps.App => ({
  id: id.toLowerCase(),
  name,
  program: id.includes("\\") ? id.toLowerCase().split("\\").at(-1)! : "",
  launch,
})

describe("ComputerApps.access", () => {
  test.each<[string, ComputerApps.Access | undefined]>([
    ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "view"],
    ["Mozilla.Firefox_n80bbvh6b1yt2", "view"],
    ["Microsoft.MicrosoftEdge.Stable_8wekyb3d8bbwe", "view"],
    ["C:\\MT5\\terminal64.exe", "view"],
    ["Microsoft.WindowsTerminal_8wekyb3d8bbwe", "click"],
    ["C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe", "click"],
    ["C:\\JetBrains\\bin\\idea64.exe", "click"],
    ["Microsoft.WindowsCalculator_8wekyb3d8bbwe", "full"],
    ["C:\\Windows\\explorer.exe", "full"],
    ["C:\\Program Files\\LM Studio\\LM Studio.exe", "full"],
    ["C:\\Users\\me\\AppData\\Local\\Programs\\CloseCode\\opencode-desktop.exe", undefined],
    ["Claude_pzs8sxrjxfjjc", undefined],
    ["C:\\Program Files\\1Password\\app\\8\\1Password.exe", undefined],
    ["C:\\Windows\\System32\\consent.exe", undefined],
  ])("%s: %p", (id, access) => expect(ComputerApps.access(app(id))).toBe(access))
})

describe("ComputerApps.find", () => {
  const apps = [
    app("Microsoft.WindowsCalculator_8wekyb3d8bbwe", "Calculatrice"),
    app("C:\\Program Files\\Paint.NET\\paintdotnet.exe", "Paint.NET"),
    app("Microsoft.Paint_8wekyb3d8bbwe", "Paint"),
    app("C:\\Tools\\Réglages.exe", "Réglages réseau"),
    app("C:\\A\\note.exe", "Note A"),
    app("C:\\B\\note.exe", "Note B"),
  ]
  test.each<[string, string[]]>([
    ["calculatrice", ["Calculatrice"]],
    ["Calculator", ["Calculatrice"]],
    ["paint", ["Paint"]],
    ["reglages reseau", ["Réglages réseau"]],
    ["note", ["Note A", "Note B"]],
    ["Note B — c:\\b\\note.exe", ["Note B"]],
    ["Word", []],
    ["", []],
  ])("%p finds %j", (wanted, names) => expect(ComputerApps.find(apps, wanted).map((item) => item.name)).toEqual(names))
})

test("open applications take the Start menu's name and way to start", () => {
  const id = "Microsoft.WindowsCalculator_8wekyb3d8bbwe"
  const merged = ComputerApps.merge({
    open: [{ ...app(id, "Calculator"), program: "calculatorapp.exe", elevated: false }],
    installed: [app(id, "Calculatrice", "Calculator!App")],
  })
  expect(merged).toEqual([
    {
      id: id.toLowerCase(),
      name: "Calculatrice",
      program: "calculatorapp.exe",
      launch: "Calculator!App",
      elevated: false,
    },
  ])
})

describe("ComputerPlugin", () => {
  const home = AbsolutePath.make(path.resolve("/home/config"))
  const document = (directory: string, computer?: boolean) =>
    new Document({
      type: "document",
      path: AbsolutePath.make(path.join(directory, "opencode.json")),
      info: Schema.decodeUnknownSync(Info)({ experimental: computer === undefined ? {} : { computer } }),
    })

  test("only the user's own config turns it on", () => {
    expect(ComputerPlugin.enabled([], home)).toBe(false)
    expect(ComputerPlugin.enabled([document(home, true)], home)).toBe(true)
    expect(ComputerPlugin.enabled([document(home, true), document(home, false)], home)).toBe(false)
    expect(ComputerPlugin.enabled([document(home, true), document(path.resolve("/project"))], home)).toBe(true)
    expect(ComputerPlugin.enabled([document(path.resolve("/project"), true)], home)).toBe(false)
    expect(ComputerPlugin.enabled([document(home, false), document(path.join(home, "sub"), true)], home)).toBe(false)
  })

  test("the blanket allow rule never approves an application", () => {
    const rules = Agent.Info.default(Agent.ID.make("build")).permissions
    expect(Permission.evaluate("computer", "Paint — microsoft.paint_8wekyb3d8bbwe", rules).effect).toBe("ask")
  })

  test("the request says what each application allows", () => {
    const text = ComputerPlugin.request(
      [app("C:\\chrome.exe", "Chrome"), app("C:\\Windows\\explorer.exe", "Explorateur"), app("C:\\cmd.exe", "Invite")],
      "Je range vos captures",
      true,
    )
    expect(text).toContain("Je range vos captures")
    expect(text).toContain("Chrome : voir seulement")
    expect(text).toContain("Explorateur : utilisation complète (peut ouvrir, modifier ou supprimer vos fichiers)")
    expect(text).toContain("Invite : voir et cliquer, sans taper (peut lancer des commandes)")
  })
})
