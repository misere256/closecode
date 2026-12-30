export * as ComputerApps from "./apps.js"

import type { ConfigExperimental } from "@opencode/schema/config/experimental"

// Fork (see FORK.md): which applications the agent may use through computer use, and how far. The categories are Claude
// Code's: browsers and trading only to look at, terminals and editors only to click, the rest in full. The user can
// change the level of a category or of one application (`experimental.computer_levels`).

export type Access = ConfigExperimental.ComputerLevel
export type Levels = ConfigExperimental.ComputerLevels

export interface App {
  /** The package family of a Store application, else the full path of its program, in lower case. */
  readonly id: string
  readonly name: string
  readonly program: string
  /** What starts it, for an application of the Start menu. */
  readonly launch?: string
  /** It runs as administrator, so Windows ignores the input sent to it. */
  readonly elevated?: boolean
}

/** What approving an application lets the agent do beyond that application. */
export type Reach = "files" | "settings" | "commands"

const names = (...list: string[]) =>
  new RegExp(`(?:^|[\\\\.])(?:${list.join("|")})(?:64|32|-gui)?(?:\\.exe|_[a-z0-9]{13})?$`)

const BROWSERS = names(
  ...["chrome", "chromium", "msedge", "microsoftedge(?:\\.\\w+)?", "firefox", "brave", "opera", "opera_gx", "vivaldi"],
  ...[
    "arc",
    "zen",
    "librewolf",
    "waterfox",
    "iexplore",
    "duckduckgo",
    "thorium",
    "tor",
    "palemoon",
    "floorp",
    "dia",
    "comet",
    "helium",
  ],
)
const TRADING = names(
  ...["terminal64", "metatrader\\d?", "metaeditor", "thinkorswim", "tradingview", "tws", "ibgateway", "ctrader"],
  ...[
    "ninjatrader",
    "etoro",
    "binance",
    "coinbase",
    "ledger live",
    "ledgerlive",
    "exodus",
    "electrum",
    "trezor suite",
    "metamask",
  ],
)
const CODE = names(
  ...[
    "windowsterminal",
    "wt",
    "cmd",
    "powershell",
    "powershell_ise",
    "pwsh",
    "conhost",
    "openconsole",
    "wezterm",
    "alacritty",
  ],
  ...[
    "mintty",
    "git-bash",
    "git-cmd",
    "hyper",
    "tabby",
    "warp",
    "putty",
    "kitty",
    "mobaxterm",
    "wsl",
    "ubuntu\\d*",
    "bash",
  ],
  ...[
    "code",
    "code - insiders",
    "vscodium",
    "cursor",
    "windsurf",
    "trae",
    "zed",
    "fleet",
    "devenv",
    "sublime_text",
    "atom",
  ],
  ...[
    "idea",
    "pycharm",
    "webstorm",
    "clion",
    "rider",
    "goland",
    "phpstorm",
    "rubymine",
    "rustrover",
    "datagrip",
    "studio",
  ],
)
// The agent must not approve its own requests, answer Windows' security prompts or read saved passwords.
const REFUSED = names(
  ...[
    "opencode-desktop",
    "opencode-cli",
    "opencode",
    "closecode",
    "closecode-computer",
    "claude",
    "codex",
    "chatgpt",
    "chatgpt-desktop",
  ],
  ...["securityhealthui", "securityhealthhost", "sechealthui", "credentialuibroker", "consent", "logonui", "lockapp"],
  ...[
    "1password",
    "bitwarden",
    "keepass",
    "keepassxc",
    "lastpass",
    "dashlane",
    "nordpass",
    "proton pass",
    "protonpass",
    "enpass",
  ],
)

const matches = (app: App, pattern: RegExp) => pattern.test(app.id) || pattern.test(app.program.toLowerCase())

/** What the agent gets once the user approves the application, or nothing for one it can never use. */
export function access(app: App, levels: Levels = {}): Access | undefined {
  if (matches(app, REFUSED)) return undefined
  const chosen = Object.entries(levels.apps ?? {}).find(([id]) => unversioned(id) === unversioned(app.id))
  if (chosen) return chosen[1].level
  if (matches(app, BROWSERS)) return levels.browsers ?? "view"
  if (matches(app, TRADING)) return levels.trading ?? "view"
  return matches(app, CODE) ? (levels.code ?? "click") : "full"
}

/** Applications that update into a new folder (`discord\\app-1.0.9\\discord.exe`) keep the level the user chose. */
const unversioned = (id: string) => id.toLowerCase().replace(/\\[^\\]*\d+\.\d+[^\\]*(?=\\)/g, "\\*")

export function reach(app: App): Reach | undefined {
  if (matches(app, CODE)) return "commands"
  if (matches(app, names("explorer"))) return "files"
  return matches(app, names("systemsettings", "immersivecontrolpanel", "control", "mmc", "regedit", "taskmgr"))
    ? "settings"
    : undefined
}

/** Open and installed applications as one list, with the Start menu's names, which are in the user's language. */
export function merge(input: { readonly open: readonly App[]; readonly installed: readonly App[] }) {
  const apps = new Map(input.installed.map((app) => [app.id, app]))
  for (const app of input.open) {
    const known = apps.get(app.id)
    apps.set(app.id, { ...app, ...(known ? { name: known.name, launch: known.launch } : {}) })
  }
  return [...apps.values()]
}

/** The applications a name can mean, best match first group only: one when it is clear, several when it is not. */
export function find(apps: readonly App[], wanted: string) {
  const text = plain(wanted)
  if (text === "") return []
  const scored = apps.map((app) => ({ app, score: score(app, text, wanted.trim().toLowerCase()) }))
  const best = Math.max(0, ...scored.map((item) => item.score))
  return best === 0 ? [] : scored.filter((item) => item.score === best).map((item) => item.app)
}

function score(app: App, text: string, id: string) {
  // `resource` writes the id after the name, and a model may send either back.
  if (app.id === id || resource(app).toLowerCase() === id) return 4
  const name = plain(app.name)
  // The program's file name, or the application part of a package family (`microsoft.windowscalculator_8wekyb3d8bbwe`).
  const file = plain(
    (app.program || app.id.split("\\").at(-1) || "").replace(/_[a-z0-9]{13}$/, "").replace(/\.exe$/, ""),
  )
  if (name === text || file === text) return 3
  if (name.startsWith(text) || file.endsWith(text)) return 2
  return name.includes(text) || file.includes(text) ? 1 : 0
}

const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\.exe$/, "")
    .replace(/[^\p{L}\p{N}+]/gu, "")

/** How a permission names an application: what it calls itself, then what it is, as a program can take any name. */
export const resource = (app: App) => `${app.name} — ${app.id}`
