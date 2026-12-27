// CloseCode (see FORK.md): Settings › Security. Chooses how the agent's actions are approved (experimental.approvals),
// and turns on the Windows sandbox for the agent's shell commands
// (closecode-sandbox.exe, packages/desktop/apps/sandbox), set as Codex's: where commands may write, whether they keep
// the network, and which other folders they may write in. Read from GET /api/config (the latest
// experimental.sandbox, as the server reads it) and saved with PATCH /api/experimental/config.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const MUTED = Object.freeze({ size: 13, lineHeight: 18, color: "text-muted", w: "full", wrap: true });
const PATH = Object.freeze({ size: 12, lineHeight: 16, color: "text-strong", truncate: true, shrink: true, minW: 0 });
const MODES = ["off", "workspace-write", "read-only"];

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const Workspace = ctx.GetService("Workspace");
    const changed = ctx.CreateSignal();

    // `phase`: idle (nothing read yet), loading, ready, failed. `settings`: experimental.sandbox as saved.
    // `auto`: whether a model checks the agent's actions.
    const store = { phase: "idle", settings: {}, auto: false, error: null, saving: false };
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

    async function load() {
        store.phase = "loading";
        redraw();
        const res = await Server.RequestAsync("GET", "/api/config");
        if (disposed) {
            return;
        }
        if (res && res.ok && Array.isArray(res.json)) {
            const latest = res.json
                .filter((entry) => entry && entry.type === "document" && entry.info && entry.info.experimental && entry.info.experimental.sandbox)
                .pop();
            store.settings = latest ? Object.assign({}, latest.info.experimental.sandbox) : {};
            // Any document can turn the check on and none can turn it off, as the server reads it.
            store.auto = res.json.some(
                (entry) => entry && entry.type === "document" && entry.info && entry.info.experimental && entry.info.experimental.approvals === "auto",
            );
            store.phase = "ready";
            store.error = null;
        } else {
            store.phase = "failed";
            store.error = failure(res);
        }
        redraw();
    }

    async function save(next) {
        const previous = store.settings;
        store.settings = next;
        store.saving = true;
        redraw();
        const res = await Server.RequestAsync("PATCH", "/api/experimental/config", { experimental: { sandbox: next } });
        store.saving = false;
        if (disposed) {
            return;
        }
        if (!res || !res.ok) {
            store.settings = previous;
            Toast.Error(I18n.T("saveFailed"), failure(res));
        }
        redraw();
    }

    async function saveApprovals(auto) {
        const previous = store.auto;
        store.auto = auto;
        store.saving = true;
        redraw();
        const res = await Server.RequestAsync("PATCH", "/api/experimental/config", { experimental: { approvals: auto ? "auto" : null } });
        store.saving = false;
        if (disposed) {
            return;
        }
        if (!res || !res.ok) {
            store.auto = previous;
            Toast.Error(I18n.T("saveFailed"), failure(res));
        }
        redraw();
    }

    function update(patch) {
        task.spawn(() => save(Object.assign({}, store.settings, patch)));
    }

    async function addFolder() {
        const folder = await Workspace.PickDirectoryAsync({ title: I18n.T("addFolder") });
        if (disposed || !folder) {
            return;
        }
        const roots = store.settings.writable_roots || [];
        if (!roots.includes(folder)) {
            await save(Object.assign({}, store.settings, { writable_roots: roots.concat([folder]) }));
        }
    }

    function folders(mode) {
        const roots = store.settings.writable_roots || [];
        const rows = roots.map((root) =>
            ui.row({ key: `sandbox-root-${root}`, w: "full", align: "center", gap: 8, px: 12, py: 6 }, [
                ui.text(root, PATH),
                ui.row({ grow: 1 }, []),
                ui.button({
                    key: `sandbox-root-${root}-remove`,
                    text: I18n.T("remove"),
                    size: "small",
                    variant: "ghost",
                    disabled: store.saving,
                    onPress: () => update({ writable_roots: roots.filter((r) => r !== root) }),
                }),
            ]),
        );
        return ui.col({ key: "sandbox-folders", w: "full", gap: 8 }, [
            ui.row({ key: "sandbox-folders-head", w: "full", align: "center", gap: 8 }, [
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                    ui.text(I18n.T("folders"), Object.assign({}, PATH, { truncate: false })),
                    ui.text(I18n.T("foldersDescription"), MUTED),
                ]),
                ui.button({
                    key: "sandbox-add-folder",
                    text: I18n.T("addFolder"),
                    size: "small",
                    variant: "neutral",
                    icon: "plus",
                    disabled: store.saving || mode !== "workspace-write",
                    onPress: () => task.spawn(addFolder),
                }),
            ]),
            rows.length > 0
                ? ui.col({ key: "sandbox-folder-rows", w: "full", radius: 8, fill: "surface-1", border: "border-weak" }, ruled(rows))
                : null,
        ]);
    }

    // Rows of one card, a rule between them.
    function ruled(rows) {
        return rows.flatMap((row, i) => (i > 0 ? [ui.divider({ key: `rule-${i}` }), row] : [row]));
    }

    function body() {
        if (store.phase === "idle" || store.phase === "loading") {
            return ui.text(I18n.T("loading"), MUTED);
        }
        if (store.phase === "failed") {
            return ui.col({ key: "sandbox-failed", w: "full", gap: 8, align: "start" }, [
                ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign({}, MUTED, { color: "status-danger" })),
                ui.button({ key: "sandbox-retry", text: I18n.T("retry"), size: "small", onPress: () => task.spawn(load) }),
            ]);
        }
        const mode = MODES.includes(store.settings.mode) ? store.settings.mode : "off";
        return ui.col({ key: "sandbox-body", w: "full", gap: 14 }, [
            ui.settingsList({ key: "approvals-settings" }, [
                ui.settingsRow(
                    { id: "approvals-mode", title: I18n.T("approvals"), description: I18n.T(store.auto ? "approvals.auto.description" : "approvals.rules.description") },
                    ui.select({
                        key: "approvals-mode-select",
                        label: I18n.T("approvals"),
                        value: store.auto ? "auto" : "rules",
                        options: ["rules", "auto"].map((value) => ({ value, label: I18n.T(`approvals.${value}`) })),
                        disabled: store.saving,
                        w: 220,
                        onChange: (event) => {
                            if (event && typeof event.value === "string" && (event.value === "auto") !== store.auto) {
                                task.spawn(() => saveApprovals(event.value === "auto"));
                            }
                        },
                    }),
                ),
            ]),
            ui.text(I18n.T("intro"), MUTED),
            ui.settingsList({ key: "sandbox-settings" }, [
                ui.settingsRow(
                    { id: "sandbox-mode", title: I18n.T("mode"), description: I18n.T(`mode.${mode}.description`) },
                    ui.select({
                        key: "sandbox-mode-select",
                        label: I18n.T("mode"),
                        value: mode,
                        options: MODES.map((value) => ({ value, label: I18n.T(`mode.${value}`) })),
                        disabled: store.saving,
                        w: 220,
                        onChange: (event) => {
                            if (event && typeof event.value === "string" && event.value !== mode) {
                                update({ mode: event.value });
                            }
                        },
                    }),
                ),
                ui.settingsRow(
                    { id: "sandbox-network", title: I18n.T("network"), description: I18n.T("networkDescription") },
                    ui.switch({
                        key: "sandbox-network-switch",
                        label: I18n.T("network"),
                        checked: store.settings.network === true,
                        disabled: store.saving || mode === "off",
                        onChange: (event) => update({ network: event != null && event.checked === true }),
                    }),
                ),
            ]),
            folders(mode),
            ui.text(I18n.T("escape"), MUTED),
        ]);
    }

    ctx.AddSettingsPage({
        id: "sandbox",
        icon: "shield",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            {
                id: "approvals-mode",
                title: I18n.T("approvals"),
                keywords: "auto approve approval review permissions ask risky automatic approbation automatique vérifier demander risque",
            },
            {
                id: "sandbox-mode",
                title: I18n.T("mode"),
                keywords: "sandbox codex security restricted write network isolation bac à sable sécurité écriture réseau isoler",
            },
        ],
        render: (view) => {
            if (store.phase === "idle") {
                task.spawn(load);
            }
            return view.Memo("sandbox-page", `${changed.Version()}:${I18n.Locale().id}`, () =>
                ui.col({ key: "sandbox-page", w: "full", gap: 14 }, [body()]),
            );
        },
    });

    ctx.AddCommand({
        id: "sandbox.open",
        title: I18n.T("cmdOpen"),
        keywords: "sandbox security approvals auto bac à sable sécurité approbations",
        group: I18n.T("title"),
        run: () => {
            store.phase = "idle";
            Layout.OpenSettings("sandbox");
        },
    });
});
