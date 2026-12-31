// CloseCode (see FORK.md): Settings › Import and export. Saves the config, whole projects and sessions, or the ones the
// user ticks, to one file, and takes such a file back, here or on another computer. The server reads and writes the file
// (/api/experimental/archive); the app adds its own preferences. Accounts never leave, and keys only do when asked.

const plugin = require("@opencode/plugin");
const { build } = require("./picker");
const ui = require("@opencode/ui");

const BASE = "/api/experimental/archive";
// What the server says of a file it can't use, which the page has words for.
const REASONS = ["invalid", "newer", "incomplete", "no-folder", "no-file", "too-many-files", "interrupted"];

// The app's preferences, in the parts the user can pick. What isn't named here goes with the last one.
const APPEARANCE = ["appearance", "theme", "uiFont", "codeFont", "terminalFont", "terminalFontName", "fontSize", "reduceMotion", "readability", "smoothTimelineV2", "styledMenus", "timelineTiles", "timelineWidth", "newNavigation", "mobileTitlebarPosition"];
const SHORTCUTS = ["keybinds"];
// What a file holds outside its projects, whose keys are IDs.
const SHARED = "shared";

const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-muted", w: "full", wrap: true });
const NOTE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-faint", w: "full", wrap: true });
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" });

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const System = ctx.GetService("System");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const Dialog = ctx.GetService("Dialog");
    const Workspace = ctx.GetService("Workspace");
    const App = ctx.GetService("App");
    const changed = ctx.CreateSignal();
    const address = ctx.CreateEditor("");

    // `project`: the ID of the project exported, "" for everything. `file`: the file being imported. `job`: the export or
    // import under way, then what it did, until the user closes it.
    const store = { phase: "idle", error: null, projects: [], project: "", entries: [], folder: "", files: true, secrets: false, busy: false, file: null, job: null };
    const out = build({ ui, I18n, redraw, id: "export", importing: false, allowed: (entry) => entry.kind !== "secret" || store.secrets, loose: () => !store.project });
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

    const reasonText = (reason) => (REASONS.includes(reason) ? I18n.T(`reason.${reason}`) : reason);

    function failure(res) {
        if (!res) {
            return I18n.T("offline");
        }
        const json = res.json && typeof res.json === "object" ? res.json : null;
        return reasonText((json && (json.message || (json.error && json.error.message))) || res.error || `HTTP ${res.status}`);
    }

    // The files are on the server's computer: this window's own pickers only know them when it is this one.
    const native = () => App.Platform !== "web" && Server.IsLocal();
    const refs = (entries) => entries.map(({ kind, name }) => ({ kind, name }));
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

    function preferencesOf(preferences) {
        const current = preferenceParts();
        return Object.keys(current)
            .filter((name) => preferences[name] && typeof preferences[name] === "object")
            .map((name) => preferenceEntry(name, same(preferences[name], current[name]) ? "same" : "different"));
    }

    // ---- The job under way ----

    // Follows the job until it ends: the server does the work, whatever this window does.
    async function follow(job, ended) {
        store.job = job;
        redraw();
        let missed = 0;
        while (store.job.status === "running") {
            await task.wait(0.4);
            if (disposed) {
                return;
            }
            const res = await Server.RequestAsync("GET", `${BASE}/job`);
            if (disposed) {
                return;
            }
            const next = res && res.ok && res.json ? res.json.job : null;
            if (next && next.id === job.id) {
                missed = 0;
                store.job = next;
                redraw();
            } else if (res && res.ok) {
                // The server restarted, or went on to something else.
                store.job = Object.assign({}, store.job, { status: "failed", error: "interrupted" });
            } else {
                missed += 1;
                if (missed > 30) {
                    store.job = Object.assign({}, store.job, { status: "failed", error: failure(res) });
                }
            }
        }
        if (ended) {
            ended(store.job);
        }
        redraw();
    }

    async function begin(path, body, failed, ended) {
        store.busy = true;
        redraw();
        const res = await Server.RequestAsync("POST", `${BASE}/${path}`, body);
        if (disposed) {
            return;
        }
        store.busy = false;
        if (!res || !res.ok || !res.json || !res.json.id) {
            Toast.Error(I18n.T(failed), failure(res));
            redraw();
            return;
        }
        await follow(res.json, ended);
    }

    // ---- Export ----

    async function load() {
        const turn = ++reading;
        const project = store.project;
        store.phase = "loading";
        redraw();
        const [res, running] = await Promise.all([
            Server.RequestAsync("GET", project ? `${BASE}?project=${Server.EncodeUri(project)}` : BASE),
            Server.RequestAsync("GET", `${BASE}/job`),
        ]);
        if (disposed || turn !== reading) {
            return;
        }
        if (res && res.ok && res.json && Array.isArray(res.json.entries)) {
            store.folder = res.json.folder;
            store.entries = res.json.entries.concat(project ? [] : Object.keys(preferenceParts()).map((name) => preferenceEntry(name)));
            if (!project) {
                store.projects = store.entries.filter((entry) => entry.kind === "project");
            }
            store.phase = "ready";
            store.error = null;
            out.fill(store.entries);
        } else {
            store.phase = "failed";
            store.error = failure(res);
        }
        redraw();
        // Started before this window opened.
        const job = running && running.ok && running.json ? running.json.job : null;
        if (job && job.status === "running" && !store.job) {
            await follow(job);
        }
    }

    async function exportPicked() {
        const picked = out.picked();
        const folder = native() ? await Workspace.PickDirectoryAsync({ title: I18n.T("chooseFolder") }) : store.folder;
        if (disposed || !folder) {
            return;
        }
        const parts = preferenceParts();
        const preferences = picked.filter((entry) => entry.kind === "preferences");
        await begin("export", {
            project: store.project || undefined,
            entries: refs(picked.filter((entry) => entry.kind !== "preferences")),
            files: store.files,
            secrets: store.secrets,
            preferences: preferences.length > 0 ? Object.fromEntries(preferences.map((entry) => [entry.name, parts[entry.name]])) : undefined,
            folder,
        }, "exportFailed");
    }

    // ---- Import ----

    async function choose() {
        const picked = await Workspace.PickFileAsync({ title: I18n.T("choose"), extensions: ["closecode", "json"] });
        if (!disposed && picked && picked[0]) {
            await openFile(picked[0]);
        }
    }

    async function openFile(path) {
        store.busy = true;
        redraw();
        const res = await Server.RequestAsync("POST", `${BASE}/open`, { path });
        if (disposed) {
            return;
        }
        store.busy = false;
        if (!res || !res.ok || !res.json || !Array.isArray(res.json.projects)) {
            Toast.Error(I18n.T("cantOpen"), failure(res));
            redraw();
            return;
        }
        const preferences = res.json.preferences || {};
        const shared = res.json.entries.concat(preferencesOf(preferences));
        store.file = {
            path,
            created: res.json.created,
            preferences,
            shared: shared.length > 0 ? filled(SHARED, shared) : null,
            projects: res.json.projects.map((project) => Object.assign({}, project, { list: filled(project.key, project.entries) })),
        };
        redraw();
    }

    function filled(key, entries) {
        // Nothing to do for what is here already, and nothing to try for what can't be read.
        const list = build({ ui, I18n, redraw, id: `import-${key}`, importing: true, allowed: (entry) => entry.status === "new" || entry.status === "different", loose: () => key === SHARED });
        list.fill(entries);
        return list;
    }

    // Another folder for a project of the file: what it would change there is something else.
    async function move(key) {
        const file = store.file;
        const target = await Workspace.PickDirectoryAsync({ title: I18n.T("chooseTarget") });
        if (disposed || !target || store.file !== file) {
            return;
        }
        store.busy = true;
        redraw();
        const targets = Object.fromEntries(file.projects.map((project) => [project.key, project.key === key ? target : project.target]));
        const res = await Server.RequestAsync("POST", `${BASE}/open`, { path: file.path, targets });
        if (disposed) {
            return;
        }
        store.busy = false;
        const next = res && res.ok && res.json && Array.isArray(res.json.projects) ? res.json.projects.find((project) => project.key === key) : null;
        if (next) {
            file.projects = file.projects.map((project) => (project.key === key ? Object.assign({}, next, { list: filled(key, next.entries) }) : project));
        } else {
            Toast.Error(I18n.T("cantOpen"), failure(res));
        }
        redraw();
    }

    function pickedOf(file) {
        const shared = file.shared ? file.shared.picked() : [];
        const projects = file.projects.map((project) => ({ project, entries: project.list.picked() })).filter((item) => item.entries.length > 0);
        return { shared, projects, all: shared.concat(...projects.map((item) => item.entries)) };
    }

    async function importPicked() {
        const file = store.file;
        const { shared, projects, all } = pickedOf(file);
        const replaced = all.filter((entry) => entry.status === "different").length;
        const programs = all.filter((entry) => entry.runs);
        const body = [
            replaced > 0 ? I18n.T("confirmReplaced", { count: replaced }) : null,
            programs.length > 0 ? I18n.T("confirmPrograms", { list: listed(programs.map((entry) => entry.title || (entry.kind === "startup" ? I18n.T("kind.startup") : entry.name))) }) : null,
        ].filter(Boolean).join("\n\n");
        if (body && !(await Dialog.ConfirmAsync({ title: I18n.T("confirmTitle", { count: all.length }), body, confirmLabel: I18n.T("import") }))) {
            return;
        }
        if (disposed || store.file !== file) {
            return;
        }
        await begin("import", {
            path: file.path,
            entries: refs(shared.filter((entry) => entry.kind !== "preferences")),
            projects: projects.map(({ project, entries }) => ({ key: project.key, target: project.target, entries: refs(entries) })),
        }, "importFailed", (job) => {
            if (job.status !== "done") {
                return;
            }
            store.file = null;
            const preferences = shared.filter((entry) => entry.kind === "preferences");
            if (preferences.length > 0) {
                App.SetPreferences(Object.assign({}, ...preferences.map((entry) => file.preferences[entry.name])));
            }
        });
    }

    const listed = (names) => names.slice(0, 8).join(", ") + (names.length > 8 ? "…" : "");

    // ---- The page ----

    const plainRow = (key, children) => ui.row({ key, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, children);
    const beside = (style) => Object.assign({}, style, { w: undefined, grow: 1, shrink: true, minW: 0 });

    function section(key, title, description, children) {
        return ui.col({ key, w: "full", gap: 16 }, [ui.col({ w: "full", gap: 8 }, [ui.text(title, TITLE), description ? ui.text(description, MUTED) : null])].concat(children));
    }

    // Its folder only shows when another project has the same name.
    function projectLabel(entry) {
        return store.projects.some((other) => other !== entry && other.title === entry.title) ? `${entry.title} — ${entry.detail}` : entry.title;
    }

    function switchRow(name) {
        return ui.settingsRow(
            { id: `backup-${name}`, title: I18n.T(name), description: I18n.T(`${name}Desc`) },
            ui.switch({
                key: `backup-${name}-switch`,
                label: I18n.T(name),
                checked: store[name],
                disabled: store.busy,
                onChange: (ev) => {
                    store[name] = ev != null && ev.checked === true;
                    redraw();
                },
            }),
        );
    }

    function exportSection() {
        const ready = store.phase === "ready";
        const picked = ready ? out.picked() : [];
        const options = [
            ui.settingsRow(
                { id: "backup-what", title: I18n.T("what"), description: I18n.T("whatDesc") },
                ui.select({
                    key: "backup-what-select",
                    value: store.project,
                    options: [{ value: "", label: I18n.T("everything") }].concat(store.projects.map((entry) => ({ value: entry.name, label: projectLabel(entry) }))),
                    disabled: store.busy,
                    onChange: (ev) => {
                        store.project = ev.value;
                        task.spawn(load);
                    },
                }),
            ),
            picked.some((entry) => entry.kind === "project") ? switchRow("files") : null,
            ready ? switchRow("secrets") : null,
        ].filter(Boolean);
        const list = store.phase === "failed"
            ? ui.settingsList({ key: "backup-failed" }, [plainRow("backup-failed-row", [
                ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign(beside(MUTED), { color: "status-danger" })),
                ui.button({ key: "backup-retry", text: I18n.T("retry"), variant: "neutral", onPress: () => task.spawn(load) }),
            ])])
            : store.entries.length > 0
                ? out.view(store.busy)
                : ui.settingsList({ key: "backup-empty" }, [plainRow("backup-empty-row", [ui.text(I18n.T(ready ? "empty" : "loading"), MUTED)])]);
        return section("backup-export", I18n.T("exportTitle"), I18n.T("exportDesc"), [
            ui.settingsList({ key: "backup-options" }, options),
            list,
            ui.row({ key: "backup-export-actions", w: "full", align: "center", gap: 16 }, [
                ui.text([I18n.T("exportNote"), ready && !native() ? I18n.T("exportFolder", { path: store.folder }) : null].filter(Boolean).join(" "), beside(NOTE)),
                ui.button({ key: "backup-export-button", text: I18n.T("exportCount", { count: picked.length }), variant: "contrast", disabled: store.busy || picked.length === 0, onPress: () => task.spawn(exportPicked) }),
            ]),
        ]);
    }

    function chooseSection() {
        const here = native();
        const submit = () => {
            const path = address.Text().trim();
            if (path && !store.busy) {
                task.spawn(() => openFile(path));
            }
        };
        const control = here
            ? ui.button({ key: "backup-choose-button", text: I18n.T("choose"), variant: "neutral", disabled: store.busy, onPress: () => task.spawn(choose) })
            : ui.row({ gap: 8, align: "center" }, [
                ui.field({ key: "backup-path", editor: address, placeholder: "/…/closecode.closecode", label: I18n.T("path"), size: "small", w: 240, dir: "ltr", disabled: store.busy, onSubmit: submit }),
                ui.button({ key: "backup-path-open", text: I18n.T("open"), variant: "neutral", disabled: store.busy, onPress: submit }),
            ]);
        return section("backup-import", I18n.T("importTitle"), I18n.T("importDesc"), [
            ui.settingsList({ key: "backup-import-list" }, [
                ui.settingsRow({ id: "backup-choose", title: I18n.T("chooseTitle"), description: here ? I18n.T("chooseDesc") : `${I18n.T("chooseDesc")}. ${I18n.T("chooseRemote")}` }, control),
            ]),
        ]);
    }

    function projectSection(project) {
        const target = ui.settingsRow(
            { id: `backup-target-${project.key}`, title: I18n.T(project.known ? "targetKnown" : "targetNew"), description: project.target },
            native() ? ui.button({ key: `backup-target-${project.key}-button`, text: I18n.T("changeFolder"), variant: "neutral", disabled: store.busy, onPress: () => task.spawn(() => move(project.key)) }) : null,
        );
        return section(`backup-project-${project.key}`, I18n.T("fileProject", { project: project.name }), I18n.T("source", { path: project.source }), [
            ui.settingsList({ key: `backup-target-list-${project.key}` }, [target]),
            project.list.view(store.busy),
        ]);
    }

    function fileSection(file) {
        const count = pickedOf(file).all.length;
        const created = typeof file.created === "string" && !Number.isNaN(Date.parse(file.created)) ? I18n.T("fileCreated", { date: I18n.Date(Date.parse(file.created), "dateTime") }) : null;
        return ui.col({ key: "backup-file", w: "full", gap: 32 }, [
            section("backup-import", I18n.T("importTitle"), [file.path, created].filter(Boolean).join(" · "), []),
            file.shared ? section("backup-shared", I18n.T("fileShared"), I18n.T("fileSharedDesc"), [file.shared.view(store.busy)]) : null,
        ].concat(file.projects.map(projectSection), [
            ui.row({ key: "backup-import-actions", w: "full", align: "center", gap: 8 }, [
                ui.text(I18n.T("importNote"), beside(NOTE)),
                ui.button({
                    key: "backup-import-cancel",
                    text: I18n.T("cancel"),
                    variant: "neutral",
                    disabled: store.busy,
                    onPress: () => {
                        store.file = null;
                        redraw();
                    },
                }),
                ui.button({ key: "backup-import-button", text: I18n.T("importCount", { count }), variant: "contrast", disabled: store.busy || count === 0, onPress: () => task.spawn(importPicked) }),
            ]),
        ]));
    }

    function runningSection(job) {
        const known = job.total > 0;
        return section("backup-running", I18n.T(`${job.type}Running`), I18n.T("runningDesc"), [
            ui.settingsList({ key: "backup-running-list" }, [plainRow("backup-running-row", [
                ui.progressBar({ key: "backup-progress", label: I18n.T(`${job.type}Running`), grow: 1, value: known ? job.done : undefined, max: known ? job.total : undefined, indeterminate: !known }),
                ui.text(known ? I18n.T("chosen", { on: I18n.Number(job.done), total: I18n.Number(job.total) }) : I18n.T("preparing"), Object.assign({}, MUTED, { w: undefined, wrap: false, tabular: true })),
            ])]),
        ]);
    }

    function endedSection(job) {
        const failed = job.failed.map((item) => `${item.name} (${reasonText(item.error)})`);
        const lines = [
            job.missing.length > 0 ? I18n.T("doneMissing", { list: listed(job.missing) }) : null,
            job.failed.length > 0 ? I18n.T(`${job.type}DoneFailed`, { count: I18n.Number(failed.length), list: listed(failed) }) : null,
            job.skipped > 0 ? I18n.T(`${job.type}DoneSkipped`, { count: I18n.Number(job.skipped) }) : null,
        ].concat(job.backups.map((path) => I18n.T("doneBackup", { path }))).filter(Boolean);
        const done = job.status === "done";
        const summary = !done ? reasonText(job.error || "") : job.type === "export" ? job.path : failed.length === 0 ? I18n.T("importDoneDesc") : null;
        return section("backup-done", I18n.T(done ? `${job.type}Done` : `${job.type}Failed`), summary, [
            lines.length > 0 ? ui.settingsList({ key: "backup-done-list" }, lines.map((line, i) => plainRow(`backup-done-${i}`, [ui.text(line, MUTED)]))) : null,
            ui.row({ key: "backup-done-actions", w: "full", justify: "end", gap: 8 }, [
                done && job.path && native() ? ui.button({ key: "backup-done-reveal", text: I18n.T("reveal"), variant: "neutral", onPress: () => System.Reveal(job.path) }) : null,
                ui.button({
                    key: "backup-done-close",
                    text: I18n.T("close"),
                    variant: "contrast",
                    onPress: () => {
                        store.job = null;
                        task.spawn(load);
                    },
                }),
            ]),
        ]);
    }

    // One thing at a time: while a file is open, or something runs, the page is about it.
    function body() {
        if (store.job) {
            return store.job.status === "running" ? runningSection(store.job) : endedSection(store.job);
        }
        return store.file ? fileSection(store.file) : ui.col({ key: "backup-sections", w: "full", gap: 32 }, [exportSection(), chooseSection()]);
    }

    ctx.AddSettingsPage({
        id: "backup",
        icon: "download",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            { id: "backup-export", title: I18n.T("exportTitle"), keywords: "export backup save config settings project session conversation exporter sauvegarde configuration réglages projet" },
            { id: "backup-import", title: I18n.T("importTitle"), keywords: "import restore config settings project session conversation importer restaurer configuration réglages projet" },
        ],
        render: (view) => {
            if (store.phase === "idle") {
                task.spawn(load);
            }
            return view.Memo("backup-page", `${changed.Version()}:${address.Version()}:${I18n.Locale().id}`, body);
        },
    });

    ctx.AddCommand({
        id: "backup.open",
        title: I18n.T("cmdOpen"),
        keywords: "import export backup config settings project session conversation importer exporter sauvegarde configuration projet",
        group: I18n.T("title"),
        run: () => Layout.OpenSettings("backup"),
    });
});
