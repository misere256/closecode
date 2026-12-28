// CloseCode (see FORK.md): agents working together, as a pill above the composer of the conversation they work for. The
// server's team plugin runs the team and serves it over its RPC (`opencode.team`): `get` reads it from the lead's
// session or any member's, `changed` keeps it current, `stop` and `dissolve` are the two actions. Members are sessions
// of their own, a click away.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const HEAD = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", tracking: 0.05 });
const NAME = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", truncate: true, shrink: true, minW: 0 });
const DETAIL = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0 });
const NOTE = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", w: "full", wrap: true });
// Messages shown, the latest ones.
const MESSAGES = 5;
// Agents load little by little after a folder opens, so a team may only be known a moment later.
const SETTLE_MS = 400;

const TASK = Object.freeze({
    waiting: { icon: "clock", color: "icon-weak", text: "taskWaiting" },
    running: { icon: "dot-grid", color: "text-interactive", text: "taskRunning" },
    done: { icon: "circle-check", color: "status-success", text: "taskDone" },
    failed: { icon: "warning", color: "status-warning", text: "taskFailed" },
    cancelled: { icon: "circle-ban-sign", color: "icon-weak", text: "taskCancelled" },
});

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Servers = ctx.GetService("Servers");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const Popover = ctx.GetService("Popover");
    const changed = ctx.CreateSignal();
    // The team each conversation belongs to, by server and session: the lead's, and every member's.
    const teams = new Map();
    let busy = false;
    let timer = null;
    let disposed = false;
    ctx.Disposing.Connect(() => {
        disposed = true;
        if (timer != null) {
            task.cancel(timer);
        }
    });

    function server() {
        return Servers.Current() || "";
    }

    const keyOf = (srv, sessionId) => `${srv}\n${sessionId}`;

    function put(srv, sessionId, team) {
        for (const [key, known] of [...teams]) {
            if (known.sessionID === (team ? team.sessionID : sessionId) && key.startsWith(`${srv}\n`)) {
                teams.delete(key);
            }
        }
        if (team) {
            for (const member of team.members) {
                if (member.sessionID) {
                    teams.set(keyOf(srv, member.sessionID), team);
                }
            }
        }
        changed.Fire();
    }

    function call(method, session) {
        return Server.RequestAsync("POST", `/api/rpc/opencode.team/${method}?location%5Bdirectory%5D=${Server.EncodeUri(session.directory)}`, { input: { sessionID: session.id } });
    }

    // `undefined` when the server could not say: what is shown then stays.
    function answer(res) {
        const body = res && res.ok && res.json && typeof res.json === "object" ? res.json : null;
        const holder = body && !("output" in body) && body.data && typeof body.data === "object" ? body.data : body;
        return holder && "output" in holder ? holder.output : undefined;
    }

    function read() {
        const session = Sessions.Routed();
        if (!session || session.id === "") {
            return;
        }
        const srv = server();
        task.spawn(async () => {
            const team = answer(await call("get", session));
            if (!disposed && team !== undefined) {
                put(srv, session.id, team);
            }
        });
    }

    function readSoon() {
        if (timer != null) {
            task.cancel(timer);
        }
        timer = task.delay(SETTLE_MS, () => {
            timer = null;
            read();
        });
    }

    function run(method, props) {
        if (busy) {
            return;
        }
        busy = true;
        changed.Fire();
        const srv = server();
        task.spawn(async () => {
            const res = await call(method, { id: props.sessionId, directory: props.directory });
            busy = false;
            if (disposed) {
                return;
            }
            const team = answer(res);
            if (team === undefined) {
                Toast.Error(I18n.T("failed"), (res && res.error) || "");
                changed.Fire();
                return;
            }
            put(srv, props.sessionId, team);
        });
    }

    Sessions.RoutedChanged.Connect(read);
    Server.Connected.Connect((up) => {
        if (up) {
            read();
        }
    });
    // Another agent in charge, another team in its file, or agents that finished loading.
    for (const event of ["agent.updated", "session.agent.selected"]) {
        Server.OnEvent(event).Connect(readSoon);
    }
    Server.OnEvent("rpc.opencode.team.changed").Connect((event) => {
        const data = event.data && event.data.sessionID === undefined ? event.data.data : event.data;
        if (data && typeof data.sessionID === "string") {
            put(typeof event.serverId === "string" ? event.serverId : server(), data.sessionID, data.team);
        }
    });
    read();

    function memberRow(team, member, props) {
        const current = team.tasks.find((item) => item.to === member.id && item.status === "running");
        const here = member.sessionID === props.sessionId;
        const opens = member.sessionID != null && !here;
        const detail = member.lead
            ? I18n.T(member.status === "working" ? "working" : "lead")
            : member.sessionID == null
                ? I18n.T("notStarted")
                : member.status === "waiting" ? I18n.T("waiting") : current ? current.title : I18n.T(member.status);
        return ui.row({
            key: `team-member-${member.id}`,
            w: "full",
            align: "center",
            gap: 8,
            px: 8,
            py: 5,
            radius: 6,
            role: opens ? "button" : undefined,
            label: opens ? I18n.T("openMember", { name: member.name }) : undefined,
            focusable: opens,
            hover: opens ? "surface-hover" : undefined,
            onPress: opens
                ? () => {
                    Popover.Close();
                    Tabs.Open({ sessionId: member.sessionID });
                }
                : undefined,
        }, [
            ui.icon(member.status === "working" ? "dot-grid" : member.status === "waiting" ? "clock" : "team", {
                size: 14,
                color: member.status === "working" ? "text-interactive" : "icon-weak",
            }),
            ui.col({ grow: 1, shrink: true, minW: 0 }, [
                ui.text(member.name, NAME),
                ui.text(detail, DETAIL),
            ]),
            opens ? ui.icon("chevron-right", { size: 12, color: "icon-weak" }) : null,
        ]);
    }

    function taskRow(team, item) {
        const look = TASK[item.status];
        const owner = team.members.find((member) => member.id === item.to);
        const needs = item.after.filter((id) => team.tasks.some((other) => other.id === id && other.status !== "done"));
        const titles = needs.map((id) => team.tasks.find((other) => other.id === id).title);
        const state = item.status === "waiting" && titles.length === 0 ? null : I18n.T(look.text, { tasks: titles.join(", ") });
        const detail = [owner ? owner.name : item.to, state].filter(Boolean).join(" · ");
        const why = item.status === "failed" || item.status === "cancelled" ? item.summary : null;
        return ui.row({ key: `team-task-${item.id}`, w: "full", gap: 8, px: 8, py: 4 }, [
            ui.col({ pt: 2 }, [ui.icon(look.icon, { size: 14, color: look.color })]),
            ui.col({ grow: 1, shrink: true, minW: 0 }, [
                ui.text(item.title, NAME),
                ui.text(detail, DETAIL),
                why ? ui.text(why, Object.assign({}, NOTE, { maxLines: 2 })) : null,
            ]),
        ]);
    }

    function messageRow(team, message, index) {
        const name = (id) => (team.members.find((member) => member.id === id) || { name: id }).name;
        return ui.col({ key: `team-message-${index}`, w: "full", px: 8, py: 3 }, [
            ui.text(`${name(message.from)} → ${name(message.to)}`, Object.assign({}, DETAIL, { color: "text-strong" })),
            ui.text(message.text, Object.assign({}, NOTE, { maxLines: 3, dir: "auto" })),
        ]);
    }

    function section(key, title, rows) {
        return ui.col({ key, w: "full", gap: 2 }, [ui.text(title, Object.assign({ px: 8 }, HEAD)), ...rows]);
    }

    ctx.AddComposerPill({
        id: "team",
        order: 10,
        show(props) {
            changed.Version();
            const team = teams.get(keyOf(server(), props.sessionId));
            if (!team) {
                return null;
            }
            const progress = team.progress;
            return {
                label: progress ? I18n.T("pillWorking", progress) : I18n.T("pill"),
                title: I18n.T("menu"),
                icon: "team",
                tone: progress ? "accent" : undefined,
            };
        },
        renderMenu(view, props) {
            const srv = server();
            return view.Memo(`team-menu-${props.sessionId}`, `${changed.Version()}:${I18n.Locale().id}:${srv}`, () => {
                const team = teams.get(keyOf(srv, props.sessionId));
                if (!team) {
                    return null;
                }
                const working = team.tasks.some((item) => item.status === "running" || item.status === "waiting")
                    || team.members.some((member) => !member.lead && member.status === "working");
                const messages = team.messages.slice(-MESSAGES);
                return ui.col({ key: "team-panel", w: "full", gap: 8, pt: 6, pb: 6 }, [
                    ui.col({ key: "team-scroll", w: "full", gap: 12, maxH: 420, scrollY: true }, [
                        section("team-members", I18n.T("members"), team.members.map((member) => memberRow(team, member, props))),
                        team.tasks.length > 0
                            ? section("team-tasks", I18n.T("tasks"), team.tasks.map((item) => taskRow(team, item)))
                            : ui.text(I18n.T("noTasks"), Object.assign({ px: 8 }, NOTE)),
                        messages.length > 0
                            ? section("team-messages", I18n.T("messages"), messages.map((message, index) => messageRow(team, message, index)))
                            : null,
                    ]),
                    working || team.adhoc
                        ? ui.row({ key: "team-actions", w: "full", gap: 8, px: 8, pt: 2 }, [
                            working ? ui.button({ key: "team-stop", text: I18n.T("stop"), size: "small", variant: "danger", disabled: busy, onPress: () => run("stop", props) }) : null,
                            team.adhoc ? ui.button({ key: "team-dissolve", text: I18n.T("dissolve"), size: "small", variant: "ghost", disabled: busy, onPress: () => { Popover.Close(); run("dissolve", props); } }) : null,
                        ])
                        : null,
                ]);
            });
        },
    });
});
