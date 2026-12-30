import { describe, expect, test } from "bun:test"
import { ComputerApps } from "@opencode/core/computer/apps"
import { ComputerHelper } from "@opencode/core/computer/helper"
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
    ["Microsoft.WindowsTerminal_8wekyb3d8bbwe", "view"],
    ["C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe", "view"],
    ["C:\\JetBrains\\bin\\idea64.exe", "view"],
    ["Microsoft.WindowsCalculator_8wekyb3d8bbwe", "full"],
    ["C:\\Windows\\explorer.exe", "full"],
    ["C:\\Program Files\\LM Studio\\LM Studio.exe", "full"],
    ["C:\\Users\\me\\AppData\\Local\\Programs\\CloseCode\\opencode-desktop.exe", undefined],
    ["Claude_pzs8sxrjxfjjc", undefined],
    ["C:\\Program Files\\1Password\\app\\8\\1Password.exe", undefined],
    ["C:\\Windows\\System32\\consent.exe", undefined],
  ])("%s: %p", (id, access) => expect(ComputerApps.access(app(id))).toBe(access))
})

describe("ComputerApps.access with the user's levels", () => {
  const chrome = app("C:\\Chrome\\chrome.exe")
  const code = app("C:\\VS Code\\Code.exe")

  test("a category's level replaces its default, and leaves the others", () => {
    expect(ComputerApps.access(chrome, { browsers: "full" })).toBe("full")
    expect(ComputerApps.access(code, { browsers: "full" })).toBe("view")
    expect(ComputerApps.access(code, { code: "none" })).toBe("none")
  })

  test("an application's own level comes before its category's, across its updates", () => {
    const apps = {
      "c:\\chrome\\chrome.exe": { name: "Chrome", level: "none" as const },
      "c:\\discord\\app-1.0.9\\discord.exe": { name: "Discord", level: "view" as const },
    }
    expect(ComputerApps.access(chrome, { browsers: "full", apps })).toBe("none")
    expect(ComputerApps.access(app("C:\\Helium\\chrome.exe"), { browsers: "full", apps })).toBe("full")
    expect(ComputerApps.access(app("C:\\Discord\\app-1.0.10\\Discord.exe"), { apps })).toBe("view")
    expect(ComputerApps.access(app("C:\\Other\\Discord.exe"), { apps })).toBe("full")
  })

  test("nothing opens an application that is always refused", () => {
    const id = "c:\\1password\\1password.exe"
    expect(ComputerApps.access(app(id), { apps: { [id]: { name: "1Password", level: "full" } } })).toBeUndefined()
  })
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

describe("ComputerHelper.pool", () => {
  const fake = () => {
    const starts: PromiseWithResolvers<ComputerHelper.Helper>[] = []
    const log: string[] = []
    const helper: ComputerHelper.Helper = {
      call: async (request) => {
        log.push(request.op)
        return {}
      },
      close: () => void log.push("close"),
    }
    const pool = ComputerHelper.pool(() => {
      const start = Promise.withResolvers<ComputerHelper.Helper>()
      starts.push(start)
      return start.promise
    }, 60_000)
    return { pool, starts, log, helper }
  }

  test("calls made at the same time share one helper", async () => {
    const { pool, starts, log, helper } = fake()
    const calls = [pool.call("ses", { op: "a" }), pool.call("ses", { op: "b" })]
    expect(starts).toHaveLength(1)
    starts[0]!.resolve(helper)
    await Promise.all(calls)
    pool.release("ses")
    await Bun.sleep(0)
    expect(log).toEqual(["a", "b", "close"])
  })

  test("giving the computer back while it starts closes it, and nothing is done on screen", async () => {
    const { pool, starts, log, helper } = fake()
    const call = pool.call("ses", { op: "a" }).then(
      () => "done",
      () => "ended",
    )
    pool.release("ses")
    starts[0]!.resolve(helper)
    expect(await call).toBe("ended")
    expect(log).toEqual(["close"])
  })

  test("moving on to other work gives the computer back, but never in the middle of an action", async () => {
    const { pool, starts, log, helper } = fake()
    const action = Promise.withResolvers<{}>()
    const call = pool.call("ses", { op: "a" })
    starts[0]!.resolve({ ...helper, call: () => action.promise })
    await Bun.sleep(0)
    pool.rest("ses")
    await Bun.sleep(0)
    expect(log).toEqual([])
    action.resolve({})
    await call
    pool.rest("ses")
    await Bun.sleep(0)
    expect(log).toEqual(["close"])
  })

  test("a start that failed is tried again", async () => {
    const { pool, starts, log, helper } = fake()
    const failed = pool.call("ses", { op: "a" }).catch((error: Error) => error.message)
    starts[0]!.reject(new Error("busy"))
    expect(await failed).toBe("busy")
    const call = pool.call("ses", { op: "b" })
    starts[1]!.resolve(helper)
    await call
    expect(log).toEqual(["b"])
    pool.close()
  })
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

  test("only the user's own config sets the levels", () => {
    const set = (directory: string) =>
      new Document({
        type: "document",
        path: AbsolutePath.make(path.join(directory, "opencode.json")),
        info: Schema.decodeUnknownSync(Info)({ experimental: { computer_levels: { browsers: "full" } } }),
      })
    expect(ComputerPlugin.levels([set(home), document(home, true)], home)).toEqual({ browsers: "full" })
    expect(ComputerPlugin.levels([set(path.resolve("/project"))], home)).toEqual({})
  })

  test("only the user's own config chooses the screen", () => {
    const set = (directory: string, computer_display: number) =>
      new Document({
        type: "document",
        path: AbsolutePath.make(path.join(directory, "opencode.json")),
        info: Schema.decodeUnknownSync(Info)({ experimental: { computer_display } }),
      })
    expect(ComputerPlugin.display([document(home, true)], home)).toBeUndefined()
    expect(ComputerPlugin.display([set(home, 2), document(home, true)], home)).toBe(2)
    expect(ComputerPlugin.display([set(path.resolve("/project"), 2)], home)).toBeUndefined()
    expect(() => set(home, 0)).toThrow()
  })

  test("the blanket allow rule never approves an application", () => {
    const rules = Agent.Info.default(Agent.ID.make("build")).permissions
    expect(Permission.evaluate("computer", "Paint — microsoft.paint_8wekyb3d8bbwe", rules).effect).toBe("ask")
  })

  test("the request says what each application allows", () => {
    const text = ComputerPlugin.request(
      [app("C:\\chrome.exe", "Chrome"), app("C:\\Windows\\explorer.exe", "Explorateur"), app("C:\\cmd.exe", "Invite")],
      "Je range vos captures",
      {},
      "mouse",
      true,
    )
    expect(text).toContain("Je range vos captures")
    expect(text).toContain("Chrome : lecture seule")
    expect(text).toContain("Explorateur : accès complet (peut ouvrir, modifier ou supprimer vos fichiers)")
    expect(text).toContain("Invite : lecture seule")
    expect(text).not.toContain("peut lancer des commandes")
  })

  test("the request says whether the mouse is taken", () => {
    const text = (control: "background" | "more") => ComputerPlugin.request([app("C:\\paint.exe", "Paint")], undefined, {}, control, true)
    expect(text("background")).toContain("sans toucher à votre souris")
    expect(text("more")).toContain("L'arrière-plan ne suffit pas")
  })

  test("an application always allowed in the background never gets the mouse, nor more than it was allowed", () => {
    const paint = app("C:\\paint.exe", "Paint")
    const saved = [{ action: "computer", resource: ComputerApps.background(paint, "view"), effect: "allow" as const }]
    expect(Permission.evaluate("computer", ComputerApps.background(paint, "view"), saved).effect).toBe("allow")
    expect(Permission.evaluate("computer", ComputerApps.background(paint, "full"), saved).effect).toBe("ask")
    expect(Permission.evaluate("computer", ComputerApps.resource(paint), saved).effect).toBe("ask")
  })
})
