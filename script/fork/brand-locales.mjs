// CloseCode (see FORK.md): writes the `closecode` translation layer, the last layer of
// packages/desktop/crates/opencode-i18n/locales, so the app names itself CloseCode in every
// language without editing OpenCode's own catalogs. Run again after merging OpenCode:
//
//   bun script/fork/brand-locales.mjs
//
// Messages about OpenCode's services and engine keep the name: Console, Go and free models,
// pairing codes, server and CLI versions, the trademark notice, importing from the official
// OpenCode Desktop, and prompts that point the agent at its OpenCode config.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "fs"
import { join } from "path"

const NAME = "CloseCode"
const dir = join(import.meta.dirname, "../../packages/desktop/crates/opencode-i18n/locales")
const manifest = JSON.parse(readFileSync(join(dir, "locales.json"), "utf8"))
const layers = manifest.layers.filter((layer) => layer !== "closecode")

const KEEP = new RegExp(
  "^(" +
    [
      "command\\.provider\\.connect\\.description",
      "command\\.usage\\.",
      "dialog\\.model\\.unpaid\\.",
      "dialog\\.usageExceeded\\.",
      "model\\.presets\\.account\\.",
      "provider\\.connect\\.(console|opencode|chatgpt)",
      "session\\.go",
      "ui\\.sessionTurn\\.go",
      "usage\\.",
      "settings\\.extensions\\.console\\.",
      "settings\\.about\\.trademark",
      "server\\.row\\.incompatible",
      "session\\.error\\.incompatible",
      "server\\.connect\\.",
      "plugin\\.updater\\.",
      "plugin\\.terminal\\.",
      "plugin\\.context\\.error\\.upgradeServer",
      // WSL and SSH servers run OpenCode's own CLI; paired phones run the OpenCode app.
      "plugin\\.(wsl|ssh)\\.",
      "plugin\\.pairing\\.dialog\\.description",
      "rune\\.tips\\.mobile",
      "error\\.page\\.report",
      "plugin\\.details\\.setup\\.[a-z]+\\.prompt",
      "desktop\\.menu\\.documentation",
      "plugin\\.browser\\.settings\\.links\\.",
      "plugin\\.browser\\.signins\\.keychain",
      "rune\\.storage\\.seed",
      "rune\\.sidecar\\.(versionMismatch|restart|unsupportedCpu)",
      "rune\\.sendFailed\\.reason\\.signIn",
    ].join("|") +
    ")",
)

// Messages whose plain renaming would say something untrue.
const OWN = {
  en: { "settings.about.description": "CloseCode, a multi-account build of OpenCode" },
  fr: { "settings.about.description": "CloseCode, une version multi-comptes d'OpenCode" },
}

const rename = (text) =>
  text.replace(/OpenCode Desktop/g, NAME).replace(/OpenCode(?! ?(Console|Go|Zen|Free|V2|Beta|Stab))/g, NAME)

mkdirSync(join(dir, "closecode"), { recursive: true })
let total = 0
for (const { id } of manifest.locales) {
  const merged = {}
  for (const layer of layers) {
    try {
      Object.assign(merged, JSON.parse(readFileSync(join(dir, layer, `${id}.json`), "utf8")))
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  const out = {}
  for (const key of Object.keys(merged).sort()) {
    const value = merged[key]
    if (typeof value !== "string" || !value.includes("OpenCode") || KEEP.test(key)) continue
    let next = rename(value)
    // "an OpenCode server" becomes "a CloseCode server".
    if (id === "en") next = next.replace(/\b([Aa])n CloseCode/g, "$1 CloseCode")
    if (next !== value) out[key] = next
  }
  Object.assign(out, OWN[id] ?? {})
  total += Object.keys(out).length
  writeFileSync(join(dir, "closecode", `${id}.json`), JSON.stringify(out, null, 2) + "\n")
}
if (!manifest.layers.includes("closecode")) {
  manifest.layers.push("closecode")
  writeFileSync(join(dir, "locales.json"), JSON.stringify(manifest, null, 2) + "\n")
}
console.log(`closecode layer: ${total} messages in ${readdirSync(join(dir, "closecode")).length} locales`)

// Plugins read their own catalogs (plugins/<id>/locales/<lang>.json), not the layers above: their
// messages are renamed in place, with the same rules on `plugin.<id>.<key>`. After merging
// OpenCode, take OpenCode's version of these files, then run this script again.
const plugins = join(import.meta.dirname, "../../packages/desktop/plugins")
let edited = 0
for (const plugin of readdirSync(plugins, { withFileTypes: true })) {
  if (!plugin.isDirectory()) continue
  let files
  try {
    files = readdirSync(join(plugins, plugin.name, "locales")).filter((f) => f.endsWith(".json"))
  } catch {
    continue
  }
  for (const file of files) {
    const path = join(plugins, plugin.name, "locales", file)
    const text = readFileSync(path, "utf8")
    if (!text.includes("OpenCode")) continue
    const catalog = JSON.parse(text)
    let changed = false
    for (const [key, value] of Object.entries(catalog)) {
      if (typeof value !== "string" || !value.includes("OpenCode") || KEEP.test(`plugin.${plugin.name}.${key}`)) continue
      let next = rename(value)
      if (file === "en.json") next = next.replace(/\b([Aa])n CloseCode/g, "$1 CloseCode")
      if (next !== value) {
        catalog[key] = next
        changed = true
        edited++
      }
    }
    if (changed) writeFileSync(path, JSON.stringify(catalog, null, 2) + "\n")
  }
}
console.log(`plugin catalogs: ${edited} messages renamed`)
