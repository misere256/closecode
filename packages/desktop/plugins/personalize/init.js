// CloseCode (see FORK.md): what Claude Code and Codex let you set from their own settings, without editing
// opencode.json by hand. Settings › Personalization edits, globally (every project, every account) or for one
// project: instructions (AGENTS.md), skills, MCP servers and plugins, through the server's
// /api/experimental/customize routes. A conversation's own instructions sit in a pill above its composer.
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
        // `undefined` until the page picks a folder; `null` is "no project", which the user may choose.
        directory: undefined,
        // Projects the server knows (`GET /api/project`), and every skill it loaded (`GET /api/skill`).
        known: [],
        allSkills: [],
        snapshot: null,
        statuses: [],
        loading: false,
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
        return (json && (json.message || (json.error && json.error.message))) || res.error || `HTTP ${res.status}`;
    }

    // The folders the page can edit as "the project": the open conversation's first, then the server's projects,
    // then any folder a conversation was opened in. Each is `{ dir, name }`.
    function projects() {
        const seen = new Set();
        const out = [];
        const add = (dir, name) => {
            if (dir && !seen.has(dir)) {
                seen.add(dir);
                out.push({ dir, name: name || dir.split(/[\\/]/).filter(Boolean).pop() || dir });
            }
        };
        const routed = Sessions.Routed();
        add(routed && routed.directory);
        for (const project of store.known) {
            add(project.canonical, project.name);
        }
        for (const session of Sessions.List() || []) {
            add(session.directory);
        }
        return out;
    }

    async function load(directory) {
        store.directory = directory;
        store.loading = true;
        store.error = null;
        redraw();
        const q = query(directory);
        const [snap, mcp, known, skills] = await Promise.all([
            Server.RequestAsync("GET", `${BASE}${q}`),
            Server.RequestAsync("GET", `/api/mcp${q}`),
            Server.RequestAsync("GET", "/api/project"),
            Server.RequestAsync("GET", `/api/skill${q}`),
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
        store.known = listOf(known).filter((p) => p && typeof p.canonical === "string");
        store.allSkills = listOf(skills).filter((s) => s && typeof s.name === "string");
        redraw();
    }

    // A list answer, bare or under `data` (located routes wrap it).
    function listOf(res) {
        const body = res && res.ok && res.json ? res.json : null;
        const list = body && !Array.isArray(body) ? body.data : body;
        return Array.isArray(list) ? list : [];
    }

    function ensureLoaded() {
        const list = projects();
        const directory = store.directory !== undefined ? store.directory : list.length > 0 ? list[0].dir : null;
        if (store.loadedFor !== directory && !store.loading) {
            task.spawn(() => load(directory));
        }
    }

    // Runs one change, then reads everything again so the page shows what the files now hold.
    function mutate(method, path, body, done) {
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
                if (done) {
                    Toast.Success(done);
                }
                await load(store.directory);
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

    const env = { ctx, I18n, Server, Sessions, Toast, Layout, Commands, changed, store, projects, load, ensureLoaded, mutate, query, failure, redraw, openAt };
    require("./page")(env);
    require("./pill")(env);

    // From the command palette, straight to the right tab, as Claude Code's /mcp or /memory do.
    const shortcuts = [
        ["instructions", "cmdInstructions"],
        ["skills", "cmdSkills"],
        ["mcp", "cmdMcp"],
        ["plugins", "cmdPlugins"],
    ];
    for (const [tab, title] of shortcuts) {
        ctx.AddCommand({
            id: `personalize.${tab}`,
            title: I18n.T(title),
            keywords: "personalization settings instructions agents.md memory skills mcp plugins personnalisation",
            group: I18n.T("title"),
            run: () => openAt(tab),
        });
    }

    // The composer's + menu, as Claude Code's: reach skills and MCP servers from the conversation.
    ctx.AddMenuItem({ menu: "composer.add", id: "add-skill", title: I18n.T("addSkills"), icon: "sliders", order: 50, run: () => openAt("skills") });
    ctx.AddMenuItem({ menu: "composer.add", id: "add-mcp", title: I18n.T("addMcp"), icon: "mcp", order: 51, run: () => openAt("mcp") });
});
