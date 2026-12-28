// Fork (see FORK.md): the first part of Settings › Accounts (the Providers page, which goes on with the
// ways to add an account). Every connected account, all providers together, in the order they take
// over a session whose account reached a limit (`GET` / `PUT /api/experimental/rotation`, read by
// `packages/core/src/account-rotation.ts`). Accounts are reordered by dragging them, or with the arrows beside each;
// a switch per account keeps it out of the automatic switch (it stays available in the composer's account pill),
// and menus choose the model, and its reasoning level, an account serves when it takes over from another provider's
// account. A switch at the top turns automatic switching off altogether. Every change is saved at once.

const ui = require("@opencode/ui");

const NAME = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", weight: "medium", truncate: true, shrink: true, minW: 0 });
const DETAIL = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0 });
const MUTED = Object.freeze({ size: 13, lineHeight: 18, color: "text-muted", w: "full", wrap: true });
const RANK = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", tabular: true });
const DRAG_GROUP = "closecode-rotation";
// An account's model menu value for "the provider's first model".
const DEFAULT_MODEL = "";
// The page reads the rotation again when it is shown after this long, since limits come and go.
const STALE_MS = 30 * 1000;

module.exports = function install(env) {
    const { ctx, I18n, Server, machine, state, currentServer, methodText, problemText, reconnect, untilText } = env;
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const changed = ctx.CreateSignal();
    const models = require("./models")(I18n);

    // `phase`: idle (nothing read yet), loading, ready, failed. `info`: the server's rotation. `saving`: a save runs.
    const store = { phase: "idle", info: null, error: null, readAt: 0, saving: false, dragging: null };
    let disposed = false;
    ctx.Disposing.Connect(() => {
        disposed = true;
    });

    function redraw() {
        if (!disposed) {
            changed.Fire();
        }
    }

    function failure(res) {
        if (!res) {
            return I18n.T("requestFailed");
        }
        const json = res.json && typeof res.json === "object" ? res.json : null;
        return (json && (json.message || (json.error && json.error.message))) || res.error || `HTTP ${res.status}`;
    }

    async function load() {
        store.phase = store.info ? "ready" : "loading";
        store.readAt = Date.now();
        redraw();
        const res = await Server.RequestAsync("GET", "/api/experimental/rotation");
        if (disposed) {
            return;
        }
        if (res && res.ok && res.json && res.json.data) {
            store.info = res.json.data;
            store.phase = "ready";
            store.error = null;
        } else if (!store.info) {
            store.phase = "failed";
            store.error = failure(res);
        }
        redraw();
    }

    // Saves `next` (the whole rotation), shown at once and rolled back when the server refuses it.
    async function save(next) {
        const previous = store.info;
        store.info = next;
        store.saving = true;
        redraw();
        const res = await Server.RequestAsync("PUT", "/api/experimental/rotation", {
            enabled: next.enabled,
            spread: next.spread,
            entries: next.entries.map((entry) => {
                const setting = { credentialID: entry.credentialID, enabled: entry.enabled };
                if (entry.model) {
                    setting.model = entry.model;
                }
                return setting;
            }),
        });
        store.saving = false;
        if (disposed) {
            return;
        }
        if (res && res.ok && res.json && res.json.data) {
            store.info = res.json.data;
        } else {
            store.info = previous;
            Toast.Error(I18n.T("rotationSaveFailed"), failure(res));
        }
        redraw();
    }

    function withEntries(entries) {
        return Object.assign({}, store.info, { entries });
    }

    function move(from, to) {
        const entries = store.info.entries.slice();
        if (from < 0 || from >= entries.length || to < 0 || to >= entries.length || from === to) {
            return;
        }
        const [entry] = entries.splice(from, 1);
        entries.splice(to, 0, entry);
        task.spawn(() => save(withEntries(entries)));
    }

    function update(index, patch) {
        const entries = store.info.entries.slice();
        entries[index] = Object.assign({}, entries[index], patch);
        if (patch.model === null) {
            delete entries[index].model;
        }
        task.spawn(() => save(withEntries(entries)));
    }

    // A dragged account dropped on another one: before or after it, as the pointer says.
    function drop(target, event) {
        const entries = store.info.entries;
        const from = entries.findIndex((entry) => entry.credentialID === (event && event.data));
        const over = entries.findIndex((entry) => entry.credentialID === target);
        store.dragging = null;
        if (from === -1 || over === -1 || from === over) {
            redraw();
            return;
        }
        const after = event && event.placement === "after";
        // Removing the dragged account first shifts the accounts below it up by one.
        const to = (after ? over + 1 : over) - (from < over ? 1 : 0);
        move(from, Math.max(0, Math.min(entries.length - 1, to)));
    }

    function modelKey(ref) {
        return ref ? `${ref.providerID}/${ref.id}` : DEFAULT_MODEL;
    }

    // What the account serves with, on a line of its own under its name.
    function modelMenu(entry, index) {
        const choices = (store.info.models && store.info.models[entry.integrationID]) || [];
        if (choices.length === 0) {
            return null;
        }
        const options = [{ value: DEFAULT_MODEL, label: I18n.T("rotationModelDefault", { model: models.plain(choices[0].name) }) }];
        for (const choice of choices) {
            options.push({ value: modelKey(choice.ref), label: models.label(choice.name) });
        }
        // A model its provider no longer lists: shown until the user picks another.
        if (!options.some((option) => option.value === modelKey(entry.model))) {
            options.push({ value: modelKey(entry.model), label: entry.model.id });
        }
        const used = entry.model ? choices.find((choice) => modelKey(choice.ref) === modelKey(entry.model)) : choices[0];
        const off = store.saving || !entry.enabled;
        const reasoning = models.levels(`rotation-reasoning-${entry.credentialID}`, used && used.variants, entry.model && entry.model.variant, off, (variant) => {
            // A level belongs to a model: picking one keeps the account on the model shown.
            update(index, { model: Object.assign({}, used.ref, variant ? { variant } : {}) });
        });
        return ui.row({ key: `rotation-serves-${entry.credentialID}`, w: "full", align: "center", gap: 8, pl: 44 }, [ui.text(I18n.T("rotationModel"), DETAIL), ui.select({
            key: `rotation-model-${entry.credentialID}`,
            label: I18n.T("rotationModel"),
            value: modelKey(entry.model),
            options,
            disabled: off,
            w: 260,
            shrink: true,
            minW: 120,
            onChange: (event) => {
                if (!event || typeof event.value !== "string" || event.value === modelKey(entry.model)) {
                    return;
                }
                const chosen = choices.find((choice) => modelKey(choice.ref) === event.value);
                update(index, { model: chosen ? chosen.ref : null });
            },
        }), reasoning && ui.text(I18n.T("reasoning"), DETAIL), reasoning]);
    }

    // The account's problem in full: the rotation only says there is one.
    function problemOf(entry) {
        if (!entry.needsAuth) {
            return null;
        }
        const list = machine.integrations(state, currentServer(), "");
        const known = list && list[entry.integrationID];
        const account = known && known.accounts.find((a) => a.id === entry.credentialID);
        return problemText(entry.integrationID, (account && account.problem) || "");
    }

    function status(entry, now) {
        if (entry.needsAuth) {
            return ui.badge({ key: `rotation-auth-${entry.credentialID}`, text: I18n.T("rotationNeedsAuth"), variant: "warning" });
        }
        if (typeof entry.limitedUntil === "number" && entry.limitedUntil > now) {
            return ui.badge({ key: `rotation-limit-${entry.credentialID}`, text: untilText(entry.limitedUntil), variant: "warning" });
        }
        if (!entry.enabled) {
            return ui.badge({ key: `rotation-off-${entry.credentialID}`, text: I18n.T("rotationOff"), variant: "subtle" });
        }
        return null;
    }

    function row(entry, index, count, now) {
        const busy = store.saving;
        const dragged = store.dragging === entry.credentialID;
        const detail = [entry.provider, methodText(entry.method)];
        const problem = problemOf(entry);
        const head = ui.row({ key: `rotation-head-${entry.credentialID}`, w: "full", gap: 10, align: "center" }, [
            ui.icon("grip", { size: 14, color: "icon-weak" }),
            ui.text(String(index + 1), RANK),
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                ui.row({ gap: 6, align: "center", minW: 0 }, [ui.text(entry.label, NAME), status(entry, now)]),
                ui.text(detail.join(" · "), DETAIL),
                problem != null ? ui.text(problem, Object.assign({}, DETAIL, { truncate: false, wrap: true })) : null,
            ]),
            problem != null
                ? ui.button({
                    key: `rotation-reconnect-${entry.credentialID}`,
                    text: I18n.T("reconnect"),
                    size: "small",
                    variant: "neutral",
                    onPress: () => reconnect(entry.integrationID),
                })
                : null,
            ui.iconButton({
                key: `rotation-up-${entry.credentialID}`,
                icon: "move-up",
                label: I18n.T("rotationUp"),
                size: "small",
                variant: "ghost",
                disabled: busy || index === 0,
                onPress: () => move(index, index - 1),
            }),
            ui.iconButton({
                key: `rotation-down-${entry.credentialID}`,
                icon: "move-down",
                label: I18n.T("rotationDown"),
                size: "small",
                variant: "ghost",
                disabled: busy || index === count - 1,
                onPress: () => move(index, index + 1),
            }),
            ui.iconButton({
                key: `rotation-account-${entry.credentialID}`,
                icon: "settings-gear",
                label: I18n.T("accountSettings", { account: entry.label }),
                help: I18n.T("accountSettings", { account: entry.label }),
                size: "small",
                variant: "ghost",
                onPress: () => env.openAccount(entry.integrationID, entry.credentialID),
            }),
            ui.switch({
                key: `rotation-switch-${entry.credentialID}`,
                label: I18n.T("rotationSwitch", { account: entry.label }),
                checked: entry.enabled,
                disabled: busy,
                onChange: (event) => update(index, { enabled: event != null && event.checked === true }),
            }),
        ]);
        const content = ui.col({
            key: `rotation-row-${entry.credentialID}`,
            w: "full",
            gap: 6,
            px: 12,
            py: 10,
            opacity: dragged ? 0.5 : entry.enabled ? 1 : 0.7,
        }, [head, problem != null ? null : modelMenu(entry, index)]);
        return ui.dropZone({
            key: `rotation-drop-${entry.credentialID}`,
            group: DRAG_GROUP,
            w: "full",
            disabled: busy,
            onDrop: (event) => drop(entry.credentialID, event),
        }, [
            ui.dragItem({
                key: `rotation-drag-${entry.credentialID}`,
                group: DRAG_GROUP,
                data: entry.credentialID,
                w: "full",
                disabled: busy,
                onDragStart: () => {
                    store.dragging = entry.credentialID;
                    redraw();
                },
                onDragEnd: () => {
                    store.dragging = null;
                    redraw();
                },
            }, [content]),
        ]);
    }

    function list(now) {
        const entries = store.info.entries;
        if (entries.length === 0) {
            return ui.col({ key: "rotation-empty", w: "full", px: 20, py: 16, fill: "surface-1", border: "border-weak", radius: 8 }, [
                ui.text(I18n.T("rotationEmpty"), MUTED),
            ]);
        }
        const rows = [];
        entries.forEach((entry, index) => {
            if (index > 0) {
                rows.push(ui.divider({ key: `rotation-sep-${entry.credentialID}` }));
            }
            rows.push(row(entry, index, entries.length, now));
        });
        return ui.col({ key: "rotation-list", w: "full", fill: "surface-1", border: "border-weak", radius: 8 }, rows);
    }

    function body() {
        if (store.phase === "loading" || store.phase === "idle") {
            return ui.shimmer(I18n.T("loading"), MUTED);
        }
        if (store.phase === "failed") {
            return ui.col({ key: "rotation-failed", w: "full", gap: 8, align: "start" }, [
                ui.text(store.error || I18n.T("requestFailed"), MUTED),
                ui.button({ key: "rotation-retry", text: I18n.T("rotationRetry"), size: "small", variant: "neutral", onPress: () => task.spawn(load) }),
            ]);
        }
        const now = Date.now();
        const info = store.info;
        // Nothing to order yet: only the way to start.
        if (info.entries.length === 0) {
            return list(now);
        }
        return ui.col({ key: "rotation-body", w: "full", gap: 28 }, [
            ui.settingsList({ key: "rotation-master" }, [
                ui.settingsRow(
                    {
                        id: "rotation-enabled",
                        title: I18n.T("rotationEnabled"),
                        description: I18n.T("rotationEnabledDescription"),
                    },
                    ui.switch({
                        key: "rotation-enabled-switch",
                        label: I18n.T("rotationEnabled"),
                        checked: info.enabled,
                        disabled: store.saving,
                        onChange: (event) => task.spawn(() => save(Object.assign({}, info, { enabled: event != null && event.checked === true }))),
                    }),
                ),
                ui.settingsRow(
                    {
                        id: "rotation-spread",
                        title: I18n.T("rotationSpread"),
                        description: I18n.T("rotationSpreadDescription"),
                    },
                    ui.switch({
                        key: "rotation-spread-switch",
                        label: I18n.T("rotationSpread"),
                        checked: info.spread,
                        disabled: store.saving,
                        onChange: (event) => task.spawn(() => save(Object.assign({}, info, { spread: event != null && event.checked === true }))),
                    }),
                ),
            ]),
            ui.col({ key: "rotation-order", w: "full", gap: 12 }, [
                ui.row({ key: "rotation-toolbar", w: "full", gap: 8, align: "center" }, [
                    ui.col({ grow: 1, shrink: true, minW: 0 }, [ui.text(I18n.T("rotationOrder"), Object.assign({}, NAME, { truncate: false }))]),
                    ui.iconButton({
                        key: "rotation-refresh",
                        icon: "refresh",
                        label: I18n.T("rotationRefresh"),
                        size: "small",
                        variant: "ghost",
                        onPress: () => task.spawn(load),
                    }),
                ]),
                ui.col({ key: "rotation-list-wrap", w: "full", opacity: info.enabled ? 1 : 0.6 }, [list(now)]),
                ui.text(I18n.T("rotationHint"), MUTED),
            ]),
        ]);
    }

    // What changes the rotation: accounts added, renamed or removed, and limits set or lifted by a step.
    const stale = () => {
        if (store.phase === "ready") {
            task.spawn(load);
        }
    };
    Server.OnEvent("credential.updated").Connect(stale);
    Server.OnEvent("integration.updated").Connect(stale);
    Server.OnEvent("session.retry.scheduled").Connect(stale);
    Server.OnEvent("session.step.failed").Connect(stale);

    ctx.AddSettingsPage({
        id: "accounts",
        icon: "user",
        title: I18n.T("rotationTitle"),
        description: I18n.T("rotationDescription"),
        entries: [{
            id: "accounts-rotation",
            title: I18n.T("rotationTitle"),
            keywords: "accounts rotation order switch limit quota chatgpt claude deepseek comptes ordre bascule limite quota",
        }],
        render: (view) => {
            if (store.phase === "idle" || Date.now() - store.readAt > STALE_MS) {
                task.spawn(load);
            }
            // Where the reason an account waits for its sign-in comes from.
            env.dispatch({ type: "integrations.fetch", server: currentServer(), directory: "", force: false });
            return view.Memo("accounts-rotation-page", `${changed.Version()}:${env.changed.Version()}:${I18n.Locale().id}`, () =>
                ui.col({ key: "accounts-rotation-page", w: "full" }, [body()]),
            );
        },
    });

    ctx.AddCommand({
        id: "closecode.accounts.rotation",
        title: I18n.T("rotationCommand"),
        keywords: "accounts rotation order comptes ordre bascule automatique",
        group: I18n.T("rotationTitle"),
        run: () => {
            store.phase = "idle";
            Layout.OpenSettings("accounts");
        },
    });
};
