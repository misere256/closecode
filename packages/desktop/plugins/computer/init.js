// CloseCode (see FORK.md): Settings › Computer use. Turns on experimental.computer, with which the agent can see the
// screen and use the mouse and keyboard in the applications the user approves (closecode-computer.exe,
// packages/desktop/apps/computer), and lists the applications approved for good. Read from GET /api/config, saved with
// PATCH /api/experimental/config; the approvals are saved permissions for the `computer` action.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// The app's own measures: `features/settings/src/rows.rs`. The settings page that holds this one draws its title, 16
// above: the introduction comes up by 8 to sit as close to it as a description does.
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome", truncate: true, shrink: true, minW: 0 });
const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-muted", w: "full", wrap: true });
const NOTE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-faint", w: "full", wrap: true });
const DETAIL = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0 });

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const changed = ctx.CreateSignal();

    // `phase`: idle (nothing read yet), loading, ready, failed. `apps`: name and place of each application approved for
    // good, with the ids of its permissions, one a project.
    const store = { phase: "idle", on: false, apps: [], error: null, saving: false };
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
            const latest = config.json
                .filter((entry) => entry && entry.type === "document" && entry.info && entry.info.experimental && typeof entry.info.experimental.computer === "boolean")
                .pop();
            store.on = latest ? latest.info.experimental.computer : false;
            store.apps = approved(saved);
            store.phase = "ready";
            store.error = null;
        } else {
            store.phase = "failed";
            store.error = failure(config);
        }
        redraw();
    }

    async function save(on) {
        const previous = store.on;
        store.on = on;
        store.saving = true;
        redraw();
        const res = await Server.RequestAsync("PATCH", "/api/experimental/config", { experimental: { computer: on ? true : null } });
        store.saving = false;
        if (disposed) {
            return;
        }
        if (!res || !res.ok) {
            store.on = previous;
            Toast.Error(I18n.T("saveFailed"), failure(res));
        }
        redraw();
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

    function ruled(rows) {
        return rows.flatMap((row, i) => (i > 0 ? [ui.divider({ key: `rule-${i}` }), row] : [row]));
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
                        onChange: (event) => task.spawn(() => save(event != null && event.checked === true)),
                    }),
                ),
            ].concat(applications())),
            ui.text(I18n.T("levels"), NOTE),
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
