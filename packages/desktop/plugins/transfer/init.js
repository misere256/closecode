// CloseCode (see FORK.md): Settings › Transfer. Lists the conversations Claude Code and Codex keep on the server's
// computer (GET /api/experimental/transfer) and imports them, one or all, as sessions in the folder each worked in
// (POST /api/experimental/transfer/import). An imported one shows in the sidebar like any other session.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const TITLE = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", weight: "medium", truncate: true, shrink: true, minW: 0 });
const MUTED = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", w: "full", wrap: true });
const MONO = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", mono: true, truncate: true, shrink: true, minW: 0 });
const SOURCES = Object.freeze({ "claude-code": "Claude Code", codex: "Codex" });

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const changed = ctx.CreateSignal();

    // What the page shows. `phase`: idle (nothing read yet), loading, ready, failed. `running`: the keys being
    // imported now, and for an "import all" its progress.
    const store = { phase: "idle", entries: [], error: null, filter: "all", running: new Set(), batch: null };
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
        const res = await Server.RequestAsync("GET", "/api/experimental/transfer");
        if (disposed) {
            return;
        }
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
        const res = await Server.RequestAsync("POST", "/api/experimental/transfer/import", { source: entry.source, id: entry.id });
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

    function when(ms) {
        const d = new Date(ms);
        const pad = (n) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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
                size: "small",
                icon: busy ? undefined : "download",
                disabled: busy || !!store.batch,
                onPress: () =>
                    task.spawn(async () => {
                        if (await importOne(entry)) {
                            Toast.Success(I18n.T("importedToast"), I18n.T("importedHint", { project: folderName(entry.directory) }));
                        }
                    }),
            });
        return ui.row({ key: `row-${key}`, w: "full", align: "center", gap: 10, px: 12, py: 8 }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 3 }, [
                ui.text(entry.title, TITLE),
                ui.row({ w: "full", align: "center", gap: 6 }, [
                    ui.badge({ text: SOURCES[entry.source] || entry.source, variant: entry.source === "codex" ? "subtle" : "accent" }),
                    ui.text(`${when(entry.updated)} · ${size(entry.size)}`, { size: 12, lineHeight: 16, color: "text-weak" }),
                    ui.text(entry.directory, MONO),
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

    function body() {
        if (store.phase === "idle" || store.phase === "loading") {
            return ui.text(I18n.T("loading"), MUTED);
        }
        if (store.phase === "failed") {
            return ui.col({ key: "transfer-failed", w: "full", gap: 8 }, [
                ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign({}, MUTED, { color: "status-danger" })),
                ui.button({ key: "transfer-retry", text: I18n.T("retry"), size: "small", onPress: () => task.spawn(load) }),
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
            ui.button({ key: "transfer-refresh", text: I18n.T("refresh"), size: "small", variant: "ghost", icon: "refresh", disabled: !!store.batch, onPress: () => task.spawn(load) }),
            ui.button({
                key: "transfer-all",
                text: store.batch ? I18n.T("importing", { done: store.batch.done, total: store.batch.total }) : I18n.T("importAll", { count: left }),
                size: "small",
                disabled: left === 0 || !!store.batch,
                onPress: importAll,
            }),
        ]);
        const rows = list.map(row);
        return ui.col({ key: "transfer-list", w: "full", gap: 10 }, [
            toolbar,
            rows.length > 0
                ? ui.col({ key: "transfer-rows", w: "full", radius: 8, fill: "bg-weak", border: "border-weak" }, rows)
                : ui.text(store.entries.length > 0 ? I18n.T("emptyFilter") : I18n.T("empty"), MUTED),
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
                ui.col({ key: "transfer-page", w: "full", gap: 14 }, [
                    ui.text(I18n.T("intro"), MUTED),
                    ui.text(I18n.T("where", { claude: "~/.claude/projects", codex: "~/.codex/sessions" }), MUTED),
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
