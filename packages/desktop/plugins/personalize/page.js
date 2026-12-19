// CloseCode (see FORK.md): Settings › Personalization. Four tabs (Instructions, Skills, MCP servers, Plugins), each
// global or for the chosen project, read from and written to the server's /api/experimental/customize routes.

const ui = require("@opencode/ui");
const { CATALOG } = require("./catalog");

const TITLE = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", weight: "medium" });
const BODY = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong" });
const MUTED = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", w: "full", wrap: true });
const MONO = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", mono: true, truncate: true, shrink: true, minW: 0 });
const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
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
    const { ctx, I18n, store, changed, projects, load, ensureLoaded, mutate, redraw, Layout } = env;
    const ed = {
        global: ctx.CreateEditor(""),
        project: ctx.CreateEditor(""),
        skillName: ctx.CreateEditor(""),
        skillDesc: ctx.CreateEditor(""),
        skillBody: ctx.CreateEditor(""),
        mcpName: ctx.CreateEditor(""),
        mcpTarget: ctx.CreateEditor(""),
        mcpPairs: ctx.CreateEditor(""),
        plugin: ctx.CreateEditor(""),
    };
    // The open forms: null, or what they edit. `confirm` names the row whose removal waits for a second press.
    const form = { skill: null, mcp: null, pluginScope: "global", confirm: null };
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
        return Object.values(ed).map((e) => e.Version()).join(".");
    }

    function hasProject() {
        return !!(store.snapshot && store.snapshot.project);
    }

    function scopeBadge(scope) {
        return ui.badge({ text: scope === "global" ? I18n.T("scopeGlobal") : I18n.T("scopeProject"), variant: scope === "global" ? "subtle" : "accent" });
    }

    function scopePicker(key, value, onChange, disabled) {
        const items = [{ id: "global", label: I18n.T("scopeGlobalLong") }];
        if (hasProject()) {
            items.push({ id: "project", label: I18n.T("scopeProjectLong") });
        }
        return ui.segmented({ key, items, value: hasProject() ? value : "global", onChange: disabled ? undefined : (ev) => onChange(ev.value) });
    }

    function confirmButton(id, onConfirm) {
        const asking = form.confirm === id;
        return ui.button({
            key: `${id}-remove`,
            text: asking ? I18n.T("confirmRemove") : I18n.T("remove"),
            size: "small",
            variant: asking ? "danger" : "ghost",
            disabled: store.busy,
            onPress: () => {
                if (asking) {
                    form.confirm = null;
                    onConfirm();
                } else {
                    form.confirm = id;
                    redraw();
                }
            },
        });
    }

    function card(key, children) {
        return ui.col({ key, w: "full", gap: 8, px: 12, py: 10, radius: 8, fill: "bg-weak", border: "border-weak" }, children);
    }

    function sectionHead(key, title, action) {
        return ui.row({ key, w: "full", align: "center", gap: 8 }, [ui.text(title, Object.assign({ grow: 1 }, TITLE)), action || null]);
    }

    // ---- Instructions ----
    function instructionsCard(scope) {
        const entry = (store.snapshot.instructions || []).find((i) => i.scope === scope);
        const editor = ed[scope];
        const dirty = !same(editor.Text(), loaded[scope]);
        return card(`instr-${scope}`, [
            ui.text(scope === "global" ? I18n.T("instrGlobalTitle") : I18n.T("instrProjectTitle"), TITLE),
            ui.text(scope === "global" ? I18n.T("instrGlobalDesc") : I18n.T("instrProjectDesc", { project: store.snapshot.project }), MUTED),
            ui.field({
                key: `instr-${scope}-field`,
                editor,
                multiline: true,
                placeholder: scope === "global" ? I18n.T("instrGlobalPlaceholder") : I18n.T("instrProjectPlaceholder"),
                label: scope === "global" ? I18n.T("instrGlobalTitle") : I18n.T("instrProjectTitle"),
                w: "full",
                minH: 140,
                disabled: store.busy,
            }),
            ui.row({ key: `instr-${scope}-actions`, w: "full", align: "center", gap: 8 }, [
                ui.text(entry ? entry.path : "", Object.assign({ grow: 1 }, MONO)),
                ui.button({
                    key: `instr-${scope}-save`,
                    text: I18n.T("save"),
                    size: "small",
                    variant: "primary",
                    disabled: store.busy || !dirty,
                    onPress: () => mutate("PUT", "/instructions", { scope, text: editor.Text() }, I18n.T("instrSaved")),
                }),
            ]),
        ]);
    }

    function instructionsTab() {
        return ui.col({ key: "tab-instructions", w: "full", gap: 12 }, [
            instructionsCard("global"),
            hasProject() ? instructionsCard("project") : ui.text(I18n.T("noProjectHint"), MUTED),
            ui.text(I18n.T("conversationHint"), MUTED),
        ]);
    }

    // ---- Skills ----
    function openSkill(skill) {
        form.skill = skill ? { editing: skill.name, scope: skill.scope } : { editing: null, scope: hasProject() ? "project" : "global" };
        ed.skillName.SetText(skill ? skill.name : "");
        ed.skillDesc.SetText(skill ? skill.description : "");
        ed.skillBody.SetText(skill ? skill.body : "");
        redraw();
    }

    function skillForm() {
        const f = form.skill;
        const name = ed.skillName.Text().trim();
        const valid = SKILL_NAME.test(name) && ed.skillDesc.Text().trim() !== "" && ed.skillBody.Text().trim() !== "";
        return card("skill-form", [
            ui.text(f.editing ? I18n.T("skillEdit", { name: f.editing }) : I18n.T("skillNew"), TITLE),
            ui.field({ key: "skill-name", editor: ed.skillName, placeholder: I18n.T("skillNamePlaceholder"), label: I18n.T("skillName"), w: "full", size: "small", disabled: !!f.editing, invalid: name !== "" && !SKILL_NAME.test(name) }),
            ui.text(I18n.T("skillNameHelp"), MUTED),
            ui.field({ key: "skill-desc", editor: ed.skillDesc, placeholder: I18n.T("skillDescPlaceholder"), label: I18n.T("skillDesc"), w: "full", size: "small" }),
            ui.field({ key: "skill-body", editor: ed.skillBody, multiline: true, placeholder: I18n.T("skillBodyPlaceholder"), label: I18n.T("skillBody"), w: "full", minH: 140 }),
            ui.row({ key: "skill-form-actions", w: "full", align: "center", gap: 8 }, [
                f.editing ? scopeBadge(f.scope) : scopePicker("skill-scope", f.scope, (v) => { f.scope = v; redraw(); }),
                ui.row({ grow: 1 }, []),
                ui.button({ key: "skill-cancel", text: I18n.T("cancel"), size: "small", variant: "ghost", onPress: () => { form.skill = null; redraw(); } }),
                ui.button({
                    key: "skill-save",
                    text: I18n.T("save"),
                    size: "small",
                    variant: "primary",
                    disabled: store.busy || !valid,
                    onPress: () => {
                        const body = { scope: f.scope, name, description: ed.skillDesc.Text().trim(), body: ed.skillBody.Text() };
                        form.skill = null;
                        mutate("PUT", "/skill", body, I18n.T("skillSaved", { name }));
                    },
                }),
            ]),
        ]);
    }

    function skillsTab() {
        const skills = store.snapshot.skills || [];
        const rows = skills.map((skill) => {
            const id = `skill-${skill.scope}-${skill.name}`;
            return card(id, [
                ui.row({ key: `${id}-head`, w: "full", align: "center", gap: 8 }, [
                    ui.text(`/${skill.name}`, Object.assign({ mono: true }, BODY)),
                    scopeBadge(skill.scope),
                    ui.row({ grow: 1 }, []),
                    ui.button({ key: `${id}-edit`, text: I18n.T("edit"), size: "small", variant: "ghost", disabled: store.busy, onPress: () => openSkill(skill) }),
                    confirmButton(id, () => mutate("POST", "/skill/remove", { scope: skill.scope, name: skill.name }, I18n.T("skillRemoved", { name: skill.name }))),
                ]),
                skill.description ? ui.text(skill.description, MUTED) : null,
            ]);
        });
        return ui.col({ key: "tab-skills", w: "full", gap: 10 }, [
            sectionHead("skills-head", I18n.T("skillsTitle", { count: skills.length }), form.skill ? null : ui.button({ key: "skill-new", text: I18n.T("skillNew"), size: "small", icon: "plus", onPress: () => openSkill(null) })),
            ui.text(I18n.T("skillsDesc"), MUTED),
            form.skill ? skillForm() : null,
        ]
            .concat(rows.length > 0 ? rows : [ui.text(I18n.T("skillsEmpty"), MUTED)])
            .concat(otherSkills(skills)));
    }

    // Skills the server loaded from elsewhere (plugins, other folders): listed, not editable here.
    function otherSkills(own) {
        const names = new Set(own.map((s) => s.name));
        const others = store.allSkills.filter((s) => !names.has(s.name));
        if (others.length === 0) {
            return [];
        }
        return [ui.text(I18n.T("skillsOthers"), Object.assign({}, MUTED, { pt: 6 }))].concat(
            others.map((s) =>
                ui.col({ key: `skill-other-${s.name}`, w: "full", gap: 2, px: 12 }, [
                    ui.text(`/${s.name}`, Object.assign({ mono: true }, BODY)),
                    s.description ? ui.text(s.description, MUTED) : null,
                ])
            )
        );
    }

    // ---- MCP servers ----
    function openServer(server) {
        const config = server ? server.config || {} : {};
        const type = config.type === "remote" ? "remote" : "local";
        form.mcp = server ? { editing: server.name, scope: server.scope, type, base: config } : { editing: null, scope: "global", type: "local", base: {} };
        ed.mcpName.SetText(server ? server.name : "");
        ed.mcpTarget.SetText(type === "remote" ? config.url || "" : joinCommand(Array.isArray(config.command) ? config.command : []));
        ed.mcpPairs.SetText(pairsText(type === "remote" ? config.headers : config.environment));
        redraw();
    }

    // Fills the "Add a server" form from a catalog entry; the user reviews it and saves.
    function openPreset(entry) {
        form.mcp = { editing: null, scope: "global", type: entry.type, base: {}, preset: entry.id };
        ed.mcpName.SetText(entry.name);
        ed.mcpTarget.SetText(entry.target);
        ed.mcpPairs.SetText(entry.pairs);
        redraw();
    }

    function catalogSection(configured) {
        const rows = CATALOG.map((entry) => {
            const added = configured.has(entry.name);
            return ui.row({ key: `cat-${entry.id}`, w: "full", align: "center", gap: 10, px: 12, py: 8 }, [
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                    ui.text(entry.name, BODY),
                    ui.text(I18n.T(entry.desc), MUTED),
                ]),
                added
                    ? ui.badge({ text: I18n.T("catAdded"), variant: "success" })
                    : ui.button({ key: `cat-${entry.id}-add`, text: I18n.T("add"), size: "small", icon: "plus", disabled: store.busy, onPress: () => openPreset(entry) }),
            ]);
        });
        return ui.col({ key: "mcp-catalog", w: "full", gap: 6, pt: 6 }, [
            ui.text(I18n.T("catTitle"), TITLE),
            ui.text(I18n.T("catDesc"), MUTED),
            ui.col({ key: "mcp-catalog-list", w: "full", radius: 8, fill: "bg-weak", border: "border-weak" }, rows),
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
        const name = ed.mcpName.Text().trim();
        const target = ed.mcpTarget.Text().trim();
        const validTarget = f.type === "remote" ? /^https?:\/\/\S+$/.test(target) : splitCommand(target).length > 0;
        const blank = BLANK.test(target) || BLANK.test(ed.mcpPairs.Text());
        const valid = SERVER_NAME.test(name) && validTarget && !blank;
        return card("mcp-form", [
            ui.text(f.editing ? I18n.T("mcpEdit", { name: f.editing }) : I18n.T("mcpNew"), TITLE),
            ui.field({ key: "mcp-name", editor: ed.mcpName, placeholder: I18n.T("mcpNamePlaceholder"), label: I18n.T("mcpName"), w: "full", size: "small", disabled: !!f.editing, invalid: name !== "" && !SERVER_NAME.test(name) }),
            ui.segmented({
                key: "mcp-type",
                value: f.type,
                items: [{ id: "local", label: I18n.T("mcpLocal") }, { id: "remote", label: I18n.T("mcpRemote") }],
                onChange: (ev) => { f.type = ev.value; redraw(); },
            }),
            ui.text(f.type === "remote" ? I18n.T("mcpRemoteHelp") : I18n.T("mcpLocalHelp"), MUTED),
            ui.field({ key: "mcp-target", editor: ed.mcpTarget, mono: true, placeholder: f.type === "remote" ? "https://example.com/mcp" : "npx -y @modelcontextprotocol/server-github", label: f.type === "remote" ? I18n.T("mcpUrl") : I18n.T("mcpCommand"), w: "full", size: "small", invalid: target !== "" && !validTarget }),
            ui.field({ key: "mcp-pairs", editor: ed.mcpPairs, multiline: true, mono: true, placeholder: f.type === "remote" ? "Authorization=Bearer …" : "GITHUB_TOKEN=…", label: f.type === "remote" ? I18n.T("mcpHeaders") : I18n.T("mcpEnv"), w: "full", minH: 64 }),
            ui.text(f.type === "remote" ? I18n.T("mcpHeadersHelp") : I18n.T("mcpEnvHelp"), MUTED),
            blank ? ui.text(I18n.T("catBlank"), Object.assign({}, MUTED, { color: "status-warning" })) : null,
            ui.row({ key: "mcp-form-actions", w: "full", align: "center", gap: 8 }, [
                f.editing ? scopeBadge(f.scope) : scopePicker("mcp-scope", f.scope, (v) => { f.scope = v; redraw(); }),
                ui.row({ grow: 1 }, []),
                ui.button({ key: "mcp-cancel", text: I18n.T("cancel"), size: "small", variant: "ghost", onPress: () => { form.mcp = null; redraw(); } }),
                ui.button({
                    key: "mcp-save",
                    text: I18n.T("save"),
                    size: "small",
                    variant: "primary",
                    disabled: store.busy || !valid,
                    onPress: () => {
                        const body = { scope: f.scope, name, config: serverConfig(f) };
                        form.mcp = null;
                        mutate("PUT", "/mcp", body, I18n.T("mcpSaved", { name }));
                    },
                }),
            ]),
        ]);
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

    function mcpTab() {
        const servers = store.snapshot.servers || [];
        const statuses = new Map(store.statuses.map((s) => [s.name, s]));
        const configured = new Set(servers.map((s) => s.name));
        const rows = servers.map((server) => {
            const id = `mcp-${server.scope}-${server.name}`;
            const config = server.config || {};
            // A server switched off reads as off, whatever its last run left behind.
            const status = config.disabled === true ? { status: "disabled" } : stateOf(statuses.get(server.name));
            const detail = config.type === "remote" ? config.url || "" : joinCommand(Array.isArray(config.command) ? config.command : []);
            return card(id, [
                ui.row({ key: `${id}-head`, w: "full", align: "center", gap: 8 }, [
                    ui.text(server.name, BODY),
                    scopeBadge(server.scope),
                    statusBadge(status),
                    ui.row({ grow: 1 }, []),
                    ui.switch({
                        key: `${id}-enabled`,
                        checked: config.disabled !== true,
                        label: I18n.T("mcpEnabled"),
                        disabled: store.busy,
                        onChange: () => mutate("PUT", "/mcp", { scope: server.scope, name: server.name, config: Object.assign({}, config, { disabled: config.disabled !== true }) }),
                    }),
                    ui.button({ key: `${id}-edit`, text: I18n.T("edit"), size: "small", variant: "ghost", disabled: store.busy, onPress: () => openServer(server) }),
                    confirmButton(id, () => mutate("POST", "/mcp/remove", { scope: server.scope, name: server.name }, I18n.T("mcpRemoved", { name: server.name }))),
                ]),
                ui.text(detail, MONO),
                status && status.status === "needs_auth"
                    ? ui.row({ key: `${id}-auth`, w: "full", align: "center", gap: 8 }, [
                        ui.text(I18n.T("mcpAuthHint"), Object.assign({ grow: 1 }, MUTED)),
                        ui.button({ key: `${id}-signin`, text: I18n.T("mcpSignIn"), size: "small", onPress: () => env.Commands.Run("closecode.accounts.connect") }),
                    ])
                    : null,
                status && status.status === "failed" && status.error ? ui.text(status.error, Object.assign({}, MUTED, { color: "status-danger" })) : null,
            ]);
        });
        const others = store.statuses.filter((s) => !configured.has(s.name));
        return ui.col({ key: "tab-mcp", w: "full", gap: 10 }, [
            sectionHead("mcp-head", I18n.T("mcpTitle", { count: servers.length }), form.mcp ? null : ui.button({ key: "mcp-new", text: I18n.T("mcpNew"), size: "small", icon: "plus", onPress: () => openServer(null) })),
            ui.text(I18n.T("mcpDesc"), MUTED),
            form.mcp ? serverForm() : null,
        ]
            .concat(rows.length > 0 ? rows : [ui.text(I18n.T("mcpEmpty"), MUTED)])
            .concat(others.length > 0 ? [ui.text(I18n.T("mcpOthers"), Object.assign({}, MUTED, { pt: 6 }))] : [])
            .concat(others.map((s) => ui.row({ key: `mcp-other-${s.name}`, w: "full", align: "center", gap: 8, px: 12 }, [ui.text(s.title || s.name, BODY), statusBadge(stateOf(s))])))
            .concat(form.mcp ? [] : [catalogSection(configured)]));
    }

    // ---- Plugins ----
    function pluginsTab() {
        const plugins = store.snapshot.plugins || [];
        const name = ed.plugin.Text().trim();
        const rows = plugins.map((p) => {
            const id = `plugin-${p.scope}-${p.package}`;
            return card(id, [
                ui.row({ key: `${id}-head`, w: "full", align: "center", gap: 8 }, [
                    ui.text(p.package, Object.assign({ mono: true, shrink: true, minW: 0, truncate: true }, BODY)),
                    scopeBadge(p.scope),
                    ui.row({ grow: 1 }, []),
                    confirmButton(id, () => mutate("POST", "/plugin/remove", { scope: p.scope, package: p.package }, I18n.T("pluginRemoved", { name: p.package }))),
                ]),
            ]);
        });
        return ui.col({ key: "tab-plugins", w: "full", gap: 10 }, [
            sectionHead("plugins-head", I18n.T("pluginsTitle", { count: plugins.length })),
            ui.text(I18n.T("pluginsDesc"), MUTED),
            card("plugin-add", [
                ui.field({ key: "plugin-name", editor: ed.plugin, mono: true, placeholder: I18n.T("pluginPlaceholder"), label: I18n.T("pluginName"), w: "full", size: "small", onSubmit: () => add() }),
                ui.row({ key: "plugin-add-actions", w: "full", align: "center", gap: 8 }, [
                    scopePicker("plugin-scope", form.pluginScope, (v) => { form.pluginScope = v; redraw(); }),
                    ui.row({ grow: 1 }, []),
                    ui.button({ key: "plugin-add-btn", text: I18n.T("add"), size: "small", variant: "primary", disabled: store.busy || name === "", onPress: () => add() }),
                ]),
            ]),
        ].concat(rows.length > 0 ? rows : [ui.text(I18n.T("pluginsEmpty"), MUTED)]));

        function add() {
            if (name === "") {
                return;
            }
            const scope = hasProject() ? form.pluginScope : "global";
            ed.plugin.SetText("");
            mutate("PUT", "/plugin", { scope, package: name }, I18n.T("pluginAdded", { name }));
        }
    }

    // ---- Page ----
    function projectPicker() {
        const list = projects();
        if (store.directory && !list.some((p) => p.dir === store.directory)) {
            list.unshift({ dir: store.directory, name: store.directory });
        }
        const options = [{ value: "", label: I18n.T("projectNone") }].concat(list.map((p) => ({ value: p.dir, label: p.name === p.dir ? p.dir : `${p.name} — ${p.dir}` })));
        return ui.row({ key: "project-row", w: "full", align: "center", gap: 8 }, [
            ui.text(I18n.T("projectLabel"), Object.assign({}, BODY, { color: "text-weak" })),
            ui.select({
                key: "project-select",
                label: I18n.T("projectLabel"),
                value: store.directory || "",
                options,
                grow: 1,
                shrink: true,
                minW: 0,
                disabled: store.busy,
                onChange: (ev) => {
                    form.skill = null;
                    form.mcp = null;
                    task.spawn(() => load(ev.value || null));
                },
            }),
        ]);
    }

    function body() {
        const snap = store.snapshot;
        const tabs = ui.tabs({
            key: "personalize-tabs",
            variant: "pill",
            value: store.tab,
            items: [
                { id: "instructions", label: I18n.T("tabInstructions") },
                { id: "skills", label: I18n.T("tabSkills"), badge: snap ? String((snap.skills || []).length) : undefined },
                { id: "mcp", label: I18n.T("tabMcp"), badge: snap ? String((snap.servers || []).length) : undefined },
                { id: "plugins", label: I18n.T("tabPlugins"), badge: snap ? String((snap.plugins || []).length) : undefined },
            ],
            onChange: (ev) => {
                store.tab = ev.value;
                form.confirm = null;
                redraw();
            },
        });
        let content;
        if (!snap) {
            content = store.error && !store.loading
                ? ui.col({ key: "load-failed", w: "full", gap: 8 }, [
                    ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign({}, MUTED, { color: "status-danger" })),
                    ui.button({ key: "load-retry", text: I18n.T("retry"), size: "small", onPress: () => task.spawn(() => load(store.directory)) }),
                ])
                : ui.text(I18n.T("loading"), MUTED);
        } else if (store.tab === "skills") {
            content = skillsTab();
        } else if (store.tab === "mcp") {
            content = mcpTab();
        } else if (store.tab === "plugins") {
            content = pluginsTab();
        } else {
            content = instructionsTab();
        }
        return ui.col({ key: "personalize-page", w: "full", gap: 14 }, [
            projectPicker(),
            snap && !snap.editable ? ui.text(I18n.T("readOnly"), Object.assign({}, MUTED, { color: "status-warning" })) : null,
            store.error && snap ? ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign({}, MUTED, { color: "status-danger" })) : null,
            tabs,
            content,
        ]);
    }

    ctx.AddSettingsPage({
        id: "personalize",
        icon: "sliders",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            { id: "personalize-instructions", title: I18n.T("tabInstructions"), keywords: "instructions agents.md claude.md memory mémoire consignes" },
            { id: "personalize-skills", title: I18n.T("tabSkills"), keywords: "skills compétences slash" },
            { id: "personalize-mcp", title: I18n.T("tabMcp"), keywords: "mcp server serveur connecteur connector tools outils" },
            { id: "personalize-plugins", title: I18n.T("tabPlugins"), keywords: "plugins npm extensions" },
        ],
        render: (view) => {
            ensureLoaded();
            return view.Memo("personalize-page", `${changed.Version()}:${versions()}:${I18n.Locale().id}`, () => body());
        },
    });
};
