// CloseCode (see FORK.md): the "Agents" tab of Settings › Personalization and of a project's Personalization tab. An
// agent is a specialist: a brief, a model, what it may do and which skills it knows. The server keeps each one in an
// agents/<id>.md file, so what someone wrote there by hand stays, including the rules this page doesn't show.

const ui = require("@opencode/ui");

const NAME = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", truncate: true, shrink: true, minW: 0 });
const DEFAULT = "default";
const LEVELS = Object.freeze([
    { value: DEFAULT, label: "agentLevelDefault" },
    { value: "allow", label: "agentLevelAllow" },
    { value: "ask", label: "agentLevelAsk" },
    { value: "deny", label: "agentLevelDeny" },
]);
// What the page lets you allow or forbid, and the actions each covers.
const RIGHTS = Object.freeze([
    { id: "edit", label: "agentRightEdit", actions: ["edit"] },
    { id: "shell", label: "agentRightShell", actions: ["shell"] },
    { id: "web", label: "agentRightWeb", actions: ["webfetch", "websearch"] },
    // Each application is approved on its own, whatever an agent's file says: only a refusal means something here.
    { id: "computer", label: "agentRightComputer", actions: ["computer"], levels: [DEFAULT, "deny"], help: "agentRightComputerHelp" },
    { id: "subagent", label: "agentRightSubagent", actions: ["subagent"] },
]);
// The built-in agents in the app's language: the server only describes them in English.
const BUILTIN = Object.freeze({
    build: "agentDescBuild",
    plan: "agentDescPlan",
    general: "agentDescGeneral",
    explore: "agentDescExplore",
});

const whole = (rule, action) => rule.action === action && rule.resource === "*";

// What the rules say of an action as a whole: the last one wins, as on the server.
function level(rules, actions) {
    const found = rules.filter((rule) => whole(rule, actions[0]) || whole(rule, "*")).pop();
    return found ? found.effect : DEFAULT;
}

// Sets it in place, so finer rules written by hand (`git push*`, one folder) still come after it and still win.
function withLevel(rules, actions, value) {
    let out = rules;
    for (const action of actions) {
        const at = out.map((rule) => whole(rule, action)).lastIndexOf(true);
        const everything = out.map((rule) => whole(rule, "*")).lastIndexOf(true);
        const rest = out.filter((rule) => !whole(rule, action));
        if (value === DEFAULT) {
            out = rest;
            continue;
        }
        const wanted = Math.max(at, everything + 1);
        const position = out.slice(0, wanted).filter((rule) => !whole(rule, action)).length;
        out = rest.slice(0, position).concat([{ action, resource: "*", effect: value }], rest.slice(position));
    }
    return out;
}

// The skills an agent is limited to, or null when it knows them all.
function chosenSkills(rules) {
    const own = rules.filter((rule) => rule.action === "skill");
    const closed = own.map((rule) => rule.resource === "*" && rule.effect === "deny").lastIndexOf(true);
    return closed === -1 ? null : own.slice(closed + 1).filter((rule) => rule.effect === "allow").map((rule) => rule.resource);
}

function withSkills(rules, chosen) {
    const rest = rules.filter((rule) => rule.action !== "skill");
    return chosen === null
        ? rest
        : rest.concat([{ action: "skill", resource: "*", effect: "deny" }], chosen.map((id) => ({ action: "skill", resource: id, effect: "allow" })));
}

module.exports = function install(env, kit) {
    const { ctx, I18n, store, mutate, redraw } = env;
    const { TITLE, MUTED, card, ruled, sectionHead, confirmButton, form } = kit;
    const models = require("./models")(I18n);
    const accounts = require("./agent-accounts")(env, Object.assign({ setting, models }, kit));
    const ed = {
        name: ctx.CreateEditor(""),
        description: ctx.CreateEditor(""),
        brief: ctx.CreateEditor(""),
    };

    function open(agent) {
        form.agent = agent
            ? { id: agent.id, title: agent.name, scope: agent.scope, mode: agent.mode, model: agent.model, disabled: agent.disabled, replaces: agent.replaces, rules: agent.permissions, team: agent.team || [], accounts: accounts.of(agent.scope, agent.id) }
            : { scope: kit.scope(), mode: "all", model: null, disabled: false, replaces: false, rules: [], team: [], accounts: null };
        ed.name.SetText(agent ? agent.name : "");
        ed.description.SetText(agent ? agent.description : "");
        ed.brief.SetText(agent ? agent.brief : "");
        redraw();
    }

    function save(agent, done, after) {
        mutate("PUT", "/agent", agent, done, after);
    }

    function modelMenu(f) {
        // The file names the model and its reasoning level as `<provider>/<model>#<level>`.
        const [chosen, level] = f.model === null ? [DEFAULT] : f.model.split("#");
        const provider = (id) => { const entry = store.rotation && store.rotation.entries.find((item) => item.integrationID === id); return entry ? entry.provider : id; };
        const idOf = (model) => `${model.providerID}/${model.id}`;
        const options = [{ value: DEFAULT, label: I18n.T("agentModelDefault") }].concat(
            store.models.map((model) => ({ value: idOf(model), label: `${models.label(model.name)} · ${provider(model.providerID)}` })),
        );
        // A model that isn't connected now stays as the file has it.
        if (!options.some((option) => option.value === chosen)) {
            options.push({ value: chosen, label: chosen });
        }
        const used = store.models.find((model) => idOf(model) === chosen);
        return ui.row({ align: "center", gap: 8, shrink: true, minW: 0 }, [
            ui.select({ key: "agent-model", label: I18n.T("agentModel"), value: chosen, options, shrink: true, minW: 0, maxW: 320, disabled: store.busy, onChange: (ev) => { if (ev.value !== chosen) { f.model = ev.value === DEFAULT ? null : ev.value; redraw(); } } }),
            models.levels("agent-reasoning", used && used.variants && used.variants.map((variant) => variant.id), level, store.busy, (variant) => { f.model = variant ? `${chosen}#${variant}` : chosen; redraw(); }),
        ]);
    }

    function setting(key, label, control, help) {
        return ui.row({ key, w: "full", align: "center", gap: 12, px: 12, py: 8 }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [ui.text(label, NAME), help ? ui.text(help, MUTED) : null]),
            control,
        ]);
    }

    function rightRow(f, right) {
        const label = I18n.T(right.label, { name: right.name });
        const options = LEVELS.filter((item) => !right.levels || right.levels.includes(item.value));
        const value = level(f.rules, right.actions);
        return setting(`agent-right-${right.id}`, label, ui.select({
            key: `agent-right-${right.id}-select`,
            label,
            value: options.some((item) => item.value === value) ? value : DEFAULT,
            options: options.map((item) => ({ value: item.value, label: I18n.T(item.label) })),
            disabled: store.busy,
            onChange: (ev) => { f.rules = withLevel(f.rules, right.actions, ev.value); redraw(); },
        }), right.help ? I18n.T(right.help) : null);
    }

    function skillsPart(f) {
        const chosen = chosenSkills(f.rules);
        const known = store.allSkills.map((skill) => ({ id: skill.id || skill.name, description: skill.description || "" }));
        // A chosen skill that isn't loaded here (another project's, one removed since) can still be unticked.
        const missing = (chosen || []).filter((id) => !known.some((skill) => skill.id === id)).map((id) => ({ id, description: "" }));
        const rows = [
            setting("agent-skills-all", I18n.T("agentSkillsAll"), ui.switch({
                key: "agent-skills-all-switch",
                checked: chosen === null,
                label: I18n.T("agentSkillsAll"),
                disabled: store.busy,
                onChange: () => { f.rules = withSkills(f.rules, chosen === null ? [] : null); redraw(); },
            }), I18n.T("agentSkillsAllDesc")),
        ];
        if (chosen !== null) {
            rows.push(ui.col({ key: "agent-skills-list", w: "full", gap: 8, px: 12, py: 10 }, known.concat(missing).map((skill) => ui.checkbox({
                key: `agent-skill-${skill.id}`,
                text: `@${skill.id}`,
                checked: chosen.includes(skill.id),
                surface: "layer-1",
                disabled: store.busy,
                onChange: (ev) => { f.rules = withSkills(f.rules, ev.checked ? chosen.concat([skill.id]) : chosen.filter((id) => id !== skill.id)); redraw(); },
            }))));
        }
        return part("agent-skills", I18n.T("agentSkills"), I18n.T("agentSkillsDesc"), rows);
    }

    // The agents it leads: choosing it in a conversation then puts the whole team to work.
    function teamPart(f) {
        // A delegated task has one agent, and one kept for conversations is not handed any.
        if (f.mode === "subagent") {
            return null;
        }
        // The user's own come first: the built-in ones are the least specialized.
        const mine = new Set((store.snapshot.agents || []).map((agent) => agent.id));
        const known = store.agents.filter((agent) => !agent.hidden && agent.mode !== "primary" && agent.id !== f.id)
            .sort((a, b) => Number(mine.has(b.id)) - Number(mine.has(a.id)));
        const missing = f.team.filter((id) => !known.some((agent) => agent.id === id)).map((id) => ({ id, name: id }));
        const all = known.concat(missing);
        return part("agent-team", I18n.T("agentTeam"), I18n.T("agentTeamDesc"), [
            ui.col({ key: "agent-team-list", w: "full", gap: 8, px: 12, py: 10 }, all.map((agent) => ui.checkbox({
                key: `agent-team-${agent.id}`,
                text: agent.name || agent.id,
                checked: f.team.includes(agent.id),
                surface: "layer-1",
                disabled: store.busy,
                onChange: (ev) => { f.team = ev.checked ? f.team.concat([agent.id]) : f.team.filter((id) => id !== agent.id); redraw(); },
            }))),
        ]);
    }

    // A field under its name, which stays readable once the field is filled.
    function labelled(key, label, field, help) {
        return ui.col({ key, w: "full", gap: 6, pt: 4 }, [ui.text(label, NAME), field, help ? ui.text(help, MUTED) : null]);
    }

    function part(key, title, description, rows) {
        return ui.col({ key, w: "full", gap: 6, pt: 6 }, [
            ui.text(title, TITLE),
            description ? ui.text(description, MUTED) : null,
            ui.col({ key: `${key}-list`, w: "full", radius: 8, border: "border-weak" }, ruled(rows)),
        ]);
    }

    function agentForm() {
        const f = form.agent;
        const name = ed.name.Text().trim();
        const same = (agent) => agent.scope === f.scope && agent.id !== f.id && agent.name.toLowerCase() === name.toLowerCase();
        const taken = name !== "" && (store.snapshot.agents || []).some(same);
        const description = ed.description.Text().trim();
        // Without a description, no other agent can tell when to hand it a task.
        const described = f.mode === "primary" || description !== "";
        const valid = name !== "" && !taken && described && ed.brief.Text().trim() !== "";
        // An action's namespace is its server's name, as the server writes it (`tool/mcp.ts`).
        const servers = store.statuses.map((server) => ({ name: server.title || server.name, action: `${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}_*` }));
        return card("agent-form", [
            ui.text(f.id ? I18n.T("agentEdit", { name: f.title }) : I18n.T("agentNew"), TITLE),
            labelled("agent-name-row", I18n.T("agentName"), ui.field({ key: "agent-name", editor: ed.name, placeholder: I18n.T("agentNamePlaceholder"), label: I18n.T("agentName"), w: "full", size: "small", invalid: taken })),
            taken ? ui.text(I18n.T("agentNameTaken"), Object.assign({}, MUTED, { color: "status-danger" })) : null,
            labelled("agent-description-row", I18n.T("agentDesc"), ui.field({ key: "agent-description", editor: ed.description, placeholder: I18n.T("agentDescPlaceholder"), label: I18n.T("agentDesc"), w: "full", size: "small" }), I18n.T("agentDescHelp")),
            labelled("agent-brief-row", I18n.T("agentBrief"), ui.field({ key: "agent-brief", editor: ed.brief, multiline: true, placeholder: I18n.T("agentBriefPlaceholder"), label: I18n.T("agentBrief"), w: "full", minH: 200 }), I18n.T(f.replaces ? "agentBriefReplaces" : "agentBriefHelp")),
            part("agent-accounts", I18n.T("agentAccountsTitle"), I18n.T("agentAccountsDesc"), accounts.rows(f, setting("agent-model-row", I18n.T("agentModel"), modelMenu(f)))),
            teamPart(f),
            part("agent-use", I18n.T("agentUse"), null, [
                setting("agent-mode-row", I18n.T("agentMode"), ui.select({
                    key: "agent-mode",
                    label: I18n.T("agentMode"),
                    value: f.mode,
                    options: ["all", "primary", "subagent"].map((mode) => ({ value: mode, label: I18n.T(`agentMode_${mode}`) })),
                    disabled: store.busy,
                    onChange: (ev) => { f.mode = ev.value; redraw(); },
                })),
            ]),
            part("agent-rights", I18n.T("agentRights"), I18n.T("agentRightsDesc"), RIGHTS.map((right) => rightRow(f, right))
                .concat(servers.map((server) => rightRow(f, { id: `mcp-${server.action}`, label: "agentRightMcp", name: server.name, actions: [server.action] })))),
            skillsPart(f),
            ui.row({ key: "agent-form-actions", w: "full", align: "center", justify: "end", gap: 8, pt: 4 }, [
                ui.button({ key: "agent-cancel", text: I18n.T("cancel"), size: "small", variant: "ghost", onPress: () => { form.agent = null; redraw(); } }),
                ui.button({
                    key: "agent-save",
                    text: I18n.T("save"),
                    size: "small",
                    variant: "primary",
                    disabled: store.busy || !valid,
                    onPress: () => {
                        const list = f.accounts;
                        // The file names the first model too, for a computer without these accounts.
                        const body = { scope: f.scope, name, description, brief: ed.brief.Text(), mode: f.mode, model: list ? accounts.first(list) : f.model, disabled: f.disabled, permissions: f.rules, team: f.team };
                        form.agent = null;
                        save(f.id ? Object.assign({ id: f.id }, body) : body, I18n.T("agentSaved", { name }), () => {
                            // The server names a new agent.
                            const saved = (store.snapshot.agents || []).find((agent) => agent.scope === f.scope && (f.id ? agent.id === f.id : agent.name === name));
                            return saved ? accounts.save(saved.scope, saved.id, list) : undefined;
                        });
                    },
                }),
            ]),
        ]);
    }

    function ownRow(agent) {
        const id = `agent-${agent.scope}-${agent.id}`;
        const own = accounts.of(agent.scope, agent.id);
        const input = { scope: agent.scope, id: agent.id, name: agent.name, description: agent.description, brief: agent.brief, mode: agent.mode, model: agent.model, permissions: agent.permissions };
        return ui.row({ key: id, w: "full", align: "center", gap: 12, px: 12, py: 9 }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                ui.row({ key: `${id}-head`, w: "full", align: "center", gap: 8 }, [
                    ui.text(agent.name, NAME),
                    agent.mode === "all" ? null : ui.badge({ text: I18n.T(`agentMode_${agent.mode}`), variant: "subtle" }),
                    (agent.team || []).length === 0 ? null : ui.badge({ key: `${id}-team`, text: I18n.T("agentTeamBadge", { count: agent.team.length }), variant: "subtle" }),
                    own === null ? null : ui.badge({ key: `${id}-accounts`, text: I18n.T(own.length === 1 ? "agentAccountsBadgeOne" : "agentAccountsBadge", { count: own.length }), variant: "subtle" }),
                ]),
                ui.text(agent.description || I18n.T("noDescription"), Object.assign({}, MUTED, { maxLines: 2 })),
            ]),
            ui.switch({ key: `${id}-enabled`, checked: !agent.disabled, label: I18n.T("agentEnabled"), disabled: store.busy, onChange: () => save(Object.assign({ disabled: !agent.disabled }, input)) }),
            ui.button({ key: `${id}-edit`, text: I18n.T("edit"), size: "small", variant: "ghost", disabled: store.busy, onPress: () => open(agent) }),
            confirmButton(id, () => mutate("POST", "/agent/remove", { scope: agent.scope, id: agent.id }, I18n.T("agentRemoved", { name: agent.name }), () => accounts.save(agent.scope, agent.id, null))),
        ]);
    }

    function list(key, rows) {
        return ui.col({ key, w: "full", radius: 8, fill: "surface-1", border: "border-weak" }, ruled(rows));
    }

    function tab() {
        const project = kit.scope() === "project";
        const all = store.snapshot.agents || [];
        const own = all.filter((agent) => agent.scope === kit.scope());
        const mine = new Set(all.map((agent) => agent.id));
        const others = project ? [] : store.agents.filter((agent) => !agent.hidden && !mine.has(agent.id));
        return ui.col({ key: "tab-agents", w: "full", gap: 24 }, [
            ui.col({ key: "agents-own", w: "full", gap: 8 }, [
                sectionHead("agents-head", `${I18n.T(project ? "agentsProject" : "agentsOwn")} (${own.length})`, form.agent ? null : ui.button({ key: "agent-new", text: I18n.T("agentNew"), size: "small", icon: "plus", onPress: () => open(null) })),
                ui.text(I18n.T(project ? "agentsProjectDesc" : "agentsDesc"), MUTED),
                form.agent ? agentForm() : null,
                own.length > 0 ? list("agents-list", own.map(ownRow)) : form.agent ? null : card("agents-empty", [ui.text(I18n.T(project ? "agentsProjectEmpty" : "agentsEmpty"), MUTED)]),
            ]),
            others.length === 0 ? null : ui.col({ key: "agents-others", w: "full", gap: 8 }, [
                sectionHead("agents-others-head", `${I18n.T("agentsOthers")} (${others.length})`),
                ui.text(I18n.T("agentsOthersDesc"), MUTED),
                list("agents-others-list", others.map((agent) => ui.col({ key: `agent-other-${agent.id}`, w: "full", gap: 2, px: 12, py: 9 }, [
                    ui.text(agent.name || agent.id, NAME),
                    ui.text(BUILTIN[agent.id] ? I18n.T(BUILTIN[agent.id]) : agent.description || I18n.T("noDescription"), Object.assign({}, MUTED, { maxLines: 2 })),
                ]))),
            ]),
            project ? kit.sharedHint("agentsSharedHint", "agents") : null,
        ]);
    }

    return { tab, version: () => Object.values(ed).map((e) => e.Version()).join(".") };
};
