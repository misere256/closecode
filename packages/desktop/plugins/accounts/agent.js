// Fork (see FORK.md): Settings › Agent. Instructions, MCP servers and skills belong to the app
// and to each project, never to an account, so every account a session uses gets the same ones.
// This page says where each lives; the host's own pages edit them.

const ui = require("@opencode/ui");

const MUTED = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", w: "full", wrap: true });
const CODE = Object.freeze({ size: 12, lineHeight: 16, color: "text-strong", mono: true, selectable: true, w: "full", wrap: true });

module.exports = function install(env) {
    const { ctx, I18n } = env;
    const rows = [
        { id: "agent-instructions", title: "instructionsTitle", body: "instructionsBody", where: "~/.config/opencode/AGENTS.md · <project>/AGENTS.md" },
        { id: "agent-mcp", title: "mcpTitle", body: "mcpBody", where: "~/.config/opencode/opencode.json · <project>/opencode.json" },
        { id: "agent-skills", title: "skillsTitle", body: "skillsBody", where: "~/.config/opencode/skills/ · <project>/.opencode/skills/" },
    ];
    ctx.AddSettingsPage({
        id: "agent",
        icon: "sliders",
        title: I18n.T("agentTitle"),
        description: I18n.T("agentDescription"),
        entries: rows.map((r) => ({ id: r.id, title: I18n.T(r.title), keywords: "agent instructions agents.md mcp skills compte account" })),
        render: (view) =>
            view.Memo("agent-page", I18n.Locale().id, () =>
                ui.col({ key: "agent-page", w: "full", gap: 16 }, [
                    ui.text(I18n.T("agentIntro"), MUTED),
                    ui.settingsList({ key: "agent-list" }, rows.map((r) =>
                        ui.settingsRow({ id: r.id, title: I18n.T(r.title), description: I18n.T(r.body) }, null)
                    )),
                    ui.col({ key: "agent-where", w: "full", gap: 6 }, [ui.text(I18n.T("agentWhere"), MUTED)].concat(
                        rows.map((r) => ui.text(r.where, Object.assign({ key: `${r.id}-where` }, CODE)))
                    )),
                ])
            ),
    });
};
