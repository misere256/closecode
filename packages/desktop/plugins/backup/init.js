// CloseCode (see FORK.md): Settings › Import and export. Saves the config, or the parts of it the user ticks, to one
// file, and takes such a file back, here or on another computer: what every project shares, or one project's own.
// The server reads and writes the config (/api/experimental/customize/transfer, /export and /import); the app adds its
// own preferences. Accounts never leave, and the keys the config file holds only do when asked.

const plugin = require("@opencode/plugin");
const { build, itemKey } = require("./picker");
const ui = require("@opencode/ui");

const BASE = "/api/experimental/customize";
const FORMAT = "closecode-config";
const VERSION = 1;

// The app's preferences, in the parts the user can pick. What isn't named here goes with the last one.
const APPEARANCE = ["appearance", "theme", "uiFont", "codeFont", "terminalFont", "terminalFontName", "fontSize", "reduceMotion", "readability", "smoothTimelineV2", "styledMenus", "timelineTiles", "timelineWidth", "newNavigation", "mobileTitlebarPosition"];
const SHORTCUTS = ["keybinds"];

const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-muted", w: "full", wrap: true });
const NOTE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-faint", w: "full", wrap: true });
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" });

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const Dialog = ctx.GetService("Dialog");
    const Workspace = ctx.GetService("Workspace");
    const App = ctx.GetService("App");
    const changed = ctx.CreateSignal();

    // `directory`: the project exported, "" for what every project shares. `file`: the file being imported, with where
    // it goes (`target`: a project's folder, "" for every project, null while the user has to choose).
    const store = { phase: "idle", error: null, projects: [], directory: "", entries: [], secrets: false, busy: false, file: null };
    const out = build({ ui, I18n, redraw, id: "export" });
    const back = build({ ui, I18n, redraw, id: "import" });
    let disposed = false;
    // The read in flight: an older one that ends later is dropped.
    let reading = 0;
    ctx.Disposing.Connect(() => {
        disposed = true;
    });

    function redraw() {
        if (!disposed) {
            changed.Fire();
        }
    }

    function failure(res) {
        if (!res) {
            return I18n.T("offline");
        }
        const json = res.json && typeof res.json === "object" ? res.json : null;
        return (json && (json.message || (json.error && json.error.message))) || res.error || `HTTP ${res.status}`;
    }

    const query = (directory) => (directory ? `?location%5Bdirectory%5D=${Server.EncodeUri(directory)}` : "");
    const scopeOf = (directory) => (directory ? "project" : "global");
    const folderName = (directory) => directory.split(/[\\/]/).filter(Boolean).pop() || directory;
    const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

    function sorted(value) {
        if (Array.isArray(value)) {
            return value.map(sorted);
        }
        return value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value;
    }

    // ---- The app's own preferences ----

    function preferenceParts() {
        const all = App.Preferences();
        const pick = (wanted) => Object.fromEntries(Object.entries(all).filter(([key]) => wanted(key)));
        return {
            appearance: pick((key) => APPEARANCE.includes(key)),
            shortcuts: pick((key) => SHORTCUTS.includes(key)),
            behavior: pick((key) => !APPEARANCE.includes(key) && !SHORTCUTS.includes(key)),
        };
    }

    function preferenceEntry(name, status) {
        return { kind: "preferences", name, detail: I18n.T(`preferences.${name}.detail`), runs: false, secrets: false, status };
    }

    // ---- Export ----

    async function load() {
        const turn = ++reading;
        const directory = store.directory;
        store.phase = "loading";
        redraw();
        const [res, projects] = await Promise.all([
            Server.RequestAsync("GET", `${BASE}/transfer${query(directory) || "?"}${directory ? "&" : ""}scope=${scopeOf(directory)}`),
            Server.RequestAsync("GET", "/api/project"),
        ]);
        if (disposed || turn !== reading) {
            return;
        }
        if (projects && projects.ok && Array.isArray(projects.json)) {
            store.projects = projects.json.filter((p) => p && typeof p.canonical === "string").map((p) => ({ dir: p.canonical, name: p.name || folderName(p.canonical) }));
        }
        if (res && res.ok && res.json && Array.isArray(res.json.entries)) {
            store.entries = res.json.entries.concat(directory ? [] : Object.keys(preferenceParts()).map((name) => preferenceEntry(name)));
            store.phase = "ready";
            store.error = null;
            out.fill(store.entries);
        } else {
            store.phase = "failed";
            store.error = failure(res);
        }
        redraw();
    }

    function fileName(directory) {
        const now = new Date(Date.now());
        const two = (n) => String(n).padStart(2, "0");
        const part = directory ? `-${folderName(directory).replace(/[^\w.-]+/g, "-")}` : "";
        return `closecode${part}-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}.json`;
    }

    async function exportPicked() {
        const directory = store.directory;
        const picked = out.picked();
        const wanted = picked.filter((entry) => entry.kind !== "preferences");
        store.busy = true;
        redraw();
        const res = wanted.length > 0
            ? await Server.RequestAsync("POST", `${BASE}/export${query(directory)}`, { scope: scopeOf(directory), items: wanted.map(({ kind, name }) => ({ kind, name })), secrets: store.secrets })
            : { ok: true, json: { items: [] } };
        if (disposed) {
            return;
        }
        if (!res || !res.ok || !res.json || !Array.isArray(res.json.items)) {
            store.busy = false;
            Toast.Error(I18n.T("exportFailed"), failure(res));
            redraw();
            return;
        }
        const parts = preferenceParts();
        const preferences = Object.fromEntries(picked.filter((entry) => entry.kind === "preferences").map((entry) => [entry.name, parts[entry.name]]));
        const content = JSON.stringify({
            format: FORMAT,
            version: VERSION,
            created: new Date(Date.now()).toISOString(),
            scope: scopeOf(directory),
            project: directory ? folderName(directory) : undefined,
            items: res.json.items,
            preferences: Object.keys(preferences).length > 0 ? preferences : undefined,
        }, null, 2);
        // A browser has no window to choose where to save: its downloads take the file.
        const saved = App.Platform === "web" ? !!(await Workspace.SaveDownloadAsync(fileName(directory), content)).path : await Workspace.SaveFileAsAsync(fileName(directory), content);
        if (disposed) {
            return;
        }
        store.busy = false;
        if (saved) {
            Toast.Success(I18n.T("exported"), I18n.T("exportedHint", { count: picked.length }));
        }
        redraw();
    }

    // ---- Import ----

    async function choose() {
        const answer = await Workspace.PickTextAsync({ title: I18n.T("choose"), extensions: ["json"] });
        if (disposed || !answer) {
            return;
        }
        if (answer.error) {
            Toast.Error(I18n.T("importFailed"), answer.error);
            return;
        }
        const file = parse(answer.text || "");
        if (!file) {
            Toast.Error(I18n.T("importFailed"), I18n.T("notAConfig"));
            return;
        }
        const project = file.scope === "project" ? store.projects.filter((p) => folderName(p.dir) === file.project) : [];
        store.file = Object.assign(file, { target: file.scope === "global" ? "" : project.length === 1 ? project[0].dir : null, entries: null, error: null, done: null });
        redraw();
        await preview();
    }

    function parse(text) {
        let json = null;
        try {
            json = JSON.parse(text.replace(/^\uFEFF/, ""));
        } catch (_) {
            return null;
        }
        if (!json || json.format !== FORMAT || !Array.isArray(json.items)) {
            return null;
        }
        if (typeof json.version !== "number" || json.version > VERSION) {
            return null;
        }
        const items = json.items.filter((item) => item && typeof item.kind === "string" && typeof item.name === "string");
        const preferences = json.preferences && typeof json.preferences === "object" ? json.preferences : {};
        return { scope: json.scope === "project" ? "project" : "global", project: json.project, created: json.created, items, preferences };
    }

    // What the file would change where it goes.
    async function preview() {
        const file = store.file;
        if (!file || file.target === null) {
            return;
        }
        const target = file.target;
        file.entries = null;
        file.error = null;
        redraw();
        const res = await Server.RequestAsync("POST", `${BASE}/import${query(target)}`, { scope: scopeOf(target), items: file.items, apply: false });
        if (disposed || store.file !== file || file.target !== target) {
            return;
        }
        if (res && res.ok && res.json && Array.isArray(res.json.entries)) {
            file.entries = res.json.entries.concat(preferencesOf(file));
            // Nothing to do for what is here already, and nothing to try for what can't be read.
            back.fill(file.entries, (entry) => entry.status === "new" || entry.status === "different");
        } else {
            file.error = failure(res);
        }
        redraw();
    }

    // The app's preferences are for every project: a project's import has none.
    function preferencesOf(file) {
        if (file.target) {
            return [];
        }
        const current = preferenceParts();
        return Object.keys(current)
            .filter((name) => file.preferences[name] && typeof file.preferences[name] === "object")
            .map((name) => preferenceEntry(name, same(file.preferences[name], current[name]) ? "same" : "different"));
    }

    async function importPicked() {
        const file = store.file;
        const picked = back.picked();
        const replaced = picked.filter((entry) => entry.status === "different").length;
        const programs = picked.filter((entry) => entry.runs);
        const body = [
            replaced > 0 ? I18n.T("confirmReplaced", { count: replaced }) : null,
            programs.length > 0 ? I18n.T("confirmPrograms", { list: programs.slice(0, 8).map((entry) => entry.name).join(", ") + (programs.length > 8 ? "…" : "") }) : null,
        ].filter(Boolean).join("\n\n");
        if (body && !(await Dialog.ConfirmAsync({ title: I18n.T("confirmTitle", { count: picked.length }), body, confirmLabel: I18n.T("import") }))) {
            return;
        }
        if (disposed || store.file !== file) {
            return;
        }
        store.busy = true;
        redraw();
        const wanted = new Set(picked.map(itemKey));
        const items = file.items.filter((item) => wanted.has(itemKey(item)));
        const res = items.length > 0
            ? await Server.RequestAsync("POST", `${BASE}/import${query(file.target)}`, { scope: scopeOf(file.target), items, apply: true })
            : { ok: true, json: { entries: [] } };
        if (disposed) {
            return;
        }
        store.busy = false;
        if (!res || !res.ok || !res.json || !Array.isArray(res.json.entries)) {
            Toast.Error(I18n.T("importFailed"), failure(res));
            redraw();
            return;
        }
        const preferences = picked.filter((entry) => entry.kind === "preferences");
        if (preferences.length > 0) {
            App.SetPreferences(Object.assign({}, ...preferences.map((entry) => file.preferences[entry.name])));
        }
        const failed = res.json.entries.filter((entry) => entry.status === "failed");
        file.done = {
            count: picked.length - failed.length,
            failed,
            // Those with a key left out, which has to be typed here.
            missing: res.json.entries.filter((entry) => entry.secrets && entry.status !== "failed"),
            backup: res.json.backup || null,
        };
        redraw();
        await load();
    }

    // ---- The page ----

    function whereOptions() {
        return [{ value: "", label: I18n.T("everyProject") }].concat(store.projects.map((p) => ({ value: p.dir, label: `${p.name} — ${p.dir}` })));
    }

    const plainRow = (key, children) => ui.row({ key, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, children);

    function section(key, title, description, children) {
        return ui.col({ key, w: "full", gap: 16 }, [ui.col({ w: "full", gap: 8 }, [ui.text(title, TITLE), ui.text(description, MUTED)])].concat(children));
    }

    function exportSection() {
        const ready = store.phase === "ready";
        const count = ready ? out.picked().length : 0;
        const hasKeys = ready && out.picked().some((entry) => entry.secrets);
        const options = [
            ui.settingsRow(
                { id: "backup-what", title: I18n.T("what"), description: I18n.T("whatDesc") },
                ui.select({
                    key: "backup-what-select",
                    value: store.directory,
                    options: whereOptions(),
                    disabled: store.busy,
                    onChange: (ev) => {
                        store.directory = ev.value;
                        task.spawn(load);
                    },
                }),
            ),
        ];
        if (hasKeys) {
            options.push(ui.settingsRow(
                { id: "backup-secrets", title: I18n.T("secrets"), description: I18n.T("secretsDesc") },
                ui.switch({
                    key: "backup-secrets-switch",
                    label: I18n.T("secrets"),
                    checked: store.secrets,
                    disabled: store.busy,
                    onChange: (ev) => {
                        store.secrets = ev != null && ev.checked === true;
                        redraw();
                    },
                }),
            ));
        }
        const list = store.phase === "failed"
            ? ui.settingsList({ key: "backup-failed" }, [plainRow("backup-failed-row", [
                ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign({}, MUTED, { color: "status-danger", w: undefined, grow: 1, shrink: true, minW: 0 })),
                ui.button({ key: "backup-retry", text: I18n.T("retry"), variant: "neutral", onPress: () => task.spawn(load) }),
            ])])
            : store.entries.length > 0
                ? out.view(store.busy)
                : ui.settingsList({ key: "backup-empty" }, [plainRow("backup-empty-row", [ui.text(I18n.T(ready ? "empty" : "loading"), MUTED)])]);
        return section("backup-export", I18n.T("exportTitle"), I18n.T("exportDesc"), [
            ui.settingsList({ key: "backup-options" }, options),
            list,
            ui.row({ key: "backup-export-actions", w: "full", align: "center", gap: 16 }, [
                ui.text(I18n.T("exportNote"), Object.assign({}, NOTE, { w: undefined, grow: 1, shrink: true, minW: 0 })),
                ui.button({ key: "backup-export-button", text: I18n.T("exportCount", { count }), variant: "contrast", disabled: store.busy || count === 0, onPress: () => task.spawn(exportPicked) }),
            ]),
        ]);
    }

    function close() {
        store.file = null;
        redraw();
    }

    function doneSection(done) {
        const named = (entries) => entries.map((entry) => entry.name).join(", ");
        const lines = [
            I18n.T("doneCount", { count: done.count }),
            done.missing.length > 0 ? I18n.T("doneMissing", { list: named(done.missing) }) : null,
            done.failed.length > 0 ? I18n.T("doneFailed", { list: named(done.failed) }) : null,
            done.backup ? I18n.T("doneBackup", { path: done.backup }) : null,
        ].filter(Boolean);
        return section("backup-done", I18n.T("doneTitle"), lines[0], [
            lines.length > 1 ? ui.settingsList({ key: "backup-done-list" }, lines.slice(1).map((line, i) => plainRow(`backup-done-${i}`, [ui.text(line, MUTED)]))) : null,
            ui.row({ key: "backup-done-actions", w: "full", justify: "end" }, [ui.button({ key: "backup-done-close", text: I18n.T("close"), variant: "neutral", onPress: close })]),
        ]);
    }

    function importSection() {
        const file = store.file;
        if (!file) {
            // A browser gives a page no file to read here.
            const web = App.Platform === "web";
            return section("backup-import", I18n.T("importTitle"), I18n.T("importDesc"), [
                ui.settingsList({ key: "backup-import-list" }, [
                    ui.settingsRow(
                        { id: "backup-choose", title: I18n.T("chooseTitle"), description: I18n.T(web ? "chooseWeb" : "chooseDesc") },
                        ui.button({ key: "backup-choose-button", text: I18n.T("choose"), variant: "neutral", disabled: web || store.busy, onPress: () => task.spawn(choose) }),
                    ),
                ]),
            ]);
        }
        const count = file.entries ? back.picked().length : 0;
        const created = typeof file.created === "string" && !Number.isNaN(Date.parse(file.created)) ? I18n.Date(Date.parse(file.created), "dateTime") : null;
        const from = file.scope === "project" ? I18n.T("fileProject", { project: String(file.project || "?") }) : I18n.T("fileGlobal");
        const nowhere = file.target === null ? [{ value: "", label: I18n.T("targetNone") }] : [];
        const target = ui.settingsRow(
            { id: "backup-target", title: I18n.T("target"), description: I18n.T("targetDesc") },
            ui.select({
                key: "backup-target-select",
                // While nothing is chosen, "every project" has a value of its own, so it can be.
                value: file.target === null ? "" : file.target || "\u0000all",
                options: nowhere.concat(whereOptions().map((option) => (option.value === "" ? { value: "\u0000all", label: option.label } : option))),
                disabled: store.busy,
                onChange: (ev) => {
                    if (ev.value === "") {
                        return;
                    }
                    file.target = ev.value === "\u0000all" ? "" : ev.value;
                    task.spawn(preview);
                },
            }),
        );
        const waiting = file.error ? I18n.T("loadFailed", { error: file.error }) : file.target === null ? I18n.T("targetFirst") : I18n.T("comparing");
        const left = file.scope === "global" && file.target && Object.keys(file.preferences).length > 0;
        return section("backup-import", I18n.T("importTitle"), created ? `${from} · ${created}` : from, [
            ui.settingsList({ key: "backup-target-list" }, [target]),
            file.entries ? back.view(store.busy) : ui.settingsList({ key: "backup-waiting" }, [plainRow("backup-waiting-row", [ui.text(waiting, Object.assign({}, MUTED, file.error ? { color: "status-danger" } : {}))])]),
            left ? ui.text(I18n.T("preferencesLeft"), NOTE) : null,
            ui.row({ key: "backup-import-actions", w: "full", align: "center", gap: 8 }, [
                ui.text(I18n.T("importNote"), Object.assign({}, NOTE, { w: undefined, grow: 1, shrink: true, minW: 0 })),
                ui.button({ key: "backup-import-cancel", text: I18n.T("cancel"), variant: "neutral", disabled: store.busy, onPress: close }),
                ui.button({ key: "backup-import-button", text: I18n.T("importCount", { count }), variant: "contrast", disabled: store.busy || count === 0, onPress: () => task.spawn(importPicked) }),
            ]),
        ]);
    }

    function body() {
        if (store.file && store.file.done) {
            return doneSection(store.file.done);
        }
        // One thing at a time: while a file is open, the page is about it.
        return ui.col({ key: "backup-sections", w: "full", gap: 32 }, store.file ? [importSection()] : [exportSection(), importSection()]);
    }

    ctx.AddSettingsPage({
        id: "backup",
        icon: "download",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            { id: "backup-export", title: I18n.T("exportTitle"), keywords: "export backup save config settings skills agents mcp exporter sauvegarde configuration réglages" },
            { id: "backup-import", title: I18n.T("importTitle"), keywords: "import restore config settings skills agents mcp importer restaurer configuration réglages" },
        ],
        render: (view) => {
            if (store.phase === "idle") {
                task.spawn(load);
            }
            return view.Memo("backup-page", `${changed.Version()}:${I18n.Locale().id}`, body);
        },
    });

    ctx.AddCommand({
        id: "backup.open",
        title: I18n.T("cmdOpen"),
        keywords: "import export backup config settings importer exporter sauvegarde configuration",
        group: I18n.T("title"),
        run: () => Layout.OpenSettings("backup"),
    });
});
