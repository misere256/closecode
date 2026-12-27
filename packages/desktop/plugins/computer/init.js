// CloseCode (see FORK.md): Settings › Computer use. Turns on experimental.computer, with which the agent can see the
// screen and use the mouse and keyboard in the applications the user approves (closecode-computer.exe,
// packages/desktop/apps/computer), and lists the applications approved for good. Read from GET /api/config, saved with
// PATCH /api/experimental/config; the approvals are saved permissions for the `computer` action.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const MUTED = Object.freeze({ size: 13, lineHeight: 18, color: "text-muted", w: "full", wrap: true });
const NAME = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", truncate: true, shrink: true, minW: 0 });
const PATH = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0 });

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

    // Rows of one card, a rule between them.
    function ruled(rows) {
        return rows.flatMap((row, i) => (i > 0 ? [ui.divider({ key: `rule-${i}` }), row] : [row]));
    }

    function applications() {
        const rows = store.apps.map((app) =>
            ui.row({ key: `computer-app-${app.ids[0]}`, w: "full", align: "center", gap: 8, px: 12, py: 8 }, [
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [ui.text(app.name, NAME), ui.text(app.place, PATH)]),
                ui.button({
                    key: `computer-app-${app.ids[0]}-remove`,
                    text: I18n.T("remove"),
                    size: "small",
                    variant: "ghost",
                    disabled: store.saving,
                    onPress: () => task.spawn(() => forget(app)),
                }),
            ]),
        );
        return ui.col({ key: "computer-apps", w: "full", gap: 8 }, [
            ui.text(I18n.T("apps"), NAME),
            ui.text(I18n.T(rows.length > 0 ? "appsDescription" : "appsEmpty"), MUTED),
            rows.length > 0
                ? ui.col({ key: "computer-app-rows", w: "full", radius: 8, fill: "surface-1", border: "border-weak" }, ruled(rows))
                : null,
        ]);
    }

    function body() {
        if (store.phase === "idle" || store.phase === "loading") {
            return ui.text(I18n.T("loading"), MUTED);
        }
        if (store.phase === "failed") {
            return ui.col({ key: "computer-failed", w: "full", gap: 8, align: "start" }, [
                ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign({}, MUTED, { color: "status-danger" })),
                ui.button({ key: "computer-retry", text: I18n.T("retry"), size: "small", onPress: () => task.spawn(load) }),
            ]);
        }
        return ui.col({ key: "computer-body", w: "full", gap: 14 }, [
            ui.settingsList({ key: "computer-settings" }, [
                ui.settingsRow(
                    { id: "computer-on", title: I18n.T("toggle"), description: I18n.T("toggleDescription") },
                    ui.switch({
                        key: "computer-on-switch",
                        label: I18n.T("toggle"),
                        checked: store.on,
                        disabled: store.saving,
                        onChange: (event) => task.spawn(() => save(event != null && event.checked === true)),
                    }),
                ),
            ]),
            ui.text(I18n.T("levels"), MUTED),
            ui.text(I18n.T("caution"), MUTED),
            applications(),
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
                ui.col({ key: "computer-page", w: "full", gap: 14 }, [ui.text(I18n.T("intro"), MUTED), body()]),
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
