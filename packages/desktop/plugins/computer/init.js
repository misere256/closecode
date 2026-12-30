// CloseCode (see FORK.md): Settings › Computer use. Turns on experimental.computer, with which the agent can see the
// screen and use the mouse and keyboard in the applications the user approves (closecode-computer.exe,
// packages/desktop/apps/computer), sets how far it may go in each kind of application or in one of them
// (experimental.computer_levels), and lists the applications approved for good. Read from GET /api/config, saved with
// PATCH /api/experimental/config; the approvals are saved permissions for the `computer` action.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// The app's own measures: `features/settings/src/rows.rs`. The settings page that holds this one draws its title, 16
// above: the introduction comes up by 8 to sit as close to it as a description does.
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome", truncate: true, shrink: true, minW: 0 });
const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-muted", w: "full", wrap: true });
const NOTE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-faint", w: "full", wrap: true });
const DETAIL = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0 });

// The kinds of applications that have a protection of their own, with the server's defaults (core/src/computer/apps.ts).
const KINDS = Object.freeze([
    { id: "browsers", level: "view" },
    { id: "trading", level: "view" },
    { id: "code", level: "click" },
]);
const LEVELS = Object.freeze(["view", "click", "full"]);

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const changed = ctx.CreateSignal();

    // `phase`: idle (nothing read yet), loading, ready, failed. `apps`: name and place of each application approved for
    // good, with the ids of its permissions, one a project. `levels`: experimental.computer_levels. `installed`: the
    // applications a level can be set for.
    const store = { phase: "idle", on: false, levels: {}, installed: [], apps: [], error: null, saving: false };
    let disposed = false;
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

    function approved(list) {
        const apps = new Map();
        list.filter((item) => item && item.action === "computer" && typeof item.resource === "string").forEach((item) => {
            const known = apps.get(item.resource) || { ids: [] };
            const [name, place] = item.resource.split(" — ");
            apps.set(item.resource, { name, place: place || "", ids: known.ids.concat([item.id]) });
        });
        return Array.from(apps.values());
    }

    // Approvals are kept by project, and this page shows them all.
    async function savedPermissions() {
        const items = (res) => (res && res.ok ? (Array.isArray(res.json) ? res.json : (res.json && res.json.data) || []) : []);
        const projects = items(await Server.RequestAsync("GET", "/api/project"));
        const queries = [""].concat(projects.map((project) => `?projectID=${encodeURIComponent(project.id)}`));
        const lists = await Promise.all(queries.map((query) => Server.RequestAsync("GET", `/api/permission/saved${query}`)));
        return Array.from(new Map(lists.flatMap(items).map((item) => [item.id, item])).values());
    }

    async function load() {
        store.phase = "loading";
        redraw();
        const config = await Server.RequestAsync("GET", "/api/config");
        const saved = await savedPermissions();
        if (disposed) {
            return;
        }
        if (config && config.ok && Array.isArray(config.json)) {
            const set = config.json.flatMap((entry) => (entry && entry.type === "document" && entry.info && entry.info.experimental ? [entry.info.experimental] : []));
            const latest = set.filter((info) => typeof info.computer === "boolean").pop();
            store.on = latest ? latest.computer : false;
            const chosen = set.filter((info) => info.computer_levels && typeof info.computer_levels === "object").pop();
            store.levels = chosen ? chosen.computer_levels : {};
            store.apps = approved(saved);
            store.phase = "ready";
            store.error = null;
        } else {
            store.phase = "failed";
            store.error = failure(config);
        }
        redraw();
        if (store.phase === "ready" && store.on) {
            await loadInstalled();
        }
    }

    // Only once computer use is on: listing them starts the helper, which reads the Start menu.
    async function loadInstalled() {
        const res = await Server.RequestAsync("GET", "/api/experimental/computer/app");
        if (disposed || !res || !res.ok || !Array.isArray(res.json)) {
            return;
        }
        store.installed = res.json;
        redraw();
    }

    // Shows `next` (`on`, `levels`) at once, and what was there again when the server doesn't take it.
    async function save(next, patch) {
        const previous = { on: store.on, levels: store.levels };
        Object.assign(store, next, { saving: true });
        redraw();
        const res = await Server.RequestAsync("PATCH", "/api/experimental/config", { experimental: patch });
        store.saving = false;
        if (disposed) {
            return false;
        }
        const saved = !!res && res.ok;
        if (!saved) {
            Object.assign(store, previous);
            Toast.Error(I18n.T("saveFailed"), failure(res));
        }
        redraw();
        return saved;
    }

    async function turn(on) {
        if ((await save({ on }, { computer: on ? true : null })) && on) {
            await loadInstalled();
        }
    }

    function saveLevels(levels) {
        return save({ levels }, { computer_levels: Object.keys(levels).length > 0 ? levels : null });
    }

    // The default level isn't written, so the file only holds what the user changed.
    function setKind(kind, level) {
        const levels = Object.assign({}, store.levels);
        delete levels[kind.id];
        return saveLevels(level === kind.level ? levels : Object.assign(levels, { [kind.id]: level }));
    }

    // `level` null puts the application back under its kind's level.
    function setApp(id, name, level) {
        const apps = Object.assign({}, store.levels.apps);
        delete apps[id];
        if (level) {
            apps[id] = { name, level };
        }
        const levels = Object.assign({}, store.levels);
        delete levels.apps;
        return saveLevels(Object.keys(apps).length > 0 ? Object.assign(levels, { apps }) : levels);
    }

    function levelSelect(key, label, value, onPick) {
        return ui.select({
            key,
            label,
            value,
            options: LEVELS.map((level) => ({ value: level, label: I18n.T(`level_${level}`) })),
            disabled: store.saving,
            onChange: (event) => {
                if (event && LEVELS.includes(event.value) && event.value !== value) {
                    task.spawn(() => onPick(event.value));
                }
            },
        });
    }

    // One row a kind of application, then the applications with a level of their own.
    function protections() {
        const own = Object.entries(store.levels.apps || {}).sort((a, b) => a[1].name.localeCompare(b[1].name));
        const free = store.installed.filter((app) => !own.some(([id]) => id === app.id));
        // Two programs can have the same name: their file tells them apart.
        const label = (app) => (free.some((other) => other !== app && other.name === app.name) ? `${app.name} (${app.id.split("\\").pop()})` : app.name);
        return KINDS.map((kind) =>
            ui.settingsRow(
                { id: `computer-level-${kind.id}`, title: I18n.T(kind.id), description: I18n.T(`${kind.id}Description`) },
                levelSelect(`computer-level-${kind.id}-select`, I18n.T(kind.id), store.levels[kind.id] || kind.level, (level) => setKind(kind, level)),
            ),
        ).concat(
            [
                ui.settingsRow(
                    { id: "computer-level-app", title: I18n.T("one"), description: I18n.T("oneDescription") },
                    ui.select({
                        key: "computer-level-app-select",
                        label: I18n.T("one"),
                        placeholder: I18n.T("oneAdd"),
                        maxW: 220,
                        options: free.map((app) => ({ value: app.id, label: label(app) })),
                        disabled: store.saving || free.length === 0,
                        onChange: (event) => {
                            const app = event && free.find((item) => item.id === event.value);
                            if (app) {
                                // One nothing limits is added to be limited. Another keeps the level it has until the user picks one.
                                task.spawn(() => setApp(app.id, app.name, app.level === "full" ? "view" : app.level));
                            }
                        },
                    }),
                ),
            ],
            own.map(([id, app]) =>
                ui.row({ key: `computer-level-app-${id}`, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, [
                    ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [ui.text(app.name, TITLE), ui.text(id, Object.assign({ mono: true }, DETAIL))]),
                    levelSelect(`computer-level-app-${id}-select`, app.name, app.level, (level) => setApp(id, app.name, level)),
                    ui.button({
                        key: `computer-level-app-${id}-remove`,
                        text: I18n.T("remove"),
                        variant: "ghost-muted",
                        mr: -8,
                        disabled: store.saving,
                        onPress: () => task.spawn(() => setApp(id, app.name, null)),
                    }),
                ]),
            ),
        );
    }

    async function forget(app) {
        store.saving = true;
        redraw();
        const results = await Promise.all(app.ids.map((id) => Server.RequestAsync("DELETE", `/api/permission/saved/${id}`)));
        store.saving = false;
        if (disposed) {
            return;
        }
        const failed = results.find((res) => !res || !res.ok);
        if (failed !== undefined) {
            Toast.Error(I18n.T("saveFailed"), failure(failed));
        }
        await load();
    }

    // The approved applications' row, then one row an application.
    function applications() {
        return [
            ui.settingsRow({ id: "computer-apps", title: I18n.T("apps"), description: I18n.T(store.apps.length > 0 ? "appsDescription" : "appsEmpty") }),
        ].concat(store.apps.map((app) =>
            ui.row({ key: `computer-app-${app.ids[0]}`, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, [
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [ui.text(app.name, TITLE), app.place ? ui.text(app.place, Object.assign({ mono: true }, DETAIL)) : null]),
                ui.button({
                    key: `computer-app-${app.ids[0]}-remove`,
                    text: I18n.T("remove"),
                    variant: "ghost-muted",
                    mr: -8,
                    disabled: store.saving,
                    onPress: () => task.spawn(() => forget(app)),
                }),
            ]),
        ));
    }

    function body() {
        if (store.phase === "idle" || store.phase === "loading") {
            return ui.text(I18n.T("loading"), MUTED);
        }
        if (store.phase === "failed") {
            return ui.col({ key: "computer-failed", w: "full", gap: 16, align: "start" }, [
                ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign({}, MUTED, { color: "status-danger" })),
                ui.button({ key: "computer-retry", text: I18n.T("retry"), variant: "neutral", onPress: () => task.spawn(load) }),
            ]);
        }
        return ui.col({ key: "computer-body", w: "full", gap: 16 }, [
            ui.settingsList({ key: "computer-settings" }, [
                ui.settingsRow(
                    { id: "computer-on", title: I18n.T("toggle"), description: `${I18n.T("toggleDescription")} ${I18n.T("caution")}` },
                    ui.switch({
                        key: "computer-on-switch",
                        label: I18n.T("toggle"),
                        checked: store.on,
                        disabled: store.saving,
                        onChange: (event) => task.spawn(() => turn(event != null && event.checked === true)),
                    }),
                ),
            ].concat(applications())),
            store.on ? ui.text(I18n.T("protections"), Object.assign({ mt: 8 }, TITLE)) : null,
            store.on ? ui.settingsList({ key: "computer-levels" }, protections()) : null,
            ui.text(I18n.T(store.on ? "refused" : "levels"), NOTE),
        ]);
    }

    ctx.AddSettingsPage({
        id: "computer",
        icon: "monitor",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            {
                id: "computer-on",
                title: I18n.T("toggle"),
                keywords: "computer use control screen mouse keyboard applications contrôle ordinateur pc écran souris clavier applications",
            },
        ],
        render: (view) => {
            if (store.phase === "idle") {
                task.spawn(load);
            }
            return view.Memo("computer-page", `${changed.Version()}:${I18n.Locale().id}`, () =>
                ui.col({ key: "computer-page", w: "full", gap: 16 }, [ui.text(I18n.T("intro"), Object.assign({ mt: -8 }, MUTED)), body()]),
            );
        },
    });

    ctx.AddCommand({
        id: "computer.open",
        title: I18n.T("cmdOpen"),
        keywords: "computer use screen mouse contrôle ordinateur pc écran souris",
        group: I18n.T("title"),
        run: () => {
            store.phase = "idle";
            Layout.OpenSettings("computer");
        },
    });
});
