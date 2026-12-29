// Fork (see FORK.md): the Accounts pill above a session's composer. It names the stored account
// of the session's model provider that serves the next step, and its popover lists every account
// of that provider, with a search field, so the user can pin another one for this session before
// sending a prompt. A pin is written to the session's metadata (`opencode_fork.accounts`), which
// core reads when it resolves the model (`packages/core/src/session/account.ts`). An account a
// provider refused for a limit is marked until its reset time, and core moves the session's steps to
// another free account meanwhile, of any provider (`packages/core/src/account-rotation.ts`): a toast says
// the session moved. The pill names the account that serves the session whenever it is not the chosen one.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const machine = require("./machine");

// Above this many accounts the popover shows a search field.
const SEARCH_FROM = 6;
const LIST_MAX_H = 280;
const ROW = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", truncate: true, shrink: true, minW: 0 });
const DETAIL = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", truncate: true, shrink: true, minW: 0 });
const HEAD = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", tracking: 0.05 });

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Sessions = ctx.GetService("Sessions");
    const Models = ctx.GetService("Models");
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Toast = ctx.GetService("Toast");
    const Popover = ctx.GetService("Popover");
    const Commands = ctx.GetService("Commands");
    const Dialog = ctx.GetService("Dialog");
    const System = ctx.GetService("System");
    const state = machine.new();
    // Filled by sidebar.js once the helpers below exist.
    const env = {};
    // A session can already be routed when the plugin starts, so `run` needs this before sidebar.js loads.
    const locationQuery = (directory) => (directory ? `?location%5Bdirectory%5D=${Server.EncodeUri(directory)}` : "");
    const changed = ctx.CreateSignal();
    const search = ctx.CreateEditor("");
    const timers = new Map();
    let disposed = false;

    ctx.Disposing.Connect(() => {
        disposed = true;
        for (const handle of timers.values()) {
            task.cancel(handle);
        }
        timers.clear();
    });

    function currentServer() {
        return Servers && typeof Servers.Current === "function" ? Servers.Current() || "" : "";
    }

    function dispatch(event) {
        if (disposed) {
            return;
        }
        run(machine.step(state, event));
    }

    // Runs one request and settles it once, with its answer or after the timeout.
    function request(attempt, call, done) {
        let settled = false;
        timers.set(attempt, task.delay(machine.REQUEST_TIMEOUT, () => {
            timers.delete(attempt);
            if (!settled) {
                settled = true;
                dispatch(done({ ok: false, status: 0, json: null, error: "timeout" }));
            }
        }));
        task.spawn(async () => {
            let res;
            try {
                res = (await call()) || { ok: false, status: 0, json: null, error: "" };
            } catch (err) {
                res = { ok: false, status: 0, json: null, error: String(err) };
            }
            const handle = timers.get(attempt);
            if (handle != null) {
                task.cancel(handle);
                timers.delete(attempt);
            }
            if (!settled) {
                settled = true;
                dispatch(done(res));
            }
        });
    }

    function sessionPath(session) {
        return `/api/session/${Server.EncodeUri(session)}`;
    }

    function metadataOf(res) {
        const data = res && res.json && typeof res.json === "object" ? res.json.data || res.json : null;
        if (!data || typeof data !== "object") {
            return undefined;
        }
        return data.metadata && typeof data.metadata === "object" ? data.metadata : {};
    }

    function usagePath(effect) {
        const query = locationQuery(effect.directory);
        const read = effect.read ? `${query ? "&" : "?"}read=${Server.EncodeUri(effect.read)}` : "";
        return `/api/experimental/usage/accounts${query}${read}`;
    }

    function run(effects) {
        for (const effect of effects) {
            if (effect.type === "redraw") {
                changed.Fire();
            } else if (effect.type === "schedule") {
                setTimeout(() => dispatch(effect.event), effect.ms);
            } else if (effect.type === "fetch-usage") {
                request(effect.attempt, () => Server.RequestAsync("GET", usagePath(effect)), (res) => ({
                    type: "usage.loaded",
                    attempt: effect.attempt,
                    server: effect.server,
                    directory: effect.directory,
                    list: res.ok ? res.json : null,
                }));
            } else if (effect.type === "open-dialog") {
                Dialog.Open("account");
            } else if (effect.type === "close-dialog") {
                Dialog.Close();
            } else if (effect.type === "remove-credential" || effect.type === "activate-credential" || effect.type === "rename-credential") {
                const path = `/api/credential/${Server.EncodeUri(effect.credential)}`;
                const call = effect.type === "remove-credential"
                    ? () => Server.RequestAsync("DELETE", path)
                    : effect.type === "activate-credential"
                        ? () => Server.RequestAsync("POST", `${path}/activate`)
                        : () => Server.RequestAsync("PATCH", path, { label: effect.label });
                request(effect.attempt, call, (res) => ({
                    type: "dialog.done",
                    attempt: effect.attempt,
                    ok: res != null && res.ok === true,
                    error: res ? res.error || "" : "",
                }));
            } else if (effect.type === "integrations.refresh") {
                dispatch({ type: "integrations.invalidate", server: effect.server });
            } else if (effect.type === "fetch-integrations") {
                const path = `/api/integration${locationQuery(effect.directory)}`;
                request(effect.attempt, () => Server.RequestAsync("GET", path), (res) => ({
                    type: "integrations.loaded",
                    attempt: effect.attempt,
                    server: effect.server,
                    directory: effect.directory,
                    list: res.ok ? machine.parseIntegrations(res.json) : null,
                }));
            } else if (effect.type === "fetch-rotation") {
                request(effect.attempt, () => Server.RequestAsync("GET", "/api/experimental/rotation"), (res) => ({
                    type: "rotation.loaded",
                    attempt: effect.attempt,
                    server: effect.server,
                    info: res.ok && res.json ? res.json.data : null,
                }));
            } else if (effect.type === "share-hidden") {
                task.spawn(env.shareHidden);
            } else if (effect.type === "fetch-session") {
                request(effect.attempt, () => Server.RequestAsync("GET", sessionPath(effect.session)), (res) => ({
                    type: "session.loaded",
                    attempt: effect.attempt,
                    server: effect.server,
                    session: effect.session,
                    metadata: res.ok ? metadataOf(res) : undefined,
                }));
            } else if (effect.type === "save-pin") {
                // Read the metadata again right before writing it, so a key another client set
                // since this window last read it is kept.
                request(effect.attempt, async () => {
                    const current = await Server.RequestAsync("GET", sessionPath(effect.session));
                    const metadata = current && current.ok ? metadataOf(current) : undefined;
                    if (metadata === undefined) {
                        return { ok: false, status: current ? current.status : 0, json: null, error: current ? current.error : "" };
                    }
                    const next = machine.withPin(metadata, effect.integration, effect.credential);
                    const saved = await Server.RequestAsync("PATCH", sessionPath(effect.session), { metadata: next });
                    return saved && saved.ok ? { ok: true, json: { metadata: next } } : saved;
                }, (res) => ({
                    type: "pin.saved",
                    attempt: effect.attempt,
                    server: effect.server,
                    session: effect.session,
                    metadata: res && res.ok ? res.json.metadata : undefined,
                    error: res ? res.error || "" : "",
                }));
            } else if (effect.type === "toast-error") {
                Toast.Error(I18n.T("requestFailed"), effect.message);
            } else if (effect.type === "toast-limit") {
                const label = accountLabel(effect.server, effect.credential);
                Toast.Show({
                    title: I18n.T("limitTitle", { account: label }),
                    description: effect.retryAt == null
                        ? I18n.T("limitDescription")
                        : I18n.T("limitWaiting", { time: clock(effect.retryAt) }),
                    variant: "default",
                    icon: "warning",
                });
            } else if (effect.type === "toast-usage-failed") {
                Toast.Error(I18n.T("usageFailed"), I18n.T("usageFailedDescription"));
            } else if (effect.type === "toast-moved") {
                Toast.Show({
                    title: I18n.T("movedTitle", { account: accountLabel(effect.server, effect.to) }),
                    description: I18n.T("movedDescription", { account: accountLabel(effect.server, effect.from) }),
                    variant: "default",
                    icon: "refresh",
                });
            }
        }
    }

    function accountLabel(server, credential) {
        for (const key of Object.keys(state.integrations)) {
            const entry = state.integrations[key];
            if (entry.server !== server || !entry.list) {
                continue;
            }
            for (const id of Object.keys(entry.list)) {
                const found = entry.list[id].accounts.find((a) => a.id === credential);
                if (found) {
                    return found.label;
                }
            }
        }
        return credential;
    }

    // The integration whose accounts serve the session's model: the catalog's integration for
    // its provider, or the provider id itself, which is the integration id of most providers.
    function integrationFor(session) {
        const providerId = session && session.providerId;
        if (!providerId) {
            return null;
        }
        const entry = Models.List().find((m) => m.providerId === providerId && m.integration);
        return entry ? entry.integration : providerId;
    }

    function attach(session) {
        if (!session || session.id === "") {
            return;
        }
        const server = currentServer();
        dispatch({ type: "integrations.fetch", server, directory: session.directory, force: false });
        dispatch({ type: "session.fetch", server, session: session.id, force: false });
    }

    function payloadOf(event) {
        const payload = event && event.data;
        return payload && typeof payload === "object" && payload.sessionID == null ? payload.data : payload;
    }

    function serverOf(event) {
        return typeof event.serverId === "string" ? event.serverId : currentServer();
    }

    Sessions.RoutedChanged.Connect(attach);
    attach(Sessions.Routed());

    if (Server.Connected != null) {
        Server.Connected.Connect((up) => {
            if (!up) {
                return;
            }
            const server = currentServer();
            dispatch({ type: "server.reset", server });
            attach(Sessions.Routed());
        });
    }

    const invalidate = (event) => dispatch({ type: "integrations.invalidate", server: serverOf(event) });
    Server.OnEvent("credential.updated").Connect(invalidate);
    Server.OnEvent("credential.switched").Connect(invalidate);
    Server.OnEvent("integration.updated").Connect(invalidate);

    Server.OnEvent("session.metadata.updated").Connect((event) => {
        const data = payloadOf(event);
        if (data && typeof data.sessionID === "string") {
            dispatch({ type: "session.changed", server: serverOf(event), session: data.sessionID });
        }
    });
    Server.OnEvent("session.step.started").Connect((event) => {
        const data = payloadOf(event);
        if (data && typeof data.sessionID === "string") {
            const session = Sessions.Get(data.sessionID);
            const v = session ? view({ sessionId: data.sessionID, directory: session.directory }) : null;
            dispatch({ type: "step.started", server: serverOf(event), session: data.sessionID, credential: data.credentialID, chosen: v ? v.current.account.id : null });
        }
    });
    Server.OnEvent("session.step.ended").Connect((event) => {
        const data = payloadOf(event);
        if (data && typeof data.sessionID === "string") {
            dispatch({ type: "step.ended", server: serverOf(event), session: data.sessionID, now: Date.now() });
        }
    });
    const failed = (event) => {
        const data = payloadOf(event);
        if (data && typeof data.sessionID === "string" && data.error) {
            dispatch({
                type: "step.failed",
                server: serverOf(event),
                session: data.sessionID,
                error: data.error,
                // Set for a retry: when core sends the step again.
                retryAt: typeof data.at === "number" ? data.at : undefined,
                now: Date.now(),
            });
        }
    };
    Server.OnEvent("session.step.failed").Connect(failed);
    // A call that ended may have changed what its account has left.
    const stale = (event) => dispatch({ type: "usage.stale", server: serverOf(event) });
    Server.OnEvent("session.step.ended").Connect(stale);
    // A conversation just opened may only now know a provider's accounts.
    Server.OnEvent("integration.updated").Connect(stale);
    Server.OnEvent("session.step.failed").Connect(stale);
    Server.OnEvent("session.retry.scheduled").Connect(failed);
    Server.OnEvent("session.execution.failed").Connect(failed);

    function clock(ms) {
        // The plugin engine has no time zone of its own: its `getHours()` is UTC.
        const d = new Date(ms + System.UtcOffset(ms) * 1000);
        return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
    }

    function untilText(until) {
        return I18n.T("limitedUntil", { time: clock(until) });
    }

    function methodText(method) {
        if (method === "oauth") {
            return I18n.T("methodOauth");
        }
        if (method === "key") {
            return I18n.T("methodKey");
        }
        // The one sign-in kept outside this app is the computer's own Claude Code session.
        if (method === "external") {
            return I18n.T("methodExternal");
        }
        return method;
    }

    // Why an account serves nothing yet, or null when it works.
    function problemText(integration, problem) {
        if (problem == null) {
            return null;
        }
        const kind = machine.problemKind(problem);
        if (kind === "expired") {
            return I18n.T("problemExpired");
        }
        // The other known reasons are Claude Code's.
        if (integration === "claude-agent" && kind === "missing") {
            return I18n.T("problemMissing");
        }
        if (integration === "claude-agent" && kind === "signedOut") {
            return I18n.T("problemSignedOut");
        }
        return problem || I18n.T("rotationNeedsAuth");
    }

    // The sign-in dialog, on Claude's own sign-ins for a Claude account.
    function reconnect(integration) {
        Commands.Run(integration === "claude-agent" ? "closecode.accounts.connect.claude" : "closecode.accounts.connect");
    }

    Object.assign(env, { ctx, I18n, Server, Dialog, Commands, System, Toast, machine, state, dispatch, changed, currentServer, methodText, problemText, reconnect, untilText });
    require("./sidebar")(env);
    require("./rotation")(env);
    require("./privacy")(env);

    function view(props) {
        const session = Sessions.Get(props.sessionId);
        const integration = integrationFor(session);
        if (!integration) {
            return null;
        }
        const server = currentServer();
        const list = machine.integrations(state, server, props.directory);
        if (list && !list[integration]) {
            // Schedules a later read only; it neither redraws nor writes now.
            dispatch({ type: "integrations.missing", server, directory: props.directory, integration });
            return null;
        }
        const current = list ? machine.current(state, server, props.sessionId, integration, list) : null;
        if (!current) {
            return null;
        }
        return { server, integration, list, current, session };
    }

    function pin(props, integration, credential) {
        Popover.Close();
        dispatch({ type: "pin", server: currentServer(), session: props.sessionId, integration, credential });
    }

    ctx.AddComposerPill({
        id: "account",
        order: 10,
        show(props) {
            changed.Version();
            const v = view(props);
            if (v == null) {
                return null;
            }
            const now = Date.now();
            const until = machine.limitedUntil(state, v.server, v.current.account.id, now);
            const chosen = v.current.account.label;
            // Core serves the session with another account than the chosen one: name it.
            const stand = machine.standIn(state, v.server, props.sessionId, v.integration, v.list, now);
            if (stand) {
                return {
                    label: I18n.T("pillMoved", { account: stand.label }),
                    icon: "refresh",
                    title: until != null ? I18n.T("pillMovedTitle", { account: chosen, time: clock(until) }) : I18n.T("pillServedTitle", { account: stand.label, chosen }),
                };
            }
            const warned = until != null || v.current.account.problem != null;
            const title = I18n.T("pillTitle", { provider: v.list[v.integration].name });
            return {
                label: chosen,
                icon: warned ? "warning" : "user",
                tone: warned ? "warning" : undefined,
                title: v.current.pinned ? title : `${title} · ${I18n.T("defaultAccount")}`,
            };
        },
        renderMenu(viewHandle, props) {
            const server = currentServer();
            return viewHandle.Memo(
                `accounts-menu-${props.sessionId}`,
                `${changed.Version()}:${search.Version()}:${I18n.Locale().id}:${server}`,
                () => {
                    const v = view(props);
                    if (v == null) {
                        return null;
                    }
                    const entry = v.list[v.integration];
                    const busy = machine.busy(state, server, props.sessionId);
                    const now = Date.now();
                    const usage = machine.usage(state, server, props.directory || "") || {};
                    const query = search.Text().trim().toLowerCase();
                    const shown = query === ""
                        ? entry.accounts
                        : entry.accounts.filter((a) => a.label.toLowerCase().includes(query) || a.id.toLowerCase().includes(query));
                    const children = [
                        ui.text(I18n.T("menuTitle", { provider: entry.name, count: entry.accounts.length }), Object.assign({ px: 8 }, HEAD), { key: "accounts-head" }),
                    ];
                    if (entry.accounts.length > SEARCH_FROM) {
                        children.push(ui.field({
                            key: "accounts-search",
                            editor: search,
                            placeholder: I18n.T("search"),
                            label: I18n.T("search"),
                            icon: "magnifying-glass",
                            clearable: true,
                            size: "small",
                            w: "full",
                        }));
                    }
                    const rows = shown.map((account, index) => {
                        const selected = account.id === v.current.account.id;
                        const until = machine.limitedUntil(state, server, account.id, now);
                        const apart = machine.needsDefault(state, server, account.id);
                        // Why it cannot serve now comes first, in place of how it signs in.
                        const trouble = account.problem != null ? I18n.T("rotationNeedsAuth") : apart ? I18n.T("rotationNeedsDefault") : until != null ? untilText(until) : null;
                        const detail = [
                            trouble,
                            index === 0 && query === "" ? I18n.T("defaultAccount") : null,
                            trouble == null ? methodText(account.method) : null,
                        ].filter((part) => part).join(" · ");
                        return ui.option({
                            direction: "row",
                            key: `accounts-row-${account.id}`,
                            label: account.label,
                            w: "full",
                            selected,
                            disabled: busy || apart,
                            hover: "surface-hover",
                            gap: 8,
                            align: "center",
                            px: 8,
                            py: 6,
                            radius: 6,
                            onPress: () => pin(props, v.integration, account.id),
                        }, [
                            ui.icon(trouble != null ? "warning" : selected ? "check" : `provider:${v.integration}`, {
                                size: 16,
                                color: trouble != null ? "status-warning" : selected ? "text-interactive" : "icon-weak",
                            }),
                            ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                                ui.text(account.label, ROW),
                                detail ? ui.text(detail, DETAIL) : null,
                            ]),
                            // What each account has left, as in the sidebar.
                            env.indicator(usage[account.id]),
                        ]);
                    });
                    children.push(ui.listbox({ key: "accounts-list", w: "full", maxH: LIST_MAX_H, scrollY: true, gap: 2, label: I18n.T("menuTitle", { provider: entry.name, count: entry.accounts.length }) }, rows.length > 0 ? rows : [ui.text(I18n.T("noMatch"), DETAIL, { key: "accounts-empty", px: 8, py: 6 })]));
                    const actions = [
                        ui.button({
                            key: "accounts-add",
                            text: I18n.T("add"),
                            size: "small",
                            onPress: () => {
                                Popover.Close();
                                Commands.Run("closecode.accounts.connect");
                            },
                        }),
                    ];
                    if (v.current.pinned) {
                        actions.push(ui.button({
                            key: "accounts-unpin",
                            text: I18n.T("useDefault"),
                            size: "small",
                            variant: "ghost",
                            disabled: busy,
                            onPress: () => pin(props, v.integration, null),
                        }));
                    }
                    children.push(ui.row({ key: "accounts-actions", w: "full", gap: 8, wrap: true, px: 8, pt: 4 }, actions));
                    return ui.col({ key: "accounts-panel", w: "full", gap: 6, pt: 6, px: 4, pb: 10 }, children);
                },
            );
        },
    });

    ctx.AddCommand({
        id: "pick",
        title: I18n.T("pickCommand"),
        description: I18n.T("pickDescription"),
        keywords: "account accounts switch credential login compte",
        section: "model",
        requiresSession: true,
        run: () => {
            const session = Sessions.Routed();
            if (session == null) {
                return false;
            }
            const v = view({ sessionId: session.id, directory: session.directory });
            if (v == null) {
                // The model's provider has no account yet.
                Commands.Run("closecode.accounts.connect");
                return null;
            }
            const entry = v.list[v.integration];
            const now = Date.now();
            task.spawn(async () => {
                const picked = await Dialog.SelectAsync({
                    title: I18n.T("menuTitle", { provider: entry.name, count: entry.accounts.length }),
                    options: entry.accounts.filter((account) => !machine.needsDefault(state, v.server, account.id)).map((account) => {
                        const until = machine.limitedUntil(state, v.server, account.id, now);
                        const detail = [methodText(account.method), until != null ? untilText(until) : null].filter((part) => part).join(" · ");
                        return { value: account.id, label: account.label, description: detail };
                    }),
                    value: v.current.account.id,
                });
                if (picked) {
                    pin({ sessionId: session.id }, v.integration, picked);
                }
            });
            return null;
        },
    });
});
