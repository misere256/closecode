// CloseCode (see FORK.md): the "Skills and commands" tab of Settings › Personalization and of a project's
// Personalization tab. Everything a conversation can call, one section per kind and one line per entry: the user's
// skills (editable), the agent's `/` commands (`/api/command`: OpenCode's, the fork's and the user's own), the app's
// `/` commands (`Commands.Slash()`), then the skills loaded from elsewhere. Nothing here is a fixed list of names.

const ui = require("@opencode/ui");

const NAME = Object.freeze({ size: 13, lineHeight: 18, color: "text-chrome", mono: true, w: 184, truncate: true });
const DETAIL = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-muted", grow: 1, shrink: true, minW: 0, wrap: true, maxLines: 2 });
const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// What the built-in entries do, in the app's language: the server only describes them in English.
const COMMANDS = Object.freeze({
    init: "cmdDescInit",
    review: "cmdDescReview",
    "security-review": "cmdDescSecurityReview",
    "merge-worktree": "cmdDescMergeWorktree",
    goal: "cmdDescGoal",
    automation: "cmdDescAutomation",
});
const SKILLS = Object.freeze({
    opencode: "skillDescOpencode",
    report: "skillDescReport",
    browser: "skillDescBrowser",
    "codemode-agents": "skillDescCodemode",
});

function normalized(path) {
    return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

module.exports = function install(env, kit) {
    const { ctx, I18n, store, Commands, Layout, mutate, redraw } = env;
    const { form } = kit;
    const ed = {
        skillName: ctx.CreateEditor(""),
        skillDesc: ctx.CreateEditor(""),
        skillBody: ctx.CreateEditor(""),
        find: ctx.CreateEditor(""),
    };
    // As the app's own searches: Escape empties it, then leaves it.
    ed.find.KeyPressed.Connect(() => {
        if (ed.find.Text() === "") {
            ed.find.Blur();
            return;
        }
        ed.find.SetText("");
    });

    function open(skill) {
        form.skill = skill ? { editing: skill.name } : { editing: null };
        ed.skillName.SetText(skill ? skill.name : "");
        ed.skillDesc.SetText(skill ? skill.description : "");
        ed.skillBody.SetText(skill ? skill.body : "");
        redraw();
        kit.focus(skill ? ed.skillDesc : ed.skillName);
    }

    function skillForm() {
        const f = form.skill;
        const name = ed.skillName.Text().trim();
        const valid = SKILL_NAME.test(name) && ed.skillDesc.Text().trim() !== "" && ed.skillBody.Text().trim() !== "";
        return kit.formSection("skill-form", f.editing ? I18n.T("skillEdit", { name: f.editing }) : I18n.T("skillNew"), [
            kit.labelled("skill-name", I18n.T("skillName"), kit.input("skill-name", ed.skillName, I18n.T("skillName"), { placeholder: I18n.T("skillNamePlaceholder"), disabled: !!f.editing, invalid: name !== "" && !SKILL_NAME.test(name) }), I18n.T("skillNameHelp")),
            kit.labelled("skill-desc", I18n.T("skillDesc"), kit.input("skill-desc", ed.skillDesc, I18n.T("skillDesc"), { placeholder: I18n.T("skillDescPlaceholder") })),
            kit.labelled("skill-body", I18n.T("skillBody"), kit.input("skill-body", ed.skillBody, I18n.T("skillBody"), { multiline: true, placeholder: I18n.T("skillBodyPlaceholder"), minH: 180 })),
        ], kit.formActions("skill", valid, () => { form.skill = null; redraw(); }, () => {
            const body = { scope: kit.scope(), name, description: ed.skillDesc.Text().trim(), body: ed.skillBody.Text() };
            form.skill = null;
            mutate("PUT", "/skill", body, I18n.T("skillSaved", { name }));
        }));
    }

    // One entry: its name in its own column, then at most two lines saying what it does.
    function line(key, name, detail, actions) {
        return kit.row(key, [ui.text(name, NAME), ui.text(detail || I18n.T("noDescription"), DETAIL), actions]);
    }

    // A section of entries matching the search: its title and count, what they are, and the entries in one card.
    function section(key, title, description, entries, options) {
        const words = ed.find.Text().trim().toLowerCase();
        const shown = words === "" ? entries : entries.filter((e) => `${e.name} ${e.detail}`.toLowerCase().includes(words));
        const empty = options && options.empty;
        if (shown.length === 0 && (words !== "" || !empty)) {
            return null;
        }
        return kit.section(key, { title, count: shown.length, description, action: options && options.action }, [
            shown.length > 0 ? kit.list(`${key}-list`, shown.map((e) => line(e.key, e.name, e.detail, e.actions))) : kit.empty(`${key}-empty`, empty),
        ]);
    }

    function ownEntries(own) {
        return own.map((skill) => {
            const id = `skill-${skill.scope}-${skill.name}`;
            return {
                key: id,
                name: `@${skill.name}`,
                detail: skill.description,
                actions: kit.entryActions(id, () => open(skill), () => mutate("POST", "/skill/remove", { scope: skill.scope, name: skill.name }, I18n.T("skillRemoved", { name: skill.name }))),
            };
        });
    }

    function commandEntries(commands) {
        return commands.map((c) => ({
            key: `command-${c.name}`,
            name: `/${c.name}`,
            detail: COMMANDS[c.name] ? I18n.T(COMMANDS[c.name]) : c.description || "",
        }));
    }

    function skillEntries(skills) {
        return skills.map((s) => {
            const id = s.id || s.name;
            return { key: `skill-other-${id}`, name: `@${id}`, detail: SKILLS[id] ? I18n.T(SKILLS[id]) : s.description || "" };
        });
    }

    function tab() {
        if (form.skill) {
            return skillForm();
        }
        const project = kit.scope() === "project";
        const own = (store.snapshot.skills || []).filter((s) => s.scope === kit.scope());
        const names = new Set((store.snapshot.skills || []).map((s) => s.name));
        const root = store.snapshot.project ? `${normalized(store.snapshot.project)}/` : null;
        const inProject = (s) => root !== null && typeof s.path === "string" && normalized(s.path).startsWith(root);
        const others = store.allSkills.filter((s) => !names.has(s.id || s.name) && !names.has(s.name) && inProject(s) === project);
        const shared = new Set(store.sharedCommands.map((c) => c.name));
        const commands = project ? store.commands.filter((c) => !shared.has(c.name)) : store.commands;
        const serverNames = new Set(store.commands.map((c) => c.name));
        const app = project ? [] : Commands.Slash().filter((c) => !serverNames.has(c.name));
        const sections = [
            section("skills-own", I18n.T(project ? "skillsProject" : "skillsOwn"), I18n.T(project ? "skillsProjectDesc" : "skillsDesc"), ownEntries(own), {
                action: kit.addButton("skill-new", I18n.T("skillNew"), () => open(null)),
                empty: I18n.T(project ? "skillsProjectEmpty" : "skillsEmpty"),
            }),
            section("commands-agent", I18n.T(project ? "commandsProject" : "commandsAgent"), I18n.T(project ? "commandsProjectDesc" : "commandsAgentDesc"), commandEntries(commands)),
            section("skills-others", I18n.T(project ? "skillsProjectOthers" : "skillsOthers"), I18n.T(project ? "skillsProjectOthersDesc" : "skillsOthersDesc"), skillEntries(others)),
            section("commands-app", I18n.T("commandsApp"), I18n.T("commandsAppDesc"), app.map((c) => ({ key: `app-${c.name}`, name: `/${c.name}`, detail: c.description || c.title }))),
        ].filter(Boolean);
        return ui.col({ key: "tab-skills", w: "full", gap: 32 }, [project ? null : kit.search("skills-find", ed.find, I18n.T("skillsFind"))]
            .concat(sections.length > 0 ? sections : [kit.noResults("skills-none", ed.find.Text().trim())])
            .concat(project ? [kit.shared("skillsSharedHint", "skills")] : []));
    }

    return { tab, version: () => Object.values(ed).map((e) => e.Version()).join("."), reset: () => { ed.find.SetText(""); } };
};
