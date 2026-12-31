// CloseCode (see FORK.md): what an opened project starts by itself (plugins, MCP servers, commands). The server keeps
// them off until the user's answer: asked once when the project opens, then shown and changed one program at a time in
// the project's own settings, on their Permissions tab.

const ui = require("@opencode/ui");

const PATH = "/api/experimental/customize/trust";
const HEADING = Object.freeze({ size: 15, weight: "medium", lineHeight: 20, color: "text-strong", w: "full", wrap: true });
const BODY = Object.freeze({ size: 13, lineHeight: 18, color: "text-muted", w: "full", wrap: true });
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome" });
const NAME = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome", w: "full", wrap: true });
// Whole, never cut: what a long command hides at its end is what matters.
const RUNS = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", mono: true, w: "full", wrap: true });

module.exports = function install({ ctx, I18n, Server, Toast, failure, changed }) {
    const App = ctx.GetService("App");
    const Dialog = ctx.GetService("Dialog");
    const Layout = ctx.GetService("Layout");
    // By directory: what the server says of its project, or why it couldn't be read. `asking`: the directory the
    // dialog is about, and the programs turned off in it. `asked`: projects asked about since the app started.
    const known = new Map();
    const asked = new Set();
    let directory = null;
    let shown = null;
    let asking = null;
    let saving = false;
    let disposed = false;
    ctx.Disposing.Connect(() => {
        disposed = true;
    });

    const url = (folder) => `${PATH}?location%5Bdirectory%5D=${Server.EncodeUri(folder)}`;
    const nameOf = (trust) => trust.project.split(/[\\/]/).filter((part) => part).pop() || trust.project;

    // Every program once, by kind, under the key the server keeps it off by.
    function groups(trust) {
        const of = (kind, items) => {
            const seen = new Set();
            return items
                .map((item) => Object.assign({ key: `${kind}:${item.name}` }, item))
                .filter((item) => !seen.has(item.key) && seen.add(item.key));
        };
        return [
            { id: "plugins", items: of("plugin", trust.plugins.map((name) => ({ name }))) },
            { id: "servers", items: of("server", trust.servers) },
            { id: "commands", items: of("command", trust.commands) },
        ].filter((group) => group.items.length > 0);
    }

    const keys = (trust) => groups(trust).flatMap((group) => group.items.map((item) => item.key));

    async function read(folder) {
        const res = await Server.RequestAsync("GET", url(folder));
        if (disposed) {
            return null;
        }
        const trust = res && res.ok && res.json ? res.json : null;
        known.set(folder, trust ? { trust } : { error: failure(res) });
        changed.Fire();
        return trust;
    }

    async function check(folder) {
        const trust = await read(folder);
        if (!trust || directory !== folder || keys(trust).length === 0 || trust.answer || asked.has(trust.project)) {
            return;
        }
        while (Dialog.AnyOpen()) {
            await task.wait(1);
            if (disposed || directory !== folder) {
                return;
            }
        }
        asked.add(trust.project);
        asking = { directory: folder, off: new Set() };
        changed.Fire();
        Dialog.Open("project-trust");
    }

    // Allows every program but `off`; with none left, the project is refused as a whole.
    async function answer(folder, trust, off) {
        const kept = keys(trust).filter((key) => off.has(key));
        const next = kept.length === keys(trust).length ? { answer: "refused", off: [] } : { answer: "allowed", off: kept };
        saving = true;
        known.set(folder, { trust: Object.assign({}, trust, next) });
        changed.Fire();
        const res = await Server.RequestAsync("PUT", url(folder), next);
        saving = false;
        if (disposed) {
            return false;
        }
        if (!res || !res.ok) {
            known.set(folder, { trust });
            Toast.Error(I18n.T("saveFailed"), failure(res));
        }
        changed.Fire();
        return res != null && res.ok;
    }

    function follow(route) {
        // Settings has no project of its own: it keeps the one opened before it.
        if (!route || !route.directory || route.directory === directory) {
            return;
        }
        directory = route.directory;
        changed.Fire();
        task.spawn(() => check(route.directory));
    }

    App.RouteChanged.Connect(follow);
    follow(App.Route());
    if (Server.Connected != null) {
        Server.Connected.Connect((up) => {
            if (up && directory) {
                task.spawn(() => check(directory));
            }
        });
    }
    // Its config changed: it may start other programs now.
    Server.OnEvent("config.updated").Connect(() => {
        if (shown && !saving) {
            task.spawn(() => read(shown));
        }
    });

    function rows(prefix, group, off, onToggle) {
        return ui.settingsList({ key: `${prefix}-${group.id}` }, group.items.map((item) =>
            ui.row({ key: `${prefix}-${item.key}`, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, [
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                    ui.text(item.name === "shell" && group.id === "commands" ? I18n.T("trust.shell") : item.name, NAME),
                    item.runs ? ui.text(item.runs, RUNS) : null,
                ]),
                ui.switch({
                    key: `${prefix}-${item.key}-switch`,
                    label: item.name,
                    checked: !off.has(item.key),
                    disabled: saving,
                    onChange: (event) => onToggle(item.key, event != null && event.checked === true),
                }),
            ]),
        ));
    }

    const toggled = (off, key, on) => {
        const next = new Set(off);
        if (on) {
            next.delete(key);
        } else {
            next.add(key);
        }
        return next;
    };

    function sections(prefix, trust, off, onToggle) {
        return groups(trust).map((group) =>
            ui.col({ key: `${prefix}-${group.id}-section`, w: "full", gap: 12 }, [ui.text(I18n.T(`trust.${group.id}`), TITLE), rows(prefix, group, off, onToggle)]),
        );
    }

    ctx.AddDialog({
        id: "project-trust",
        title: I18n.T("trust.short"),
        render: (view) =>
            view.Memo("project-trust", `${changed.Version()}:${I18n.Locale().id}`, () => {
                const entry = asking && known.get(asking.directory);
                if (!entry || !entry.trust) {
                    return null;
                }
                const { trust } = entry;
                const { directory: folder, off } = asking;
                const some = off.size > 0;
                const finish = (kept) =>
                    task.spawn(async () => {
                        if (await answer(folder, trust, kept)) {
                            Dialog.Close();
                        }
                    });
                return ui.col({ key: "trust-dialog", w: "full", pad: 20, gap: 12 }, [
                    ui.text(I18n.T("trust.title", { project: nameOf(trust) }), HEADING),
                    ui.text(I18n.T("trust.body"), BODY),
                    ui.col({ key: "trust-programs", w: "full", maxH: 320, scrollY: true, gap: 16 }, sections("trust-ask", trust, off, (key, on) => {
                        asking = { directory: folder, off: toggled(off, key, on) };
                        changed.Fire();
                    })),
                    ui.text(I18n.T("trust.later"), BODY),
                    ui.row({ w: "full", justify: "end", gap: 8, pt: 4 }, [
                        ui.button({ key: "trust-refuse", text: I18n.T("trust.refuse"), variant: "neutral", autofocus: true, disabled: saving, onPress: () => finish(new Set(keys(trust))) }),
                        ui.button({ key: "trust-allow", text: I18n.T(some ? "trust.allowSome" : "trust.allow"), variant: "primary", disabled: saving || off.size === keys(trust).length, onPress: () => finish(off) }),
                    ]),
                ]);
            }),
    });

    /** A project's programs with a switch each, for the Permissions tab of its own settings. */
    function page(folder) {
        if (shown !== folder) {
            shown = folder;
            task.spawn(() => read(folder));
        }
        const head = ui.col({ key: "trust-head", w: "full", gap: 8 }, [ui.text(I18n.T("trust.short"), TITLE), ui.text(I18n.T("trust.rowDescription"), BODY)]);
        const under = (children) => ui.col({ key: "trust-page", w: "full", gap: 24 }, [head].concat(children));
        const entry = known.get(folder);
        if (!entry) {
            return under([ui.text(I18n.T("loading"), BODY)]);
        }
        if (!entry.trust) {
            return under([
                ui.text(I18n.T("loadFailed", { error: entry.error }), Object.assign({}, BODY, { color: "status-danger" })),
                ui.row({ key: "trust-retry-row" }, [ui.button({ key: "trust-retry", text: I18n.T("retry"), variant: "neutral", onPress: () => task.spawn(() => read(folder)) })]),
            ]);
        }
        const { trust } = entry;
        const all = keys(trust);
        if (all.length === 0) {
            return under([ui.settingsList({ key: "trust-none" }, [ui.row({ key: "trust-none-row", w: "full", minH: 48, py: 14, align: "center" }, [ui.text(I18n.T("trust.none"), BODY)])])]);
        }
        // Until the answer, and after a refusal, none of them runs.
        const off = new Set(trust.answer === "allowed" ? trust.off || [] : all);
        return under([
            trust.answer ? null : ui.text(I18n.T("trust.unanswered"), Object.assign({}, BODY, { color: "status-warning" })),
        ].concat(sections("trust", trust, off, (key, on) => task.spawn(() => answer(folder, trust, toggled(off, key, on))))));
    }

    /** Where they are set, for Settings › Permissions: the open project's own settings, or the list of projects. */
    function link() {
        const entry = directory && known.get(directory);
        const open = entry && entry.trust ? entry.trust : null;
        return ui.settingsList({ key: "trust-settings" }, [
            ui.settingsRow(
                { id: "project-trust", title: I18n.T("trust.link"), description: I18n.T("trust.linkDescription") },
                ui.button({
                    key: "trust-open",
                    text: open ? I18n.T("trust.openProject", { project: nameOf(open) }) : I18n.T("trust.openProjects"),
                    variant: "neutral",
                    onPress: () => Layout.OpenSettings(open ? `project-permissions#${directory}` : "projects"),
                }),
            ),
        ]);
    }

    return { page, link };
};