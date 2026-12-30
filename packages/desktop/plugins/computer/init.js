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
    { id: "code", level: "view" },
]);
const LEVELS = Object.freeze(["none", "view", "full"]);

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const Dialog = ctx.GetService("Dialog");
    const search = ctx.CreateEditor("");
    const changed = ctx.CreateSignal();

    // `phase`: idle (nothing read yet), loading, ready, failed. `apps`: name and place of each application approved for
    // good, with the ids of its permissions, one a project. `levels`: experimental.computer_levels. `installed`: the
    // applications a level can be set for. `display`: experimental.computer_display, null for the one
    // CloseCode is on, else the number of one of the `displays`.
    const store = { phase: "idle", on: false, levels: {}, display: null, displays: [], installed: [], apps: [], error: null, saving: false };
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
        return (json && (json.message || (json.error && json.error.message))) || (res.error || "").replace(/^[A-Z]+ \/\S+: /, "") || `HTTP ${res.status}`;
    }

    function approved(list) {
        const apps = new Map();
        list.filter((item) => item && item.action === "computer" && typeof item.resource === "string").forEach((item) => {
            const known = apps.get(item.resource) || { ids: [] };
            const [name, place] = item.resource.split(" — ");
            // Those approved without the mouse end with it (core/src/computer/apps.ts).
            const how = / \((background|read only)\)$/.exec(place || "");
            const only = how ? `${I18n.T(how[1] === "background" ? "onlyBackground" : "onlyView")} - ` : "";
            apps.set(item.resource, { name, place: only + (place || "").replace(/ \((background|read only)\)$/, ""), ids: known.ids.concat([item.id]) });
        });
        return Array.from(apps.values());
    }

    // Approvals are kept by project, and this page shows them all.
    async function savedPermissions() {
        const items = (res) => (res && res.ok ? (Array.isArray(res.json) ? res.json : (res.json && res.json.data) || []) : []);
        const projects = await Server.RequestAsync("GET", "/api/project");
        const queries = [""].concat(items(projects).map((project) => `?projectID=${encodeURIComponent(project.id)}`));
        const lists = await Promise.all(queries.map((query) => Server.RequestAsync("GET", `/api/permission/saved${query}`)));
        warn([projects].concat(lists));
        return Array.from(new Map(lists.flatMap(items).map((item) => [item.id, item])).values());
    }

    // Says that a list on the page may lack something, rather than showing it as complete.
    function warn(results) {
        const failed = results.find((res) => !res || !res.ok);
        if (failed !== undefined && !disposed) {
            Toast.Error(I18n.T("listFailed"), failure(failed));
        }
    }

    // Takes back an application's "Always", in every project that has it.
    async function forget(app) {
        store.saving = true;
        redraw();
        const results = await Promise.all(app.ids.map((id) => Server.RequestAsync("DELETE", `/api/permission/saved/${encodeURIComponent(id)}`)));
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
            const screen = set.filter((info) => info.computer_display != null).pop();
            store.display = screen ? screen.computer_display : null;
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
        const list = (res) => (res && res.ok && Array.isArray(res.json) ? res.json : []);
        const [installed, displays] = await Promise.all([
            Server.RequestAsync("GET", "/api/experimental/computer/app"),
            Server.RequestAsync("GET", "/api/experimental/computer/display"),
        ]);
        if (disposed) {
            return;
        }
        warn([installed, displays]);
        store.installed = list(installed);
        store.displays = list(displays);
        redraw();
    }

    // Shows `next` (`on`, `levels`, `display`) at once, and what was there again when the server doesn't take it.
    async function save(next, patch) {
        const previous = { on: store.on, levels: store.levels, display: store.display };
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
        const select = ui.select({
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
        // As wide as the longest level, so that the button before it stays in place when the level changes.
        return ui.row({ key: `${key}-box`, minW: 136, justify: "end" }, [select]);
    }

    // Where the agent works. With one screen there is nothing to choose.
    function displayRow() {
        const chosen = store.display === null ? "closecode" : String(store.display);
        const options = [
            { value: "closecode", label: I18n.T("displayCloseCode") },
        ].concat(store.displays.map((item) => ({
            value: String(item.number),
            label: `${item.primary ? I18n.T("displayMain") : I18n.T("displayNumber", { number: item.number })} (${item.width} × ${item.height})`,
        })));
        if (!options.some((option) => option.value === chosen)) {
            options.push({ value: chosen, label: I18n.T("displayUnplugged", { number: chosen }) });
        }
        return ui.settingsRow(
            { id: "computer-display", title: I18n.T("display"), description: I18n.T("displayDescription") },
            ui.select({
                key: "computer-display-select",
                label: I18n.T("display"),
                value: chosen,
                options,
                disabled: store.saving,
                onChange: (event) => {
                    if (event && event.value !== chosen) {
                        const display = event.value === "closecode" ? null : Number(event.value);
                        task.spawn(() => save({ display }, { computer_display: display }));
                    }
                },
            }),
        );
    }

    function ownLevels() {
        return Object.entries(store.levels.apps || {}).sort((a, b) => a[1].name.localeCompare(b[1].name));
    }

    // A section: title, what it is, and its action just above the card, on its right edge.
    function section(key, title, description, action, rows) {
        return ui.col({ key, w: "full", gap: 16, mt: 8 }, [
            ui.row({ key: `${key}-head`, w: "full", gap: 16, align: "end" }, [
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 8 }, [ui.text(title, TITLE), ui.text(description, MUTED)]),
                action,
            ]),
            ui.settingsList({ key: `${key}-list`, catalog: true }, rows),
        ]);
    }

    function entry(key, name, detail, controls) {
        return ui.row({ key, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [ui.text(name, TITLE), detail]),
        ].concat(controls));
    }

    function removeButton(key, onPress) {
        return ui.button({ key, text: I18n.T("remove"), variant: "danger", disabled: store.saving, onPress });
    }

    // One row a kind of application, then the applications with a level of their own.
    function protections() {
        return section(
            "computer-levels",
            I18n.T("protections"),
            I18n.T("protectionsDescription"),
            ui.button({
                key: "computer-levels-add",
                text: I18n.T("add"),
                icon: "plus",
                variant: "neutral",
                disabled: store.saving || store.installed.length === 0,
                onPress: () => {
                    search.SetText("");
                    Dialog.Open("add");
                },
            }),
            KINDS.map((kind) =>
                entry(`computer-level-${kind.id}`, I18n.T(kind.id), ui.text(I18n.T(`${kind.id}Description`), MUTED), [
                    levelSelect(`computer-level-${kind.id}-select`, I18n.T(kind.id), store.levels[kind.id] || kind.level, (level) => setKind(kind, level)),
                ]),
            ).concat(
                ownLevels().map(([id, app]) =>
                    entry(`computer-level-app-${id}`, app.name, ui.text(id, Object.assign({ mono: true }, DETAIL)), [
                        // Before the level, so that the levels line up whether or not there is a button.
                        removeButton(`computer-level-app-${id}-remove`, () => task.spawn(() => setApp(id, app.name, null))),
                        levelSelect(`computer-level-app-${id}-select`, app.name, app.level, (level) => setApp(id, app.name, level)),
                    ]),
                ),
            ),
        );
    }

    function plain(text) {
        return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    }

    // The applications without a level of their own. The one picked starts read only.
    function picker() {
        const taken = new Set(ownLevels().map(([id]) => id));
        const query = plain(search.Text().trim());
        const found = store.installed.filter((app) => !taken.has(app.id) && plain(app.name).includes(query));
        return ui.col({ key: "computer-add", w: "full", h: 368 }, [
            ui.dialogHeader({ title: I18n.T("add") }),
            ui.col({ key: "computer-add-body", w: "full", grow: 1, shrink: true, minH: 0, px: 12, pb: 12, gap: 12 }, [
                ui.field({ key: "computer-add-search", editor: search, w: "full", placeholder: I18n.T("search"), label: I18n.T("search") }),
                found.length === 0
                    ? ui.row({ key: "computer-add-none", w: "full", py: 24, justify: "center" }, [ui.text(I18n.T("noResults"), Object.assign({}, MUTED, { w: undefined }))])
                    : ui.col({ key: "computer-add-list", w: "full", grow: 1, shrink: true, minH: 0, scrollY: true }, found.map((app) =>
                        ui.row({
                            key: `computer-add-${app.id}`,
                            role: "button",
                            label: app.name,
                            w: "full",
                            minH: 44,
                            px: 8,
                            py: 6,
                            radius: 6,
                            align: "center",
                            hover: "surface-hover",
                            press: "surface-press",
                            onPress: () => {
                                Dialog.Close();
                                task.spawn(() => setApp(app.id, app.name, "view"));
                            },
                        }, [ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [ui.text(app.name, TITLE), ui.text(app.id, Object.assign({ mono: true }, DETAIL))])]),
                    )),
            ]),
        ]);
    }

    // The applications answered "Always" to, shown once there is one: this is where to take that back.
    function applications() {
        return section(
            "computer-apps",
            I18n.T("apps"),
            I18n.T("appsDescription"),
            null,
            store.apps.map((app) =>
                entry(`computer-app-${app.ids[0]}`, app.name, app.place ? ui.text(app.place, Object.assign({ mono: true }, DETAIL)) : null, [
                    removeButton(`computer-app-${app.ids[0]}-remove`, () => task.spawn(() => forget(app))),
                ]),
            ),
        );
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
            ].concat(store.on && (store.displays.length > 1 || store.display !== null) ? [displayRow()] : [])),
            store.on ? protections() : null,
            store.on ? ui.text(I18n.T("refused"), NOTE) : null,
            store.on && store.apps.length > 0 ? applications() : null,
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
            {
                id: "computer-display",
                title: I18n.T("display"),
                keywords: "computer use screen monitor display écran moniteur second deuxième principal",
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

    ctx.AddDialog({
        id: "add",
        title: I18n.T("add"),
        size: "normal",
        layer: "standard",
        render: (view) => view.Memo("computer-add", `${changed.Version()}:${search.Version()}:${I18n.Locale().id}`, picker),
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
