// CloseCode (see FORK.md): asks once whether an opened project may run what its config starts by itself (plugins, MCP
// servers, commands). The server keeps them off until the answer, which Settings › Permissions shows and changes.

const ui = require("@opencode/ui");

const PATH = "/api/experimental/customize/trust";
const HEADING = Object.freeze({ size: 15, weight: "medium", lineHeight: 20, color: "text-strong", w: "full", wrap: true });
const BODY = Object.freeze({ size: 13, lineHeight: 18, color: "text-muted", w: "full", wrap: true });
const KIND = Object.freeze({ size: 12, weight: "medium", lineHeight: 16, color: "text-chrome" });
// Whole, never cut: what a long command hides at its end is what matters.
const RUNS = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", mono: true, w: "full", wrap: true });

module.exports = function install({ ctx, I18n, Server, Toast, failure, changed }) {
    const App = ctx.GetService("App");
    const Dialog = ctx.GetService("Dialog");
    // The open project's directory and what the server says of it. `asked`: projects asked about since the app started.
    const state = { directory: null, trust: null, saving: false };
    const asked = new Set();
    let disposed = false;
    ctx.Disposing.Connect(() => {
        disposed = true;
    });

    const url = (directory) => `${PATH}?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    const holds = (trust) => trust != null && trust.plugins.length + trust.servers.length + trust.commands.length > 0;
    const nameOf = (trust) => trust.project.split(/[\\/]/).filter((part) => part).pop() || trust.project;

    async function check(directory) {
        const res = await Server.RequestAsync("GET", url(directory));
        if (disposed || state.directory !== directory || !res || !res.ok) {
            return;
        }
        state.trust = res.json;
        changed.Fire();
        if (!holds(state.trust) || state.trust.answer || asked.has(state.trust.project)) {
            return;
        }
        while (Dialog.AnyOpen()) {
            await task.wait(1);
            if (disposed || state.directory !== directory) {
                return;
            }
        }
        asked.add(state.trust.project);
        Dialog.Open("project-trust");
    }

    async function answer(value) {
        const directory = state.directory;
        state.saving = true;
        changed.Fire();
        const res = await Server.RequestAsync("PUT", url(directory), { answer: value });
        state.saving = false;
        if (disposed) {
            return;
        }
        if (!res || !res.ok) {
            Toast.Error(I18n.T("saveFailed"), failure(res));
        } else {
            if (state.directory === directory && state.trust) {
                state.trust = Object.assign({}, state.trust, { answer: value });
            }
            Dialog.Close();
        }
        changed.Fire();
    }

    function follow(route) {
        // Settings has no project of its own: it shows the one opened before it.
        if (!route || !route.directory || route.directory === state.directory) {
            return;
        }
        state.directory = route.directory;
        state.trust = null;
        changed.Fire();
        task.spawn(() => check(route.directory));
    }

    App.RouteChanged.Connect(follow);
    follow(App.Route());
    if (Server.Connected != null) {
        Server.Connected.Connect((up) => {
            if (up && state.directory) {
                task.spawn(() => check(state.directory));
            }
        });
    }

    function programs(trust) {
        const group = (id, lines) =>
            lines.length === 0
                ? null
                : ui.col({ key: `trust-${id}`, w: "full", gap: 4 }, [ui.text(I18n.T(`trust.${id}`), KIND)].concat(lines.map((line) => ui.text(line, RUNS))));
        const line = (item) => `${item.name} : ${item.runs}`;
        return ui.col({ key: "trust-programs", w: "full", maxH: 260, scrollY: true, gap: 12, pad: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
            group("plugins", trust.plugins),
            group("servers", trust.servers.map(line)),
            group("commands", trust.commands.map(line)),
        ]);
    }

    ctx.AddDialog({
        id: "project-trust",
        title: I18n.T("trust.short"),
        render: (view) =>
            view.Memo("project-trust", `${changed.Version()}:${I18n.Locale().id}`, () => {
                const trust = state.trust;
                if (!trust) {
                    return null;
                }
                return ui.col({ key: "trust-dialog", w: "full", pad: 20, gap: 12 }, [
                    ui.text(I18n.T("trust.title", { project: nameOf(trust) }), HEADING),
                    ui.text(I18n.T("trust.body"), BODY),
                    programs(trust),
                    ui.text(I18n.T("trust.later"), BODY),
                    ui.row({ w: "full", justify: "end", gap: 8, pt: 4 }, [
                        ui.button({ key: "trust-refuse", text: I18n.T("trust.refuse"), variant: "neutral", autofocus: true, disabled: state.saving, onPress: () => task.spawn(() => answer("refused")) }),
                        ui.button({ key: "trust-allow", text: I18n.T("trust.allow"), variant: "primary", disabled: state.saving, onPress: () => task.spawn(() => answer("allowed")) }),
                    ]),
                ]);
            }),
    });

    /** The open project's answer, for Settings › Permissions; nothing for a project that runs nothing by itself. */
    return function row() {
        const trust = state.trust;
        if (!holds(trust)) {
            return null;
        }
        return ui.settingsList({ key: "trust-settings" }, [
            ui.settingsRow(
                { id: "project-trust", title: I18n.T("trust.row", { project: nameOf(trust) }), description: I18n.T("trust.rowDescription") },
                ui.button({ key: "trust-review", text: I18n.T(trust.answer ? `trust.${trust.answer}` : "trust.review"), variant: "neutral", disabled: state.saving, onPress: () => Dialog.Open("project-trust") }),
            ),
        ]);
    };
};
