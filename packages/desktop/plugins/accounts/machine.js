// Fork (see FORK.md): the Accounts plugin's state, kept apart from its view. Every change goes
// through `step(state, event)`, which returns the effects (requests, redraws) for `init.js` to
// run; requests settle as events. Nothing here touches a service.
//
// - `integrations`: per server and folder, the integration list the server reports
//   (`GET /api/integration`), with each integration's stored credentials in the order the
//   server gives them: the integration's active credential first. States: loading, ready,
//   failed, and waiting (a read again is scheduled because the list lacked an integration).
// - `sessions`: per server and session, the accounts the session pins
//   (`opencode_fork.accounts` in its metadata, `packages/core/src/session/account.ts`).
// - `served`: per server and session, the credential that served its last step.
// - `limited`: per server and credential, when a provider refused it for a limit.
// - `moving`: per server and session, the limited credential the server is moving the session's step
//   away from (core retries at once on another account, `packages/core/src/account-limits.ts`), until
//   the next step starts and names the account that took over.

const machine = {};

// Must match `SessionAccount.METADATA_KEY` in `packages/core/src/session/account.ts`.
machine.METADATA_KEY = "opencode_fork.accounts";
machine.REQUEST_TIMEOUT = 15;
// A limit the provider gave no reset time for is assumed to last this long.
machine.DEFAULT_LIMIT_MS = 60 * 60 * 1000;
// A retry scheduled sooner than this after a limit is core moving the step to another account; a
// later one is core waiting for the limit to lift because no other account was free.
machine.MOVE_WINDOW_MS = 5000;
// A list that lacks the session's integration is read again this often, this many times.
machine.MISSING_RETRY_MS = 3000;
machine.MISSING_RETRIES = 10;

// The sidebar asks the server what it knows of every account's usage this often while the window is open.
machine.USAGE_REFRESH_MS = 60 * 1000;
// Sooner while nothing is known: a server that just started has not loaded its accounts yet.
machine.USAGE_FIRST_MS = 10 * 1000;

// The share of a window from which its meter warns.
machine.WARN_FROM = 80;

machine.new = function () {
    return { integrations: {}, sessions: {}, served: {}, limited: {}, moving: {}, usage: {}, dialog: { kind: "closed" }, attempt: 0 };
};

machine.key = function (server, id) {
    return `${server}\n${id}`;
};

// The integration entries a server answers with, keeping only what the picker needs.
machine.parseIntegrations = function (raw) {
    const list = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.data : raw;
    if (!Array.isArray(list)) {
        return null;
    }
    const out = {};
    for (const item of list) {
        if (!item || typeof item !== "object" || typeof item.id !== "string") {
            continue;
        }
        const accounts = [];
        for (const c of Array.isArray(item.connections) ? item.connections : []) {
            if (c && c.type === "credential" && typeof c.id === "string") {
                accounts.push({
                    id: c.id,
                    label: typeof c.label === "string" && c.label !== "" ? c.label : c.id,
                    method: typeof c.method === "string" ? c.method : "",
                    // Set while the account serves nothing until its sign-in is fixed: the server's own words for it.
                    problem: c.status && c.status.status === "needs_auth" ? String(c.status.message || "") : null,
                });
            }
        }
        out[item.id] = { id: item.id, name: typeof item.name === "string" ? item.name : item.id, accounts };
    }
    return out;
};

// Which of the known reasons an account waits for, from the server's words (Claude Code's own are in
// `packages/core/src/plugin/provider/claude-agent/integration.ts`, ChatGPT's in `provider/chatgpt.ts`), or "other".
machine.problemKind = function (message) {
    if (/expired|revoked/i.test(message)) {
        return "expired";
    }
    if (/not installed/i.test(message)) {
        return "missing";
    }
    return /not (logged|signed) in/i.test(message) ? "signedOut" : "other";
};

// The pinned map of a session's metadata; malformed entries are dropped, as core drops them.
machine.parsePinned = function (metadata) {
    const out = {};
    const map = metadata && typeof metadata === "object" ? metadata[machine.METADATA_KEY] : null;
    if (!map || typeof map !== "object" || Array.isArray(map)) {
        return out;
    }
    for (const integration of Object.keys(map)) {
        const id = map[integration];
        if (typeof id === "string" && id !== "") {
            out[integration] = id;
        }
    }
    return out;
};

// The metadata to write so `integration` pins `credential` (or nothing, for `null`), keeping
// every other key of the session's current metadata as it is.
machine.withPin = function (metadata, integration, credential) {
    const next = Object.assign({}, metadata && typeof metadata === "object" ? metadata : {});
    const pinned = machine.parsePinned(next);
    if (credential == null) {
        delete pinned[integration];
    } else {
        pinned[integration] = credential;
    }
    if (Object.keys(pinned).length === 0) {
        delete next[machine.METADATA_KEY];
    } else {
        next[machine.METADATA_KEY] = pinned;
    }
    return next;
};

// Whether an error looks like a provider limit: HTTP 429, or a message naming a quota.
machine.isLimit = function (error) {
    if (!error || typeof error !== "object") {
        return false;
    }
    if (error.status === 429) {
        return true;
    }
    const text = `${error.type || ""} ${error.message || ""}`.toLowerCase();
    return /rate.?limit|usage.?limit|quota|too many requests|limit reached|insufficient_quota/.test(text);
};

machine.integrations = function (state, server, directory) {
    const entry = state.integrations[machine.key(server, directory)];
    return entry && entry.kind === "ready" ? entry.list : null;
};

machine.pinned = function (state, server, session) {
    const entry = state.sessions[machine.key(server, session)];
    return entry && entry.kind === "ready" ? entry.pinned : null;
};

machine.busy = function (state, server, session) {
    const entry = state.sessions[machine.key(server, session)];
    return entry != null && entry.kind === "saving";
};

// The account that serves the session's next step on `integration`: the pinned one while the
// server still lists it, else the integration's active one (listed first).
machine.current = function (state, server, session, integration, list) {
    const accounts = list && list[integration] ? list[integration].accounts : [];
    if (accounts.length === 0) {
        return null;
    }
    const pinned = machine.pinned(state, server, session) || {};
    const chosen = pinned[integration];
    const found = chosen ? accounts.find((a) => a.id === chosen) : null;
    return { account: found || accounts[0], pinned: found != null };
};

// The account that served the session's last step in place of its limited chosen account, of any
// provider, while that account is free itself, or null.
machine.standIn = function (state, server, session, integration, list, now) {
    const served = state.served[machine.key(server, session)];
    // The account standing in may belong to another provider: the rotation crosses providers.
    let found = null;
    for (const id of Object.keys(list || {})) {
        found = found || (served ? list[id].accounts.find((a) => a.id === served) : null) || null;
    }
    const current = machine.current(state, server, session, integration, list);
    if (!found || !current || found.id === current.account.id || machine.limitedUntil(state, server, found.id, now) != null) {
        return null;
    }
    return found;
};

// When the credential's limit lifts, in ms since the epoch, or null when it is not limited.
machine.limitedUntil = function (state, server, credential, now) {
    const entry = state.limited[machine.key(server, credential)];
    return entry && entry.until > now ? entry.until : null;
};

machine.step = function (state, event) {
    const effects = [];
    switch (event.type) {
        case "integrations.fetch": {
            const key = machine.key(event.server, event.directory);
            const entry = state.integrations[key];
            // A render asks on every frame: only a forced read (reconnect, opening the menu, a
            // scheduled retry) reads again.
            if (entry && (entry.kind === "loading" || !event.force)) {
                break;
            }
            const attempt = ++state.attempt;
            state.integrations[key] = {
                kind: "loading",
                attempt,
                list: entry && entry.list ? entry.list : null,
                tries: entry && entry.tries ? entry.tries : 0,
                server: event.server,
                directory: event.directory,
            };
            effects.push({ type: "fetch-integrations", attempt, server: event.server, directory: event.directory });
            break;
        }
        case "integrations.loaded": {
            const key = machine.key(event.server, event.directory);
            const entry = state.integrations[key];
            if (!entry || entry.kind !== "loading" || entry.attempt !== event.attempt) {
                break;
            }
            const where = { server: entry.server, directory: entry.directory, tries: entry.tries };
            state.integrations[key] = event.list
                ? Object.assign({ kind: "ready", list: event.list }, where)
                : Object.assign({ kind: "failed", list: entry.list }, where);
            effects.push({ type: "redraw" });
            break;
        }
        case "integrations.missing": {
            // The list lacks the session's integration: a server that just started may still be
            // loading its catalog. Read again a little later, a bounded number of times.
            const key = machine.key(event.server, event.directory);
            const entry = state.integrations[key];
            if (!entry || entry.kind !== "ready" || entry.list[event.integration] || entry.tries >= machine.MISSING_RETRIES) {
                break;
            }
            state.integrations[key] = {
                kind: "waiting",
                list: entry.list,
                tries: entry.tries + 1,
                server: entry.server,
                directory: entry.directory,
            };
            effects.push({
                type: "schedule",
                ms: machine.MISSING_RETRY_MS,
                event: { type: "integrations.fetch", server: entry.server, directory: entry.directory, force: true },
            });
            break;
        }
        case "integrations.invalidate": {
            // Credentials changed on the server: read every folder's list of it again, keeping
            // the old list on screen until the new one lands.
            for (const key of Object.keys(state.integrations)) {
                const entry = state.integrations[key];
                if (entry.server !== event.server || entry.kind === "loading") {
                    continue;
                }
                const attempt = ++state.attempt;
                state.integrations[key] = { kind: "loading", attempt, list: entry.list, tries: 0, server: entry.server, directory: entry.directory };
                effects.push({ type: "fetch-integrations", attempt, server: entry.server, directory: entry.directory });
            }
            break;
        }
        case "session.fetch": {
            const key = machine.key(event.server, event.session);
            const entry = state.sessions[key];
            if (entry && (entry.kind === "loading" || entry.kind === "saving" || !event.force)) {
                break;
            }
            const attempt = ++state.attempt;
            state.sessions[key] = { kind: "loading", attempt };
            effects.push({ type: "fetch-session", attempt, server: event.server, session: event.session });
            break;
        }
        case "session.loaded": {
            const key = machine.key(event.server, event.session);
            const entry = state.sessions[key];
            if (!entry || entry.kind !== "loading" || entry.attempt !== event.attempt) {
                break;
            }
            state.sessions[key] = event.metadata === undefined
                ? { kind: "failed" }
                : { kind: "ready", metadata: event.metadata, pinned: machine.parsePinned(event.metadata) };
            effects.push({ type: "redraw" });
            break;
        }
        case "pin": {
            const key = machine.key(event.server, event.session);
            const entry = state.sessions[key];
            if (!entry || entry.kind !== "ready") {
                break;
            }
            const attempt = ++state.attempt;
            state.sessions[key] = { kind: "saving", attempt, previous: entry };
            effects.push({
                type: "save-pin",
                attempt,
                server: event.server,
                session: event.session,
                integration: event.integration,
                credential: event.credential,
            });
            effects.push({ type: "redraw" });
            break;
        }
        case "pin.saved": {
            const key = machine.key(event.server, event.session);
            const entry = state.sessions[key];
            if (!entry || entry.kind !== "saving" || entry.attempt !== event.attempt) {
                break;
            }
            state.sessions[key] = event.metadata === undefined
                ? entry.previous
                : { kind: "ready", metadata: event.metadata, pinned: machine.parsePinned(event.metadata) };
            if (event.metadata === undefined) {
                effects.push({ type: "toast-error", message: event.error || "" });
            }
            effects.push({ type: "redraw" });
            break;
        }
        case "session.changed": {
            // Another client changed the metadata: read it again unless a save of ours is running.
            const key = machine.key(event.server, event.session);
            const entry = state.sessions[key];
            if (entry && entry.kind === "ready") {
                const attempt = ++state.attempt;
                state.sessions[key] = { kind: "loading", attempt };
                effects.push({ type: "fetch-session", attempt, server: event.server, session: event.session });
            }
            break;
        }
        case "step.started": {
            const key = machine.key(event.server, event.session);
            const moving = state.moving[key];
            delete state.moving[key];
            if (typeof event.credential === "string" && event.credential !== "") {
                state.served[key] = event.credential;
                if (moving && moving.from !== event.credential) {
                    effects.push({ type: "toast-moved", server: event.server, from: moving.from, to: event.credential });
                    effects.push({ type: "redraw" });
                }
            }
            break;
        }
        case "step.failed": {
            if (!machine.isLimit(event.error)) {
                break;
            }
            const credential = state.served[machine.key(event.server, event.session)];
            if (!credential) {
                break;
            }
            const wait = typeof event.error.retryAfterMs === "number" ? event.error.retryAfterMs : machine.DEFAULT_LIMIT_MS;
            const ckey = machine.key(event.server, credential);
            const known = state.limited[ckey];
            state.limited[ckey] = { until: event.now + wait };
            const moving = typeof event.retryAt === "number" && event.retryAt - event.now < machine.MOVE_WINDOW_MS;
            if (moving) {
                state.moving[machine.key(event.server, event.session)] = { from: credential };
            } else if (!known || known.until <= event.now) {
                effects.push({
                    type: "toast-limit",
                    server: event.server,
                    session: event.session,
                    credential,
                    retryAt: typeof event.retryAt === "number" ? event.retryAt : null,
                });
            }
            effects.push({ type: "redraw" });
            break;
        }
        case "server.reset": {
            for (const map of [state.integrations, state.sessions, state.served, state.moving, state.usage]) {
                for (const key of Object.keys(map)) {
                    if (key.startsWith(`${event.server}\n`)) {
                        delete map[key];
                    }
                }
            }
            if (state.dialog.kind !== "closed" && state.dialog.server === event.server) {
                state.dialog = { kind: "closed" };
            }
            effects.push({ type: "redraw" });
            break;
        }
        default:
            stepUsage(state, event, effects);
            stepDialog(state, event, effects);
    }
    return effects;
};

// Usage, per server and folder: loading, ready or failed, each keeping the last entries read
// (credential id -> `AccountUsage.Entry`). `gen` names the one scheduled re-read that counts, so a
// read the window asks for while one is scheduled doesn't start a second chain of re-reads.
function stepUsage(state, event, effects) {
    switch (event.type) {
        case "usage.fetch": {
            const key = machine.key(event.server, event.directory);
            const entry = state.usage[key];
            if (entry && entry.kind === "loading") {
                break;
            }
            if (entry && event.gen != null && event.gen !== entry.gen) {
                break;
            }
            if (entry && event.gen == null && !event.force) {
                break;
            }
            const attempt = ++state.attempt;
            state.usage[key] = {
                kind: "loading",
                attempt,
                entries: entry ? entry.entries : {},
                gen: entry ? entry.gen : 0,
                server: event.server,
                directory: event.directory,
            };
            effects.push({ type: "fetch-usage", attempt, server: event.server, directory: event.directory });
            break;
        }
        case "usage.loaded": {
            const key = machine.key(event.server, event.directory);
            const entry = state.usage[key];
            if (!entry || entry.kind !== "loading" || entry.attempt !== event.attempt) {
                break;
            }
            const gen = entry.gen + 1;
            const where = { server: entry.server, directory: entry.directory, gen };
            state.usage[key] = event.list
                ? Object.assign({ kind: "ready", entries: machine.parseUsage(event.list) }, where)
                : Object.assign({ kind: "failed", entries: entry.entries }, where);
            if (entry.reading) {
                const before = entry.entries[entry.reading];
                const after = state.usage[key].entries[entry.reading];
                if (!after || (before && before.updatedAt === after.updatedAt)) {
                    effects.push({ type: "toast-usage-failed" });
                }
            }
            const known = Object.keys(state.usage[key].entries).length > 0;
            effects.push({
                type: "schedule",
                ms: entry.again ? 0 : known ? machine.USAGE_REFRESH_MS : machine.USAGE_FIRST_MS,
                event: { type: "usage.fetch", server: entry.server, directory: entry.directory, gen },
            });
            effects.push({ type: "redraw" });
            break;
        }
        case "usage.read": {
            // The user asked for one account's figures: the server asks its provider.
            const key = machine.key(event.server, event.directory);
            const entry = state.usage[key];
            const attempt = ++state.attempt;
            state.usage[key] = {
                kind: "loading",
                attempt,
                reading: event.credential,
                entries: entry ? entry.entries : {},
                gen: entry ? entry.gen : 0,
                server: event.server,
                directory: event.directory,
            };
            effects.push({ type: "fetch-usage", attempt, server: event.server, directory: event.directory, read: event.credential }, { type: "redraw" });
            break;
        }
        case "usage.stale": {
            // A call just ended, which changes what its account has left. A read already under way may have missed it.
            for (const key of Object.keys(state.usage)) {
                const entry = state.usage[key];
                if (entry.server !== event.server) {
                    continue;
                }
                if (entry.kind === "loading") {
                    entry.again = true;
                    continue;
                }
                const attempt = ++state.attempt;
                state.usage[key] = { kind: "loading", attempt, entries: entry.entries, gen: entry.gen, server: entry.server, directory: entry.directory };
                effects.push({ type: "fetch-usage", attempt, server: entry.server, directory: entry.directory });
            }
            break;
        }
    }
}

// The usage entries a server answers with, by credential id, keeping only well-formed windows.
machine.parseUsage = function (raw) {
    const list = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.data : raw;
    const out = {};
    if (!Array.isArray(list)) {
        return out;
    }
    for (const item of list) {
        if (!item || typeof item !== "object" || typeof item.credentialID !== "string") {
            continue;
        }
        const windows = [];
        for (const w of Array.isArray(item.windows) ? item.windows : []) {
            if (w && typeof w.kind === "string" && typeof w.usedPercent === "number") {
                windows.push({
                    kind: w.kind,
                    model: typeof w.model === "string" ? w.model : null,
                    usedPercent: Math.min(100, Math.max(0, w.usedPercent)),
                    windowMinutes: typeof w.windowMinutes === "number" ? w.windowMinutes : null,
                    resetsAt: typeof w.resetsAt === "number" ? w.resetsAt : null,
                });
            }
        }
        out[item.credentialID] = {
            source: item.source === "subscription" || item.source === "balance" ? item.source : "observed",
            // "plus" and "pro" as the providers write them: "Plus", "Pro".
            plan: typeof item.plan === "string" && item.plan !== "" ? item.plan[0].toUpperCase() + item.plan.slice(1) : null,
            balances: (Array.isArray(item.balances) ? item.balances : []).filter(
                (b) => b && typeof b.currency === "string" && typeof b.total === "number"
            ),
            windows,
            updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : null,
        };
    }
    return out;
};

machine.usage = function (state, server, directory) {
    const entry = state.usage[machine.key(server, directory)];
    return entry ? entry.entries : null;
};

// The account whose provider is being asked, if any.
machine.reading = function (state, server, directory) {
    const entry = state.usage[machine.key(server, directory)];
    return (entry && entry.kind === "loading" && entry.reading) || null;
};

// The accounts whose provider says what they used when asked: a ChatGPT or Claude subscription and a DeepSeek key.
machine.canRead = function (integration, method) {
    if (integration === "claude-agent") {
        return method === "oauth" || method === "external";
    }
    return (integration === "openai" && method === "oauth") || (integration === "deepseek" && method === "key");
};

// The meters a row shows: a subscription's windows, those of some models only near their limit; for per-minute limits,
// the one closest to its limit, since requests and tokens reset together each minute.
machine.meters = function (usage) {
    if (!usage || usage.windows.length === 0) {
        return [];
    }
    if (usage.source === "subscription") {
        return usage.windows.filter((w) => w.model == null || w.usedPercent >= machine.WARN_FROM);
    }
    let top = usage.windows[0];
    for (const w of usage.windows) {
        if (w.usedPercent > top.usedPercent) {
            top = w;
        }
    }
    return [top];
};

// The account settings dialog: closed, or open on one credential, idle, asking to confirm its
// removal, or waiting for a request.
function stepDialog(state, event, effects) {
    const d = state.dialog;
    switch (event.type) {
        case "dialog.open": {
            state.dialog = { kind: "open", phase: "idle", server: event.server, directory: event.directory, credential: event.credential, integration: event.integration };
            effects.push({ type: "open-dialog" }, { type: "redraw" });
            break;
        }
        case "dialog.closed": {
            if (d.kind !== "closed") {
                state.dialog = { kind: "closed" };
                effects.push({ type: "redraw" });
            }
            break;
        }
        case "dialog.remove": {
            if (d.kind !== "open") {
                break;
            }
            if (d.phase === "idle") {
                state.dialog = Object.assign({}, d, { phase: "confirm" });
                effects.push({ type: "redraw" });
            } else if (d.phase === "confirm") {
                const attempt = ++state.attempt;
                state.dialog = Object.assign({}, d, { phase: "working", attempt, action: "remove" });
                effects.push({ type: "remove-credential", attempt, server: d.server, credential: d.credential }, { type: "redraw" });
            }
            break;
        }
        case "dialog.cancel": {
            if (d.kind === "open" && d.phase === "confirm") {
                state.dialog = Object.assign({}, d, { phase: "idle" });
                effects.push({ type: "redraw" });
            }
            break;
        }
        case "dialog.activate":
        case "dialog.rename": {
            if (d.kind !== "open" || d.phase !== "idle") {
                break;
            }
            const attempt = ++state.attempt;
            const action = event.type === "dialog.activate" ? "activate" : "rename";
            state.dialog = Object.assign({}, d, { phase: "working", attempt, action });
            effects.push(
                action === "activate"
                    ? { type: "activate-credential", attempt, server: d.server, credential: d.credential }
                    : { type: "rename-credential", attempt, server: d.server, credential: d.credential, label: event.label },
                { type: "redraw" },
            );
            break;
        }
        case "dialog.done": {
            if (d.kind !== "open" || d.phase !== "working" || d.attempt !== event.attempt) {
                break;
            }
            if (!event.ok) {
                state.dialog = Object.assign({}, d, { phase: "idle" });
                effects.push({ type: "toast-error", message: event.error || "" });
            } else if (d.action === "remove") {
                state.dialog = { kind: "closed" };
                effects.push({ type: "close-dialog" });
            } else {
                state.dialog = Object.assign({}, d, { phase: "idle" });
            }
            effects.push({ type: "integrations.refresh", server: d.server }, { type: "redraw" });
            break;
        }
    }
}

module.exports = machine;
