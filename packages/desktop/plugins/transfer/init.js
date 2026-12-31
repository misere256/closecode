// CloseCode (see FORK.md): the end of Settings › Import and export. Lists the conversations Claude Code and Codex keep on the server's
// computer (GET /api/experimental/transfer) and imports them, one or all, as sessions (POST
// /api/experimental/transfer/import): in the folder each worked in, or in the project or folder picked above the list.
// An imported one shows in the sidebar like any other session.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// The app's own measures: `features/settings/src/rows.rs`. The settings page that holds this one draws its title, 16
// above: the introduction comes up by 8 to sit as close to it as a description does.
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome", truncate: true, shrink: true, minW: 0 });
const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-muted", w: "full", wrap: true });
const NOTE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-faint", w: "full", wrap: true });
const DETAIL = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0 });
const SOURCES = Object.freeze({ "claude-code": "Claude Code", codex: "Codex" });

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const Workspace = ctx.GetService("Workspace");
    const changed = ctx.CreateSignal();

    // What the page shows. `phase`: idle (nothing read yet), loading, ready, failed. `running`: the keys being
    // imported now, and for an "import all" its progress. `target`: the folder imports go to, "" for each
    // conversation's own; `projects`: the server's projects (`{ dir, name }`) and the folders picked here, offered as
    // targets.
    const store = { phase: "idle", entries: [], error: null, filter: "all", running: new Set(), batch: null, target: "", projects: [] };
    const PICK = "\u0000pick";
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

    const keyOf = (entry) => `${entry.source}:${entry.id}`;

    async function load() {
        store.phase = "loading";
        redraw();
        const [res, projects] = await Promise.all([
            Server.RequestAsync("GET", "/api/experimental/transfer"),
            Server.RequestAsync("GET", "/api/project"),
        ]);
        if (disposed) {
            return;
        }
        const listed = projects && projects.ok && Array.isArray(projects.json) ? projects.json : [];
        const picked = store.projects.filter((p) => p.picked);
        store.projects = listed
            .filter((p) => p && typeof p.canonical === "string")
            .map((p) => ({ dir: p.canonical, name: p.name || folderName(p.canonical) }))
            .concat(picked.filter((p) => !listed.some((l) => l && l.canonical === p.dir)));
        if (res && res.ok && res.json && Array.isArray(res.json.data)) {
            store.entries = res.json.data;
            store.phase = "ready";
            store.error = null;
        } else {
            store.phase = "failed";
            store.error = failure(res);
        }
        redraw();
    }

    // Imports one conversation; the answer is the session, which the list then marks as imported.
    async function importOne(entry) {
        store.running.add(keyOf(entry));
        redraw();
        const body = { source: entry.source, id: entry.id };
        if (store.target) {
            body.directory = store.target;
        }
        const res = await Server.RequestAsync("POST", "/api/experimental/transfer/import", body);
        store.running.delete(keyOf(entry));
        if (disposed) {
            return false;
        }
        const session = res && res.ok && res.json ? res.json.data : null;
        if (session && session.id) {
            entry.sessionID = session.id;
            redraw();
            return true;
        }
        Toast.Error(I18n.T("importFailed"), `${entry.title}: ${failure(res)}`);
        redraw();
        return false;
    }

    function visible() {
        return store.filter === "all" ? store.entries : store.entries.filter((e) => e.source === store.filter);
    }

    function pending() {
        return visible().filter((e) => !e.sessionID);
    }

    function folderName(directory) {
        return directory.split(/[\\/]/).filter(Boolean).pop() || directory;
    }

    // The project an import of `entry` lands in, as the sidebar names it.
    function targetName(entry) {
        const dir = store.target || entry.directory;
        const known = store.projects.find((p) => p.dir === dir);
        return known ? known.name : folderName(dir);
    }

    // Where imports go: each conversation's own folder, one of the server's projects, or a folder picked here.
    function targetSelect() {
        const options = [{ value: "", label: I18n.T("targetOwn") }]
            .concat(store.projects.map((p) => ({ value: p.dir, label: `${p.name} — ${p.dir}` })))
            .concat([{ value: PICK, label: I18n.T("targetPick") }]);
        return ui.row({ key: "transfer-target", w: "full", align: "center", gap: 12 }, [
            ui.text(I18n.T("target"), Object.assign({}, MUTED, { w: undefined, wrap: false, shrink: false })),
            ui.select({
                key: "transfer-target-select",
                grow: 1,
                shrink: true,
                minW: 0,
                value: store.target,
                options,
                disabled: !!store.batch,
                onChange: (ev) => {
                    if (ev.value !== PICK) {
                        store.target = ev.value;
                        redraw();
                        return;
                    }
                    task.spawn(async () => {
                        const dir = await Workspace.PickDirectoryAsync({ title: I18n.T("targetPickTitle") });
                        if (disposed || !dir) {
                            redraw();
                            return;
                        }
                        if (!store.projects.some((p) => p.dir === dir)) {
                            store.projects.push({ dir, name: folderName(dir), picked: true });
                        }
                        store.target = dir;
                        redraw();
                    });
                },
            }),
        ]);
    }


    function size(bytes) {
        return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
    }

    function row(entry) {
        const key = keyOf(entry);
        const busy = store.running.has(key);
        const action = entry.sessionID
            ? ui.badge({ text: I18n.T("imported"), variant: "success" })
            : ui.button({
                key: `${key}-import`,
                text: I18n.T("import"),
                variant: "neutral",
                disabled: busy || !!store.batch,
                onPress: () =>
                    task.spawn(async () => {
                        if (await importOne(entry)) {
                            Toast.Success(I18n.T("importedToast"), I18n.T("importedHint", { project: targetName(entry) }));
                        }
                    }),
            });
        return ui.row({ key: `row-${key}`, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 6 }, [
                ui.text(entry.title, TITLE),
                ui.row({ w: "full", align: "center", gap: 6 }, [
                    ui.badge({ text: SOURCES[entry.source] || entry.source, variant: "subtle" }),
                    ui.text(`${I18n.Date(entry.updated, "dateTime")} · ${size(entry.size)}`, Object.assign({}, DETAIL, { truncate: false, shrink: false })),
                    ui.text(entry.directory, Object.assign({ mono: true }, DETAIL)),
                ]),
            ]),
            action,
        ]);
    }

    function importAll() {
        const queue = pending();
        if (queue.length === 0 || store.batch) {
            return;
        }
        store.batch = { done: 0, total: queue.length, ok: 0 };
        redraw();
        task.spawn(async () => {
            // One at a time: each import is a database transaction on the server.
            for (const entry of queue) {
                if (disposed) {
                    return;
                }
                if (await importOne(entry)) {
                    store.batch.ok += 1;
                }
                store.batch.done += 1;
                redraw();
            }
            const ok = store.batch.ok;
            store.batch = null;
            redraw();
            if (ok > 0) {
                Toast.Success(I18n.T("importedAllToast", { count: ok }));
            }
        });
    }

    function ruled(rows) {
        return rows.flatMap((row, i) => (i > 0 ? [ui.divider({ key: `rule-${i}` }), row] : [row]));
    }

    function body() {
        if (store.phase === "idle" || store.phase === "loading") {
            return ui.text(I18n.T("loading"), MUTED);
        }
        if (store.phase === "failed") {
            return ui.col({ key: "transfer-failed", w: "full", gap: 16, align: "start" }, [
                ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign({}, MUTED, { color: "status-danger" })),
                ui.button({ key: "transfer-retry", text: I18n.T("retry"), variant: "neutral", onPress: () => task.spawn(load) }),
            ]);
        }
        const count = (source) => store.entries.filter((e) => e.source === source).length;
        const list = visible();
        const left = pending().length;
        const filters = ui.segmented({
            key: "transfer-filter",
            value: store.filter,
            items: [
                { id: "all", label: `${I18n.T("filterAll")} (${store.entries.length})` },
                { id: "claude-code", label: `Claude Code (${count("claude-code")})` },
                { id: "codex", label: `Codex (${count("codex")})` },
            ],
            onChange: (ev) => {
                store.filter = ev.value;
                redraw();
            },
        });
        const toolbar = ui.row({ key: "transfer-toolbar", w: "full", align: "center", gap: 8 }, [
            filters,
            ui.row({ grow: 1 }, []),
            ui.iconButton({ key: "transfer-refresh", icon: "refresh", label: I18n.T("refresh"), help: I18n.T("refresh"), variant: "ghost-muted", disabled: !!store.batch, onPress: () => task.spawn(load) }),
            ui.button({
                key: "transfer-all",
                text: store.batch ? I18n.T("importing", { done: store.batch.done, total: store.batch.total }) : I18n.T("importAll", { count: left }),
                variant: "neutral",
                disabled: left === 0 || !!store.batch,
                onPress: importAll,
            }),
        ]);
        const none = I18n.T(store.entries.length > 0 ? "emptyFilter" : "empty");
        return ui.col({ key: "transfer-list", w: "full", gap: 16 }, [
            targetSelect(),
            toolbar,
            ui.settingsList({ key: "transfer-rows", catalog: true }, list.length > 0 ? list.map(row) : [ui.row({ key: "transfer-empty", w: "full", minH: 48, py: 14, gap: 16, align: "center" }, [ui.text(none, MUTED)])]),
            ui.text(I18n.T("where", { claude: "~/.claude/projects", codex: "~/.codex/sessions" }), NOTE),
        ]);
    }

    function open() {
        Layout.OpenSettings("transfer");
    }

    ctx.AddSettingsPage({
        id: "transfer",
        icon: "download",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [{ id: "transfer-import", title: I18n.T("title"), keywords: "import transfer claude code codex chatgpt conversations history importer transfert historique" }],
        render: (view) => {
            if (store.phase === "idle") {
                task.spawn(load);
            }
            return view.Memo("transfer-page", `${changed.Version()}:${I18n.Locale().id}`, () =>
                ui.col({ key: "transfer-page", w: "full", gap: 16 }, [
                    ui.text(I18n.T("intro"), Object.assign({ mt: -8 }, MUTED)),
                    body(),
                ]),
            );
        },
    });

    ctx.AddCommand({
        id: "transfer.open",
        title: I18n.T("cmdOpen"),
        keywords: "import transfer claude code codex conversations importer transfert",
        group: I18n.T("title"),
        run: open,
    });
});
