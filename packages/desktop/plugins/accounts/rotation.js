// Fork (see FORK.md): the first part of Settings › Accounts (the Providers page, which goes on with the
// ways to add an account). Every connected account, all providers together, in the order they take
// over a session whose account reached a limit (`GET` / `PUT /api/experimental/rotation`, read by
// `packages/core/src/account-rotation.ts`). Accounts are reordered by dragging them, or with the arrows beside each;
// a switch per account keeps it out of the automatic switch (it stays available in the composer's account pill),
// and one menu chooses the model, and its reasoning level, an account serves when it takes over from another provider's
// account. A switch at the top turns automatic switching off altogether. Every change is saved at once.

const ui = require("@opencode/ui");

const NAME = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", weight: "medium", truncate: true, shrink: true, minW: 0 });
const DETAIL = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0 });
const MUTED = Object.freeze({ size: 13, lineHeight: 18, color: "text-muted", w: "full", wrap: true });
const RANK = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", tabular: true });
const SERVES = Object.freeze({ size: 13, lineHeight: 16, color: "text-strong", truncate: true, shrink: true, minW: 0 });
// The model of every account starts at the same place, whatever the length of its name.
const SERVES_W = 216;
const DRAG_GROUP = "closecode-rotation";
// An account's model menu value for "the provider's first model".
const DEFAULT_MODEL = "";
// The page reads the rotation again when it is shown after this long, since limits come and go.
const STALE_MS = 30 * 1000;

module.exports = function install(env) {
    const { ctx, I18n, Server, machine, state, currentServer, methodText, problemText, reconnect, untilText } = env;
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const Menu = ctx.GetService("Menu");
    const changed = ctx.CreateSignal();
    const models = require("./models")(I18n, ctx, redraw);
    const providers = require("./providers")({ ctx, I18n, Server, currentServer, redraw, failure });

    // `phase`: idle (nothing read yet), loading, ready, failed. `info`: the server's rotation. `saving`: a save runs.
    const store = { phase: "idle", info: null, error: null, readAt: 0, saving: false, dragging: null };
    // Counts the saves: an answer read before one would show the order it replaced.
    let turn = 0;
    let sharing = false;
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
        const started = turn;
        const res = await Server.RequestAsync("GET", "/api/experimental/rotation");
        if (disposed || started !== turn) {
            return;
        }
        if (res && res.ok && res.json && res.json.data) {
            shown(res.json.data);
            store.phase = "ready";
            store.error = null;
        } else if (!store.info) {
            store.phase = "failed";
            store.error = failure(res);
        }
        redraw();
    }

    // The page and the rest of the plugin show the same limits.
    function shown(info) {
        store.info = info;
        env.dispatch({ type: "rotation.loaded", server: currentServer(), info });
    }

    // Saves `patch` (the parts of the rotation that change), shown at once and rolled back when the server refuses it.
    async function save(patch) {
        const previous = store.info;
        store.info = Object.assign({}, previous, patch);
        store.saving = true;
        turn += 1;
        redraw();
        const body = !patch.entries ? patch : {
            entries: patch.entries.map((entry) => Object.assign({ credentialID: entry.credentialID, enabled: entry.enabled }, entry.model ? { model: entry.model } : {})),
        };
        const res = await Server.RequestAsync("PUT", "/api/experimental/rotation", body);
        store.saving = false;
        turn += 1;
        if (disposed) {
            return;
        }
        if (res && res.ok && res.json && res.json.data) {
            shown(res.json.data);
        } else {
            store.info = previous;
            Toast.Error(I18n.T("rotationSaveFailed"), failure(res));
        }
        redraw();
    }

    // Tells the server which models are switched off in Settings › Models: an account that takes over passes over them.
    env.shareHidden = async () => {
        const server = currentServer();
        const saved = machine.hidden(state, server);
        const wanted = saved && !sharing ? models.hidden(saved) : null;
        const list = (refs) => refs.map(models.keyOf).sort().join();
        if (!wanted || list(wanted) === list(saved)) {
            return;
        }
        sharing = true;
        const res = await Server.RequestAsync("PUT", "/api/experimental/rotation", { hidden: wanted });
        sharing = false;
        if (res && res.ok && res.json && res.json.data) {
            env.dispatch({ type: "rotation.loaded", server, info: res.json.data });
        }
    };
    ctx.GetService("Models").Changed.Connect(() => task.spawn(env.shareHidden));

    function move(from, to) {
        const entries = store.info.entries.slice();
        if (from < 0 || from >= entries.length || to < 0 || to >= entries.length || from === to) {
            return;
        }
        const [entry] = entries.splice(from, 1);
        entries.splice(to, 0, entry);
        task.spawn(() => save({ entries }));
    }

    function update(index, patch) {
        const entries = store.info.entries.slice();
        entries[index] = Object.assign({}, entries[index], patch);
        if (patch.model === null) {
            delete entries[index].model;
        }
        task.spawn(() => save({ entries }));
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

    // What the account serves with, in one control as in the composer: the model, its level when one was chosen, and
    // a menu for both.
    function modelMenu(entry, index) {
        const choices = (store.info.models && store.info.models[entry.integrationID]) || [];
        if (choices.length === 0) {
            return null;
        }
        const current = modelKey(entry.model);
        const used = entry.model ? choices.find((choice) => modelKey(choice.ref) === current) : choices[0];
        // A model its provider no longer lists shows by its id until the user picks another.
        const name = used ? models.plain(used.name) : entry.model.id;
        const byDefault = I18n.T("rotationModelDefault", { model: models.plain(choices[0].name) });
        const variants = (used && used.variants) || [];
        const variant = entry.model && variants.includes(entry.model.variant) ? entry.model.variant : null;
        const level = variant ? models.level(variant) : I18n.T("reasoningDefault");
        const reasoning = I18n.T("rotationReasoning", { level });
        const described = [I18n.T("rotationServes", { model: entry.model ? name : byDefault })].concat(variants.length > 0 ? [reasoning] : []).join(" · ");
        const off = store.saving || !entry.enabled;
        const key = `rotation-model-${entry.credentialID}`;
        const choose = async () => {
            const options = [{ value: DEFAULT_MODEL, label: byDefault }]
                .concat(models.offered(choices, current).map((choice) => ({ value: modelKey(choice.ref), label: models.label(choice.name) })));
            if (!options.some((option) => option.value === current)) {
                options.push({ value: current, label: name });
            }
            const picked = await Menu.OpenAsync({
                anchorKey: key,
                label: I18n.T("rotationModel"),
                // The menu's own width leaves the checked row too little room beside its check, which cuts a long name: allow
                // 7 points a character and the row's padding and check.
                minWidth: Math.min(420, Math.max(SERVES_W, 56 + 7 * Math.max(...options.map((option) => option.label.length)))),
                items: [{ kind: "group", title: I18n.T("rotationModel") }]
                    .concat(options.map((option) => ({ id: `model:${option.value}`, title: option.label, checked: option.value === current })))
                    .concat(variants.length === 0 ? [] : [
                        { kind: "separator" },
                        {
                            id: "reasoning",
                            title: reasoning,
                            children: [{ id: "level:", title: I18n.T("reasoningDefault"), checked: variant === null }]
                                .concat(variants.map((id) => ({ id: `level:${id}`, title: models.level(id), checked: id === variant }))),
                        },
                    ]),
            });
            if (picked && picked.startsWith("model:") && picked !== `model:${current}`) {
                const chosen = choices.find((choice) => `model:${modelKey(choice.ref)}` === picked);
                update(index, { model: chosen ? chosen.ref : null });
            }
            if (picked && picked.startsWith("level:") && picked !== `level:${variant || ""}`) {
                // A level belongs to a model: picking one keeps the account on the model shown.
                const wanted = picked.slice("level:".length);
                update(index, { model: Object.assign({}, used.ref, wanted ? { variant: wanted } : {}) });
            }
        };
        return ui.row({
            key,
            role: "button",
            label: described,
            help: described,
            h: 24,
            maxW: SERVES_W,
            minW: 0,
            shrink: true,
            px: 8,
            gap: 4,
            align: "center",
            radius: 4,
            hover: "surface-hover",
            press: "surface-press",
            hoverTransition: "instant",
            menuTrigger: true,
            disabled: off,
            onPress: choose,
        }, [
            ui.text(name, SERVES),
            variant ? ui.text(level, Object.assign({}, SERVES, { color: "text-muted", shrink: false })) : null,
            ui.icon("select-chevron", { size: 16, color: "icon-weak" }),
        ]);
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
        const problem = problemOf(entry);
        const note = problem != null ? problem : entry.needsDefault ? I18n.T("rotationNeedsDefaultHelp") : null;
        const rankW = count > 9 ? 16 : 8;
        const step = (key, icon, label, to) => ui.iconButton({
            key: `rotation-${key}-${entry.credentialID}`,
            icon,
            label: I18n.T(label),
            help: I18n.T(label),
            w: 20,
            h: 16,
            size: "small",
            variant: "ghost-muted",
            disabled: busy || to < 0 || to >= count,
            onPress: () => move(index, to),
        });
        const head = ui.row({ key: `rotation-head-${entry.credentialID}`, w: "full", gap: 10, align: "center" }, [
            ui.icon("grip", { size: 14, color: "icon-weak" }),
            ui.text(String(index + 1), Object.assign({}, RANK, { minW: rankW })),
            ui.icon(`provider:${entry.integrationID}`, { size: 16, color: "icon-base" }),
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, [ui.text(entry.label, NAME), status(entry, now)]),
                ui.text([entry.provider, methodText(entry.method)].join(" · "), DETAIL),
            ]),
            ui.row({ key: `rotation-serves-${entry.credentialID}`, w: "32%", maxW: SERVES_W, align: "center" }, [
                problem == null
                    ? modelMenu(entry, index)
                    : ui.button({
                        key: `rotation-reconnect-${entry.credentialID}`,
                        text: I18n.T("reconnect"),
                        size: "small",
                        variant: "neutral",
                        ml: 8,
                        onPress: () => reconnect(entry.integrationID),
                    }),
            ]),
            // Dragging is the usual way: the arrows show while the row is hovered or holds the focus.
            ui.col({ key: `rotation-steps-${entry.credentialID}`, revealOnHover: true }, [
                step("up", "move-up", "rotationUp", index - 1),
                step("down", "move-down", "rotationDown", index + 1),
            ]),
            ui.iconButton({
                key: `rotation-account-${entry.credentialID}`,
                icon: "settings-gear",
                label: I18n.T("accountSettings", { account: entry.label }),
                help: I18n.T("accountSettings", { account: entry.label }),
                size: "small",
                variant: "ghost-muted",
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
            hoverGroup: true,
            opacity: dragged ? 0.5 : entry.enabled ? 1 : 0.7,
        }, [
            head,
            note != null ? ui.col({ w: "full", pl: 60 + rankW }, [ui.text(note, Object.assign({}, DETAIL, { truncate: false, wrap: true, w: "full" }))]) : null,
        ]);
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
                        onChange: (event) => task.spawn(() => save({ enabled: event != null && event.checked === true })),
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
                        onChange: (event) => task.spawn(() => save({ spread: event != null && event.checked === true })),
                    }),
                ),
                ui.settingsRow(
                    {
                        id: "rotation-handoff",
                        title: I18n.T("rotationHandoff"),
                        description: I18n.T("rotationHandoffDescription"),
                    },
                    ui.switch({
                        key: "rotation-handoff-switch",
                        label: I18n.T("rotationHandoff"),
                        checked: info.handoff === true,
                        disabled: store.saving,
                        onChange: (event) => task.spawn(() => save({ handoff: event != null && event.checked === true })),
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
        }, {
            id: "providers",
            title: I18n.T("providersTitle"),
            keywords: "api provider custom openai anthropic compatible base url key fournisseur personnalisé clé passerelle gateway",
        }],
        render: (view) => {
            if (store.phase === "idle" || Date.now() - store.readAt > STALE_MS) {
                task.spawn(load);
            }
            // Where the reason an account waits for its sign-in comes from.
            env.dispatch({ type: "integrations.fetch", server: currentServer(), directory: "", force: false });
            return view.Memo("accounts-rotation-page", `${changed.Version()}:${env.changed.Version()}:${providers.version()}:${I18n.Locale().id}`, () =>
                ui.col({ key: "accounts-rotation-page", w: "full", gap: 28 }, [body(), providers.section()]),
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
