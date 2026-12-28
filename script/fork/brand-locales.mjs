// CloseCode (see FORK.md): writes the `closecode` translation layer, the last layer of
// packages/desktop/crates/opencode-i18n/locales, so the app names itself CloseCode in every
// language without editing OpenCode's own catalogs. Run again after merging OpenCode:
//
//   bun script/fork/brand-locales.mjs
//
// Messages about OpenCode's services and engine keep the name: Console, Go and free models,
// server and CLI versions, the trademark notice, importing from the official OpenCode Desktop, and
// prompts that point the agent at its OpenCode config.
//
// English and French also hold texts written by hand (translations OpenCode lacks, one name per
// thing, the fork's own `closecode.*` keys): what those two files already say is kept, and only
// messages they lack are added. Write such a text in closecode/{en,fr}.json; the other languages
// are generated whole.

import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "fs"
import { basename, join } from "path"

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
      // WSL and SSH servers run OpenCode's own CLI.
      "plugin\\.(wsl|ssh)\\.",
      "rune\\.tips\\.mobile",
      "error\\.page\\.report",
      "plugin\\.details\\.setup\\.[a-z]+\\.prompt",
      "desktop\\.menu\\.documentation",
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

// Catalogs with texts written by hand, kept as they are.
const HAND = new Set(["en", "fr"])

// Messages KEEP leaves alone that are about the app itself: English and French name it CloseCode.
const APP_ITSELF =
  /^plugin\.(updater\.(?!migration)|terminal\.|wsl\.onboarding\.(wslNotInstalled|wslUnavailable|windowsRestartRequired))/
const keeps = (key, id) => KEEP.test(key) && !(HAND.has(id) && APP_ITSELF.test(key))

// The fork's own plugins: their catalogs say OpenCode only where they mean OpenCode itself.
const FORK_PLUGINS = new Set(["accounts", "personalize"])

// OpenCode's plugin texts the fork words differently, put back each time the script runs: one name
// per thing in French (Extensions, Skills, session, Espace de travail, Détails de la session).
// Translations OpenCode lacks are in the plugins' `locales/fill/fr.json`, which it doesn't have.
const PLUGIN_OWN = {
  context: {
    fr: {
      "category.skills": "Skills",
      "rawModal.meta.inlineSkill": "skill intégré",
    },
  },
  details: {
    fr: {
      tooltip: "Détails de la session",
      "command.toggle": "Afficher ou masquer les détails de la session",
      "move.title": "Déplacer vers un espace de travail",
      "move.menu": "Déplacer la session vers",
      "move.removeFailed": "Échec de la suppression de l’espace de travail",
      "move.recovery.description":
        "Le nouvel espace de travail {{name}} est prêt, mais la session se trouve toujours à son emplacement actuel.",
      "move.recovery.keep": "Conserver l’espace de travail",
      "move.recovery.remove": "Supprimer l’espace de travail",
      "workspace.existing": "Espace de travail",
      server: "Extensions",
      skills: "Skills",
      "skills.empty": "Aucun skill configuré",
      "setup.skills": "Nouveau skill avec CloseCode",
      "setup.skills.prompt":
        "Aide-moi à écrire un nouveau skill OpenCode dans ma configuration globale. Demande-moi ce qu’il doit t’apprendre, puis écris son SKILL.md.",
    },
  },
}

// The words before a name that no longer starts with a vowel.
const agree = (text, id) => {
  // "an OpenCode server" becomes "a CloseCode server".
  if (id === "en") return text.replace(/\b([Aa])n CloseCode/g, "$1 CloseCode")
  // "d'OpenCode" and "qu'OpenCode" become "de CloseCode" and "que CloseCode".
  if (id === "fr") return text.replace(/(\bd|qu)['’]CloseCode/gi, "$1e CloseCode").replace(/\bl['’]CloseCode/gi, NAME)
  return text
}
const rename = (text, id) =>
  agree(text.replace(/OpenCode Desktop/g, NAME).replace(/OpenCode(?! ?(Console|Go|Zen|Free|V2|Beta|Stab))/g, NAME), id)

mkdirSync(join(dir, "closecode"), { recursive: true })
let total = 0
const review = []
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
    if (typeof value !== "string" || !value.includes("OpenCode") || keeps(key, id)) continue
    const next = rename(value, id)
    if (next !== value) out[key] = next
  }
  Object.assign(out, OWN[id] ?? {})
  const path = join(dir, "closecode", `${id}.json`)
  const kept = HAND.has(id) && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}
  for (const key of Object.keys(kept)) {
    kept[key] = agree(kept[key], id)
    if (key in out && kept[key] !== out[key]) review.push(`${id} ${key}`)
  }
  // The kept messages first, in the file's own order.
  const texts = { ...kept, ...out, ...kept }
  total += Object.keys(texts).length
  writeFileSync(path, JSON.stringify(texts, null, 2) + "\n")
}
if (!manifest.layers.includes("closecode")) {
  manifest.layers.push("closecode")
  writeFileSync(join(dir, "locales.json"), JSON.stringify(manifest, null, 2) + "\n")
}
// Written by hand, or OpenCode changed its text since: the file's own wording is kept.
if (review.length) console.log(`kept as written, differs from OpenCode's text renamed:\n  ${review.join("\n  ")}`)
console.log(`closecode layer: ${total} messages in ${readdirSync(join(dir, "closecode")).length} locales`)

// Plugins read their own catalogs (plugins/<id>/locales/<lang>.json), not the layers above: their
// messages are renamed in place, with the same rules on `plugin.<id>.<key>`. After merging
// OpenCode, take OpenCode's version of these files, then run this script again.
const plugins = join(import.meta.dirname, "../../packages/desktop/plugins")
let edited = 0
for (const plugin of readdirSync(plugins, { withFileTypes: true })) {
  if (!plugin.isDirectory() || FORK_PLUGINS.has(plugin.name)) continue
  let files
  try {
    files = readdirSync(join(plugins, plugin.name, "locales")).filter((f) => f.endsWith(".json"))
    if (existsSync(join(plugins, plugin.name, "locales/fill/fr.json"))) files.push("fill/fr.json")
  } catch {
    continue
  }
  for (const file of files) {
    const path = join(plugins, plugin.name, "locales", file)
    const text = readFileSync(path, "utf8")
    const id = basename(file, ".json")
    const own = file.startsWith("fill/") ? {} : (PLUGIN_OWN[plugin.name]?.[id] ?? {})
    if (!text.includes("OpenCode") && !Object.keys(own).length) continue
    const catalog = JSON.parse(text)
    let changed = false
    for (const [key, value] of Object.entries(own)) {
      if (catalog[key] === value) continue
      catalog[key] = value
      changed = true
      edited++
    }
    for (const [key, value] of Object.entries(catalog)) {
      if (typeof value !== "string" || !value.includes("OpenCode") || keeps(`plugin.${plugin.name}.${key}`, id))
        continue
      const next = rename(value, id)
      if (next !== value) {
        catalog[key] = next
        changed = true
        edited++
      }
    }
    if (changed) writeFileSync(path, JSON.stringify(catalog, null, 2) + "\n")
  }
}
console.log(`plugin catalogs: ${edited} messages renamed or reworded`)
