// CloseCode (see FORK.md): what Claude Code and Codex let you set from their own settings, without editing
// opencode.json by hand: instructions (AGENTS.md), agents, skills, memory, MCP servers and plugins, through the server's
// /api/experimental/customize routes. Settings › Personalization edits what every project and account shares; a
// project's own settings have the same page for that project alone; a conversation's own instructions sit in a pill
// above its composer, which also leads to its project's.
// The server watches these files, so a change applies from the next step on.

const plugin = require("@opencode/plugin");

const BASE = "/api/experimental/customize";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const changed = ctx.CreateSignal();

    // What the page shows: the snapshot of one folder (`directory`), the live MCP statuses, and what is in flight.
    const store = {
        // The project whose settings show the page; null for the settings every project shares, `undefined` before.
        directory: undefined,
        // Every skill the server loaded there (`GET /api/skill`), its `/` commands (`GET /api/command`), and the
        // commands every project has, to tell a project's own apart.
        allSkills: [],
        commands: [],
        sharedCommands: [],
        // The agents and models of that folder (`GET /api/agent`, `/api/model`).
        agents: [],
        models: [],
        // The accounts and what each agent works with (`GET /api/experimental/rotation`); null until read.
        rotation: null,
        snapshot: null,
        statuses: [],
        loading: false,
        // A skill or command changed on the server since the read in flight started.
        outdated: false,
        error: null,
        busy: false,
        tab: "instructions",
        // The folder the snapshot was read for; `undefined` until the first read, since `null` means "no project".
        loadedFor: undefined,
    };
    let disposed = false;
    ctx.Disposing.Connect(() => {
        disposed = true;
    });

    function redraw() {
        if (!disposed) {
            changed.Fire();
        }
    }

    function query(directory) {
        return directory ? `?location%5Bdirectory%5D=${Server.EncodeUri(directory)}` : "";
    }

    function failure(res) {
        if (!res) {
            return I18n.T("offline");
        }
        const json = res.json && typeof res.json === "object" ? res.json : null;
        return (json && (json.message || (json.error && json.error.message))) || (res.error || "").replace(/^[A-Z]+ \/\S+: /, "") || `HTTP ${res.status}`;
    }

    async function load(directory) {
        if (store.directory !== directory) {
            // Never one project's settings under another's name while these load.
            store.snapshot = null;
        }
        store.directory = directory;
        store.outdated = false;
        store.loading = true;
        store.error = null;
        redraw();
        const q = query(directory);
        const [snap, mcp, skills, commands, agents, models, rotation, shared] = await Promise.all([
            Server.RequestAsync("GET", `${BASE}${q}`),
            Server.RequestAsync("GET", `/api/mcp${q}`),
            Server.RequestAsync("GET", `/api/skill${q}`),
            Server.RequestAsync("GET", `/api/command${q}`),
            Server.RequestAsync("GET", `/api/agent${q}`),
            Server.RequestAsync("GET", `/api/model${q}`),
            Server.RequestAsync("GET", `/api/experimental/rotation${q}`),
            directory ? Server.RequestAsync("GET", "/api/command") : null,
        ]);
        if (disposed || store.directory !== directory) {
            return;
        }
        store.loading = false;
        store.loadedFor = directory;
        if (snap && snap.ok && snap.json) {
            store.snapshot = snap.json;
        } else {
            store.error = failure(snap);
        }
        store.statuses = listOf(mcp);
        store.allSkills = named(skills);
        store.commands = named(commands);
        store.sharedCommands = directory ? named(shared) : [];
        store.agents = named(agents);
        store.rotation = rotation && rotation.ok && rotation.json ? rotation.json.data : null;
        // The server lists the newest first; a model its provider has retired is only kept for the conversations that use it.
        store.models = named(models).filter((model) => model.status !== "deprecated").sort((a, b) => a.providerID.localeCompare(b.providerID));
        redraw();
        if (store.outdated) {
            await load(directory);
        }
    }

    // A list answer, bare or under `data` (located routes wrap it).
    function listOf(res) {
        const body = res && res.ok && res.json ? res.json : null;
        const list = body && !Array.isArray(body) ? body.data : body;
        return Array.isArray(list) ? list : [];
    }

    function named(res) {
        return listOf(res).filter((item) => item && typeof item.name === "string");
    }

    function ensureLoaded(directory) {
        if (store.directory !== directory || (store.loadedFor !== directory && !store.loading)) {
            task.spawn(() => load(directory));
        }
    }

    // A folder the server just opened loads its skills and commands little by little: read them as they arrive.
    // One that arrives during a read asks for another once it ends.
    for (const event of ["skill.updated", "command.updated", "agent.updated", "credential.updated", "mcp.status.changed"]) {
        Server.OnEvent(event).Connect(() => {
            if (store.loading) {
                store.outdated = true;
            } else if (store.loadedFor !== undefined) {
                task.spawn(() => load(store.directory));
            }
        });
    }

    // Runs one change, then reads everything again so the page shows what the files now hold. `after` goes on from there.
    // `accepted` runs as soon as the server took the change: a form closes there, so a refusal leaves what was typed.
    function mutate(method, path, body, done, after, accepted) {
        if (store.busy) {
            return;
        }
        store.busy = true;
        redraw();
        task.spawn(async () => {
            const res = await Server.RequestAsync(method, `${BASE}${path}${query(store.directory)}`, body);
            if (disposed) {
                return;
            }
            store.busy = false;
            if (res && res.ok) {
                if (accepted) {
                    accepted();
                }
                if (done) {
                    Toast.Success(done);
                }
                await load(store.directory);
                if (after && !disposed) {
                    await after();
                }
            } else {
                Toast.Error(I18n.T("saveFailed"), failure(res));
                redraw();
            }
        });
    }

    const Commands = ctx.GetService("Commands");
    // Opens Personalization at one tab (from the palette, the composer's + menu, or a page's link).
    function openAt(tab) {
        store.tab = tab;
        redraw();
        Layout.OpenSettings("personalize");
    }

    // Opens the settings of the project the open conversation works in, at one tab; the projects' list without one.
    function openProject(tab) {
        const routed = Sessions.Routed();
        store.tab = tab;
        redraw();
        Layout.OpenSettings(routed && routed.directory ? `project-extensions#${routed.directory}` : "projects");
    }

    const env = { ctx, I18n, Server, Sessions, Toast, Layout, Commands, changed, store, load, ensureLoaded, mutate, query, failure, redraw, openAt, openProject };
    require("./page")(env);
    require("./pill")(env);

    // From the command palette, straight to the right tab, as Claude Code's /mcp or /memory do.
    const shortcuts = [
        ["instructions", "cmdInstructions"],
        ["agents", "cmdAgents"],
        ["skills", "cmdSkills"],
        ["memory", "cmdMemory"],
        ["mcp", "cmdMcp"],
        ["plugins", "cmdPlugins"],
    ];
    for (const [tab, title] of shortcuts) {
        ctx.AddCommand({
            id: `personalize.${tab}`,
            title: I18n.T(title),
            keywords: "personalization settings instructions agents.md agents memory mémoire skills mcp plugins personnalisation",
            group: I18n.T("title"),
            run: () => openAt(tab),
        });
    }

    ctx.AddCommand({
        id: "personalize.project",
        title: I18n.T("cmdProject"),
        keywords: "project projet instructions agents.md claude.md personalization personnalisation",
        group: I18n.T("title"),
        run: () => openProject("instructions"),
    });

    // The composer's + menu: Personalization as it was left, and the open project's instructions.
    ctx.AddMenuItem({ menu: "composer.add", id: "personalize", title: I18n.T("addPersonalize"), icon: "book", order: 51, run: () => openAt(store.tab) });
    ctx.AddMenuItem({ menu: "composer.add", id: "project-instructions", title: I18n.T("addProject"), icon: "edit", order: 52, run: () => openProject("instructions") });
});
