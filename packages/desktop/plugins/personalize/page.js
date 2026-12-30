// CloseCode (see FORK.md): Settings › Personalization, for what every project shares, and the Personalization tab of
// a project's own settings, for that project (`props.directory`). Its tabs (Instructions, Agents, Skills and commands,
// Memory, MCP servers, Plugins) read from and write to the server's /api/experimental/customize routes.

const ui = require("@opencode/ui");
const { CATALOG } = require("./catalog");

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// A catalog entry's blank to fill, such as <GITHUB_TOKEN>: the form won't save while one is left.
const BLANK = /<[A-Z_]+>/;

// Splits a command line into its words, keeping quoted parts together: `npx -y "my server"`.
function splitCommand(line) {
    const out = [];
    let current = "";
    let quote = null;
    let quoted = false;
    for (const ch of line) {
        if (quote) {
            if (ch === quote) {
                quote = null;
            } else {
                current += ch;
            }
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            quoted = true;
        } else if (/\s/.test(ch)) {
            if (current !== "" || quoted) {
                out.push(current);
            }
            current = "";
            quoted = false;
        } else {
            current += ch;
        }
    }
    if (current !== "" || quoted) {
        out.push(current);
    }
    return out;
}

function joinCommand(words) {
    return words.map((w) => (/[\s"']/.test(w) || w === "" ? JSON.stringify(w) : w)).join(" ");
}

// `KEY=value` (or `Header: value`) lines into an object; blank and malformed lines are skipped.
function parsePairs(text) {
    const out = {};
    for (const line of text.split(/\r?\n/)) {
        const match = /^\s*([^=:\s][^=:]*?)\s*[=:]\s*(.*)$/.exec(line);
        if (match) {
            out[match[1]] = match[2].trim();
        }
    }
    return out;
}

// The server ends AGENTS.md with a newline: two texts are the same instructions whatever their trailing space.
function same(a, b) {
    return (a || "").trimEnd() === (b || "").trimEnd();
}

function pairsText(record) {
    return record && typeof record === "object" ? Object.entries(record).map(([k, v]) => `${k}=${v}`).join("\n") : "";
}

module.exports = function install(env) {
    const { ctx, I18n, store, changed, load, ensureLoaded, mutate, redraw } = env;
    const ed = {
        global: ctx.CreateEditor(""),
        project: ctx.CreateEditor(""),
        mcpName: ctx.CreateEditor(""),
        mcpTarget: ctx.CreateEditor(""),
        mcpPairs: ctx.CreateEditor(""),
        plugin: ctx.CreateEditor(""),
    };
    // The open forms: null, or what they edit. `confirm` names the row whose removal waits for a second press.
    const form = { skill: null, agent: null, note: null, mcp: null, confirm: null };
    // The instructions each editor was last filled with, so a reload never overwrites what the user is typing.
    const loaded = { global: null, project: null, directory: undefined };

    changed.Connect(() => {
        const snap = store.snapshot;
        if (!snap) {
            return;
        }
        if (loaded.directory !== store.directory) {
            loaded.directory = store.directory;
            loaded.project = null;
            ed.project.SetText("");
            form.skill = null;
            form.agent = null;
            form.note = null;
            form.mcp = null;
            form.confirm = null;
            skills.reset();
        }
        for (const scope of ["global", "project"]) {
            const entry = (snap.instructions || []).find((i) => i.scope === scope);
            const text = entry ? entry.text : "";
            if (loaded[scope] !== text) {
                if (same(ed[scope].Text(), loaded[scope])) {
                    ed[scope].SetText(text);
                }
                loaded[scope] = text;
            }
        }
    });

    function versions() {
        return [Object.values(ed).map((e) => e.Version()).join("."), skills.version(), agents.version(), memory.version()].join(".");
    }

    const kit = require("./kit")(Object.assign({ form }, env));
    const { MUTED, NOTE, MONO, scope } = kit;
    const skills = require("./skills")(env, kit);
    const agents = require("./agents")(env, kit);
    const memory = require("./memory")(env, kit);

    // ---- Instructions ----
    function instructionsCard(scope) {
        const entry = (store.snapshot.instructions || []).find((i) => i.scope === scope);
        const editor = ed[scope];
        const title = I18n.T(scope === "global" ? "instrGlobalTitle" : "instrProjectTitle");
        return ui.settingsList({ key: `instr-${scope}` }, [
            kit.labelled(
                `instr-${scope}`,
                title,
                kit.input(`instr-${scope}-field`, editor, title, {
                    multiline: true,
                    placeholder: I18n.T(scope === "global" ? "instrGlobalPlaceholder" : "instrProjectPlaceholder"),
                    minH: 180,
                    disabled: store.busy,
                }),
                I18n.T(scope === "global" ? "instrGlobalDesc" : "instrProjectDesc", { project: store.snapshot.project }),
                [ui.row({ key: `instr-${scope}-actions`, w: "full", align: "center", gap: 16 }, [
                    ui.text(entry ? entry.path : "", Object.assign({ grow: 1 }, MONO)),
                    ui.button({
                        key: `instr-${scope}-save`,
                        text: I18n.T("save"),
                        variant: "contrast",
                        disabled: store.busy || same(editor.Text(), loaded[scope]),
                        onPress: () => mutate("PUT", "/instructions", { scope, text: editor.Text() }, I18n.T("instrSaved")),
                    }),
                ])],
            ),
        ]);
    }

    function instructionsTab() {
        const project = scope() === "project";
        return ui.col({ key: "tab-instructions", w: "full", gap: 32 }, [
            ui.col({ key: "instr-section", w: "full", gap: 16 }, [
                instructionsCard(scope()),
                ui.col({ w: "full", gap: 4 }, [
                    project ? null : ui.text(I18n.T("projectHint"), NOTE),
                    ui.text(I18n.T("conversationHint"), NOTE),
                ]),
            ]),
            project ? kit.shared("instrSharedHint", "instructions") : null,
        ]);
    }

    // ---- MCP servers ----
    function openServer(server) {
        const config = server ? server.config || {} : {};
        const type = config.type === "remote" ? "remote" : "local";
        form.mcp = server ? { editing: server.name, scope: server.scope, type, base: config } : { editing: null, scope: scope(), type: "local", base: {} };
        ed.mcpName.SetText(server ? server.name : "");
        ed.mcpTarget.SetText(type === "remote" ? config.url || "" : joinCommand(Array.isArray(config.command) ? config.command : []));
        ed.mcpPairs.SetText(pairsText(type === "remote" ? config.headers : config.environment));
        redraw();
        kit.focus(server ? ed.mcpTarget : ed.mcpName);
    }

    // Fills the "Add a server" form from a catalog entry; the user reviews it and saves.
    function openPreset(entry) {
        form.mcp = { editing: null, scope: scope(), type: entry.type, base: {}, preset: entry.id };
        ed.mcpName.SetText(entry.name);
        ed.mcpTarget.SetText(entry.target);
        ed.mcpPairs.SetText(entry.pairs);
        redraw();
        kit.focus(BLANK.test(entry.target) ? ed.mcpTarget : entry.pairs ? ed.mcpPairs : ed.mcpName);
    }

    function catalogSection(configured) {
        return kit.section("mcp-catalog", { title: I18n.T("catTitle"), description: I18n.T("catDesc") }, [
            kit.list("mcp-catalog-list", CATALOG.map((entry) => kit.row(`cat-${entry.id}`, [
                kit.words(entry.name, I18n.T(entry.desc)),
                configured.has(entry.name)
                    ? ui.badge({ text: I18n.T("catAdded"), variant: "success" })
                    : ui.button({ key: `cat-${entry.id}-add`, text: I18n.T("add"), variant: "neutral", disabled: store.busy, onPress: () => openPreset(entry) }),
            ]))),
        ]);
    }

    function serverConfig(f) {
        const pairs = parsePairs(ed.mcpPairs.Text());
        const keep = {};
        // Settings the form does not show (timeouts, OAuth, cwd…) stay as the file had them.
        for (const [k, v] of Object.entries(f.base || {})) {
            if (!["type", "url", "headers", "command", "environment"].includes(k)) {
                keep[k] = v;
            }
        }
        if (f.type === "remote") {
            return Object.assign(keep, { type: "remote", url: ed.mcpTarget.Text().trim() }, Object.keys(pairs).length ? { headers: pairs } : {});
        }
        return Object.assign(keep, { type: "local", command: splitCommand(ed.mcpTarget.Text().trim()) }, Object.keys(pairs).length ? { environment: pairs } : {});
    }

    function serverForm() {
        const f = form.mcp;
        const remote = f.type === "remote";
        const name = ed.mcpName.Text().trim();
        const target = ed.mcpTarget.Text().trim();
        const validTarget = remote ? /^https?:\/\/\S+$/.test(target) : splitCommand(target).length > 0;
        const blank = BLANK.test(target) || BLANK.test(ed.mcpPairs.Text());
        const targetLabel = I18n.T(remote ? "mcpUrl" : "mcpCommand");
        const pairsLabel = I18n.T(remote ? "mcpHeaders" : "mcpEnv");
        return kit.formSection("mcp-form", f.editing ? I18n.T("mcpEdit", { name: f.editing }) : I18n.T("mcpNew"), [
            kit.labelled("mcp-name", I18n.T("mcpName"), kit.input("mcp-name", ed.mcpName, I18n.T("mcpName"), { placeholder: I18n.T("mcpNamePlaceholder"), disabled: !!f.editing, invalid: name !== "" && !SERVER_NAME.test(name) })),
            ui.settingsRow({ id: "mcp-type-row", title: I18n.T("mcpType") }, ui.segmented({
                key: "mcp-type",
                value: f.type,
                items: [{ id: "local", label: I18n.T("mcpLocal") }, { id: "remote", label: I18n.T("mcpRemote") }],
                onChange: (ev) => { f.type = ev.value; redraw(); },
            })),
            kit.labelled("mcp-target", targetLabel, kit.input("mcp-target", ed.mcpTarget, targetLabel, { mono: true, placeholder: remote ? "https://example.com/mcp" : "npx -y @modelcontextprotocol/server-github", invalid: target !== "" && !validTarget }), I18n.T(remote ? "mcpRemoteHelp" : "mcpLocalHelp")),
            kit.labelled(
                "mcp-pairs",
                pairsLabel,
                kit.input("mcp-pairs", ed.mcpPairs, pairsLabel, { multiline: true, mono: true, placeholder: remote ? "Authorization=Bearer …" : "GITHUB_TOKEN=…", minH: 64 }),
                I18n.T(remote ? "mcpHeadersHelp" : "mcpEnvHelp"),
                blank ? [ui.text(I18n.T("catBlank"), Object.assign({}, MUTED, { color: "status-warning" }))] : [],
            ),
        ], kit.formActions("mcp", SERVER_NAME.test(name) && validTarget && !blank, () => { form.mcp = null; redraw(); }, () => {
            const body = { scope: f.scope, name, config: serverConfig(f) };
            mutate("PUT", "/mcp", body, I18n.T("mcpSaved", { name }), undefined, kit.closes("mcp", f));
        }));
    }

    // `/api/mcp` lists `{ name, status: { status, error? } }`.
    function stateOf(entry) {
        return entry && entry.status && typeof entry.status === "object" ? entry.status : null;
    }

    function statusBadge(status) {
        if (!status) {
            return null;
        }
        const map = {
            connected: ["mcpConnected", "success"],
            pending: ["mcpPending", "neutral"],
            disabled: ["mcpDisabled", "subtle"],
            failed: ["mcpFailed", "danger"],
            needs_auth: ["mcpNeedsAuth", "warning"],
        };
        const [label, variant] = map[status.status] || ["mcpPending", "neutral"];
        return ui.badge({ text: I18n.T(label), variant, label: status.error || undefined });
    }

    function serverRow(server, live) {
        const id = `mcp-${server.scope}-${server.name}`;
        const config = server.config || {};
        // A server switched off reads as off, whatever its last run left behind.
        const status = config.disabled === true ? { status: "disabled" } : stateOf(live);
        const detail = config.type === "remote" ? config.url || "" : joinCommand(Array.isArray(config.command) ? config.command : []);
        return kit.row(id, [
            kit.words(server.name, [
                ui.text(detail, MONO),
                status && status.status === "needs_auth" ? ui.text(I18n.T("mcpAuthHint"), MUTED) : null,
                status && status.status === "failed" && status.error ? ui.text(status.error, Object.assign({}, MUTED, { color: "status-danger" })) : null,
            ], [statusBadge(status)]),
            status && status.status === "needs_auth"
                ? ui.button({ key: `${id}-signin`, text: I18n.T("mcpSignIn"), variant: "neutral", onPress: () => env.Commands.Run("details.mcp-sign-in", JSON.stringify({ name: server.name, directory: store.directory || "" })) })
                : null,
            kit.entryActions(id, () => openServer(server), () => mutate("POST", "/mcp/remove", { scope: server.scope, name: server.name }, I18n.T("mcpRemoved", { name: server.name }))),
            ui.switch({
                key: `${id}-enabled`,
                checked: config.disabled !== true,
                label: I18n.T("mcpEnabled"),
                disabled: store.busy,
                onChange: () => mutate("PUT", "/mcp", { scope: server.scope, name: server.name, config: Object.assign({}, config, { disabled: config.disabled !== true }) }),
            }),
        ]);
    }

    function mcpTab() {
        if (form.mcp) {
            return serverForm();
        }
        const all = store.snapshot.servers || [];
        const servers = all.filter((s) => s.scope === scope());
        const statuses = new Map(store.statuses.map((s) => [s.name, s]));
        const configured = new Set(all.map((s) => s.name));
        const project = scope() === "project";
        const others = project ? [] : store.statuses.filter((s) => !configured.has(s.name));
        return ui.col({ key: "tab-mcp", w: "full", gap: 32 }, [
            kit.section("mcp-own", {
                title: I18n.T("tabMcp"),
                count: servers.length,
                description: I18n.T(project ? "mcpProjectDesc" : "mcpDesc"),
                action: kit.addButton("mcp-new", I18n.T("mcpNew"), () => openServer(null)),
            }, [servers.length > 0 ? kit.list("mcp-list", servers.map((s) => serverRow(s, statuses.get(s.name)))) : kit.empty("mcp-empty", I18n.T("mcpEmpty"))]),
            others.length === 0 ? null : kit.section("mcp-others", { title: I18n.T("mcpOthers"), count: others.length, description: I18n.T("mcpOthersDesc") }, [
                kit.list("mcp-others-list", others.map((s) => kit.row(`mcp-other-${s.name}`, [kit.words(s.title || s.name), statusBadge(stateOf(s))]))),
            ]),
            project ? kit.shared("mcpSharedHint", "mcp") : null,
            catalogSection(configured),
        ]);
    }

    // ---- Plugins ----
    function pluginsTab() {
        const plugins = (store.snapshot.plugins || []).filter((p) => p.scope === scope());
        const name = ed.plugin.Text().trim();
        const add = () => {
            if (name === "") {
                return;
            }
            mutate("PUT", "/plugin", { scope: scope(), package: name }, I18n.T("pluginAdded", { name }), undefined, () => ed.plugin.SetText(""));
        };
        const rows = plugins.map((p) => {
            const id = `plugin-${p.scope}-${p.package}`;
            return kit.row(id, [
                kit.words(p.package),
                kit.entryActions(id, null, () => mutate("POST", "/plugin/remove", { scope: p.scope, package: p.package }, I18n.T("pluginRemoved", { name: p.package }))),
            ]);
        });
        return ui.col({ key: "tab-plugins", w: "full", gap: 32 }, [
            kit.section("plugins-own", { title: I18n.T("tabPlugins"), count: plugins.length, description: I18n.T("pluginsDesc") }, [
                kit.list("plugins-list", (rows.length > 0 ? rows : [kit.row("plugins-empty", [ui.text(I18n.T("pluginsEmpty"), MUTED)])]).concat([
                    kit.row("plugin-add", [
                        ui.col({ grow: 1, shrink: true, minW: 0 }, [kit.input("plugin-name", ed.plugin, I18n.T("pluginName"), { mono: true, placeholder: I18n.T("pluginPlaceholder"), onSubmit: add })]),
                        ui.button({ key: "plugin-add-btn", text: I18n.T("add"), variant: "neutral", disabled: store.busy || name === "", onPress: add }),
                    ]),
                ])),
            ]),
            scope() === "project" ? kit.shared("pluginsSharedHint", "plugins") : null,
        ]);
    }

    // ---- Page ----
    const danger = (text) => ui.text(text, Object.assign({}, MUTED, { color: "status-danger" }));

    function content() {
        if (store.snapshot) {
            const open = { skills: skills.tab, agents: agents.tab, memory: memory.tab, mcp: mcpTab, plugins: pluginsTab }[store.tab] || instructionsTab;
            return open();
        }
        if (store.error && !store.loading) {
            return ui.col({ key: "load-failed", w: "full", gap: 16, align: "start" }, [
                danger(I18n.T("loadFailed", { error: store.error })),
                ui.button({ key: "load-retry", text: I18n.T("retry"), variant: "neutral", onPress: () => task.spawn(() => load(store.directory)) }),
            ]);
        }
        return ui.text(I18n.T("loading"), MUTED);
    }

    function body() {
        const snap = store.snapshot;
        if (snap && store.directory && !snap.project) {
            return kit.shared("noProject", "instructions");
        }
        const tabs = [["instructions", "tabInstructions"], ["agents", "tabAgents"], ["skills", "tabSkills"], ["memory", "tabMemory"], ["mcp", "tabMcp"], ["plugins", "tabPlugins"]];
        return ui.col({ key: "personalize-page", w: "full", gap: 32 }, [
            ui.col({ key: "personalize-top", w: "full", gap: 16 }, [
                snap && !snap.editable ? ui.text(I18n.T("readOnly"), Object.assign({}, MUTED, { color: "status-warning" })) : null,
                store.error && snap ? danger(I18n.T("loadFailed", { error: store.error })) : null,
                kit.tabs(tabs.map(([id, label]) => ({ id, label: I18n.T(label) })), store.tab, (id) => {
                    store.tab = id;
                    form.confirm = null;
                    redraw();
                }),
            ]),
            content(),
        ]);
    }

    ctx.AddSettingsPage({
        id: "personalize",
        icon: "book",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            { id: "personalize-instructions", title: I18n.T("tabInstructions"), keywords: "instructions agents.md claude.md consignes" },
            { id: "personalize-agents", title: I18n.T("tabAgents"), keywords: "agents subagent sous-agent brief role rôle specialist spécialiste permissions" },
            { id: "personalize-memory", title: I18n.T("tabMemory"), keywords: "memory mémoire notes project projet" },
            { id: "personalize-skills", title: I18n.T("tabSkills"), keywords: "skills compétences slash commands commandes review" },
            { id: "personalize-mcp", title: I18n.T("tabMcp"), keywords: "mcp server serveur connecteur connector tools outils" },
            { id: "personalize-plugins", title: I18n.T("tabPlugins"), keywords: "plugins npm extensions" },
        ],
        render: (view, props) => {
            const directory = props.directory || null;
            ensureLoaded(directory);
            return view.Memo(`personalize-page-${directory || ""}`, `${changed.Version()}:${versions()}:${I18n.Locale().id}`, () => body());
        },
    });
};
