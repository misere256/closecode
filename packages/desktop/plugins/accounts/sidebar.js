// Fork (see FORK.md): the Accounts section at the foot of the sidebar and each account's own
// settings dialog. A row per stored account names it and its provider, with a meter per limit
// window (ChatGPT: 5-hour and weekly; an API key: what its last call left of the per-minute
// limit), as the account's last answers reported them, and a button to the account's settings. Those settings hold only what belongs to the
// account: its name, its connection, its usage, whether it is its provider's default, removing
// it. Instructions, MCP servers and skills apply to every account: they stay in the app's
// settings and the project's files.

const ui = require("@opencode/ui");

const HEAD = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", tracking: 0.05 });
const NAME = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", truncate: true, shrink: true, minW: 0 });
const SMALL = Object.freeze({ size: 11, lineHeight: 14, color: "text-weak", truncate: true, shrink: true, minW: 0 });
const FIGURE = Object.freeze({ size: 11, lineHeight: 14, color: "text-weak", tabular: true });
const BODY = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong" });
const MUTED = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak" });
// Paragraphs in the account dialog: full width so they wrap inside it instead of running past it.
const PARA = Object.freeze(Object.assign({}, MUTED, { w: "full", wrap: true }));
// A meter turns to the warning color past this share, and to the danger color when full.

module.exports = function install(env) {
    const { ctx, I18n, Server, Dialog, Commands, machine, state, dispatch, changed, currentServer, methodText, problemText, reconnect, untilText } = env;
    const rename = ctx.CreateEditor("");

    function roundInt(n) {
        return Math.floor(n + 0.5);
    }

    function durationText(untilMs, nowMs) {
        const minutes = Math.max(1, Math.floor((untilMs - nowMs) / 60000));
        if (minutes >= 1440) {
            return I18n.T("inDays", { days: Math.floor(minutes / 1440), hours: Math.floor((minutes % 1440) / 60) });
        }
        if (minutes >= 60) {
            return I18n.T("inHours", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
        }
        return I18n.T("inMinutes", { minutes });
    }

    function windowLabel(w) {
        const name = windowName(w);
        return w.model == null ? name : I18n.T("windowModel", { window: name, model: w.model });
    }

    function windowName(w) {
        if (w.kind === "requests") {
            return I18n.T("windowRequests");
        }
        if (w.kind.endsWith("tokens")) {
            return I18n.T("windowTokens");
        }
        const minutes = w.windowMinutes;
        if (minutes == null) {
            return w.kind === "primary" ? I18n.T("windowPrimary") : I18n.T("windowSecondary");
        }
        if (minutes >= 10080 && minutes % 10080 === 0) {
            return I18n.T("windowWeek");
        }
        if (minutes >= 1440) {
            return I18n.T("windowDays", { days: roundInt(minutes / 1440) });
        }
        return I18n.T("windowHours", { hours: roundInt(minutes / 60) });
    }

    // An 4-point track filled to the window's share: neutral, then warning, then danger when full.
    function track(percent, h) {
        const f = Math.min(Math.max(percent / 100, 0), 1);
        const ink = percent >= 100 ? "status-danger-strong" : percent >= machine.WARN_FROM ? "status-warning" : "surface-inverse";
        return ui.row({ w: "full", h, radius: h / 2, fill: "surface-3", clip: true }, [
            f > 0 ? ui.box({ h, grow: f, fill: ink }) : null,
            f < 1 ? ui.spacer({ grow: 1 - f }) : null,
        ]);
    }

    // A prepaid account's balance: "110.00 CNY · 2.50 USD".
    function balanceText(usage) {
        if (!usage || usage.balances.length === 0) {
            return null;
        }
        return I18n.T("balance", { amount: usage.balances.map((b) => `${b.total.toFixed(2)} ${b.currency}`).join(" · ") });
    }

    // In the sidebar's narrow column (`compact`), "42 % · 1 h 59 min": the full sentence would hide the window's name.
    function meter(w, now, key, compact) {
        const percent = roundInt(w.usedPercent);
        const figure = [compact ? `${percent} %` : I18n.T("used", { percent })];
        if (w.resetsAt != null && w.resetsAt > now) {
            const duration = durationText(w.resetsAt, now);
            figure.push(compact ? duration : I18n.T("resets", { duration }));
        }
        return ui.col({ key, w: "full", gap: 3 }, [
            ui.row({ w: "full", gap: 6, align: "center" }, [
                ui.text(windowLabel(w), SMALL),
                ui.spacer({ grow: 1 }),
                ui.text(figure.join(" · "), FIGURE),
            ]),
            track(w.usedPercent, 4),
        ]);
    }

    // Every stored account the server lists, its provider's default first, providers in its order.
    function accountsOf(list) {
        const out = [];
        for (const id of Object.keys(list)) {
            const entry = list[id];
            entry.accounts.forEach((account, index) => {
                out.push({ account, integration: id, provider: entry.name, isDefault: index === 0 });
            });
        }
        return out;
    }

    env.accountsOf = accountsOf;

    function openSettings(server, directory, row) {
        rename.SetText("");
        dispatch({ type: "dialog.open", server, directory, credential: row.account.id, integration: row.integration });
    }

    // The same dialog, from the accounts' list in the settings.
    env.openAccount = (integration, credential) => {
        const server = currentServer();
        dispatch({ type: "integrations.fetch", server, directory: "", force: false });
        dispatch({ type: "usage.fetch", server, directory: "", force: false });
        openSettings(server, "", { account: { id: credential }, integration });
    };

    function accountRow(server, directory, row, usage, now) {
        const until = machine.limitedUntil(state, server, row.account.id, now);
        const waiting = row.account.problem != null;
        const warned = waiting || until != null;
        const meters = machine.meters(usage);
        const detail = waiting ? [I18n.T("rotationNeedsAuth"), row.provider] : [row.provider];
        if (usage && usage.plan) {
            detail.push(usage.plan);
        }
        if (row.isDefault) {
            detail.push(I18n.T("defaultAccount"));
        }
        if (until != null) {
            detail.push(untilText(until));
        }
        return ui.col({ key: `accounts-side-${row.account.id}`, w: "full", gap: 6, px: 8, py: 6, radius: 6 }, [
            ui.row({ w: "full", gap: 6, align: "center" }, [
                ui.icon(warned ? "warning" : "user", { size: 14, color: warned ? "status-warning" : "icon-weak" }),
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
                    ui.text(row.account.label, NAME),
                    ui.text(detail.join(" · "), SMALL),
                ]),
                ui.iconButton({
                    key: `accounts-side-settings-${row.account.id}`,
                    icon: "settings-gear",
                    size: "small",
                    variant: "ghost-muted",
                    label: I18n.T("accountSettings", { account: row.account.label }),
                    help: I18n.T("accountSettings", { account: row.account.label }),
                    onPress: () => openSettings(server, directory, row),
                }),
            ]),
            balanceText(usage) != null ? ui.text(balanceText(usage), Object.assign({}, FIGURE, { pl: 20 })) : null,
            meters.length > 0
                ? ui.col({ w: "full", gap: 6, pl: 20 }, meters.map((w, i) => meter(w, now, `accounts-side-${row.account.id}-m${i}`, true)))
                : null,
        ]);
    }

    ctx.AddSlot({
        id: "accounts",
        at: "sidebar.footer",
        order: 10,
        render(view, props) {
            const server = currentServer();
            const directory = props.directory || "";
            return view.Memo(
                "accounts-sidebar",
                `${changed.Version()}:${I18n.Locale().id}:${server}:${directory}`,
                () => {
                    dispatch({ type: "integrations.fetch", server, directory, force: false });
                    dispatch({ type: "usage.fetch", server, directory, force: false });
                    const list = machine.integrations(state, server, directory);
                    const usage = machine.usage(state, server, directory) || {};
                    const rows = list ? accountsOf(list) : [];
                    const now = Date.now();
                    const head = ui.row({ key: "accounts-side-head", w: "full", gap: 6, align: "center", px: 8 }, [
                        ui.text(I18n.T("sidebarTitle", { count: rows.length }), HEAD),
                        ui.spacer({ grow: 1 }),
                        ui.iconButton({
                            key: "accounts-side-add",
                            icon: "plus-small",
                            size: "small",
                            variant: "ghost-muted",
                            label: I18n.T("add"),
                            help: I18n.T("add"),
                            onPress: () => Commands.Run("closecode.accounts.connect"),
                        }),
                    ]);
                    const body = rows.length > 0
                        ? rows.map((row) => accountRow(server, directory, row, usage[row.account.id], now))
                        : [ui.text(list ? I18n.T("noAccounts") : I18n.T("loading"), Object.assign({}, MUTED, { key: "accounts-side-empty", px: 8 }))];
                    return ui.col({ key: "accounts-side", w: "full", gap: 2 }, [head].concat(body));
                },
            );
        },
    });

    function settingsBody(view) {
        const d = state.dialog;
        if (d.kind !== "open") {
            return null;
        }
        const list = machine.integrations(state, d.server, d.directory);
        const entry = list ? list[d.integration] : null;
        const index = entry ? entry.accounts.findIndex((a) => a.id === d.credential) : -1;
        if (!entry || index < 0) {
            return ui.col({ key: "account-settings", w: "full" }, [
                ui.dialogHeader({ title: I18n.T("accountGone") }),
                ui.text(I18n.T("loading"), Object.assign({}, MUTED, { px: 12, pb: 12 })),
            ]);
        }
        const account = entry.accounts[index];
        const isDefault = index === 0;
        const busy = d.phase === "working";
        const now = Date.now();
        const usage = (machine.usage(state, d.server, d.directory) || {})[account.id];
        const until = machine.limitedUntil(state, d.server, account.id, now);
        const problem = problemText(d.integration, account.problem);
        const connect = (key, variant) =>
            ui.button({
                key,
                text: I18n.T("reconnect"),
                size: "small",
                variant,
                disabled: busy,
                onPress: () => {
                    Dialog.Close();
                    reconnect(d.integration);
                },
            });

        const rows = [
            ui.settingsRow(
                { id: "account-name", title: I18n.T("nameTitle"), description: I18n.T("nameDescription") },
                ui.field({
                    key: "account-name-field",
                    editor: rename,
                    placeholder: account.label,
                    label: I18n.T("nameTitle"),
                    size: "small",
                    w: 200,
                    disabled: busy,
                    onSubmit: () => {
                        const label = rename.Text().trim();
                        if (label !== "" && label !== account.label) {
                            rename.SetText("");
                            dispatch({ type: "dialog.rename", label });
                        }
                    },
                })
            ),
            ui.settingsRow(
                {
                    id: "account-connection",
                    title: I18n.T("connectionTitle"),
                    description: [entry.name, methodText(account.method), usage && usage.plan ? usage.plan : null].filter((p) => p).join(" · "),
                },
                // The notice above the list has the same button.
                problem != null ? ui.icon("warning", { size: 16, color: "status-warning" }) : connect("account-reconnect", "neutral")
            ),
            ui.settingsRow(
                {
                    id: "account-default",
                    title: I18n.T("defaultTitle"),
                    description: isDefault ? I18n.T("defaultIs", { provider: entry.name }) : I18n.T("defaultDescription", { provider: entry.name }),
                },
                isDefault
                    ? ui.icon("check", { size: 16, color: "text-interactive" })
                    : ui.button({
                        key: "account-make-default",
                        text: I18n.T("makeDefault"),
                        size: "small",
                        variant: "neutral",
                        disabled: busy,
                        onPress: () => dispatch({ type: "dialog.activate" }),
                    })
            ),
        ];

        rows.push(env.privacyRow(d.integration, account, "account-privacy"));

        const meters = usage ? usage.windows : [];
        const reading = machine.reading(state, d.server, d.directory) === account.id;
        const usageSection = ui.col({ key: "account-usage", w: "full", gap: 10 }, [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.text(I18n.T("usageTitle"), HEAD),
                ui.spacer({ grow: 1 }),
                usage && usage.updatedAt != null
                    ? ui.text(I18n.T("usageAge", { duration: durationText(now, usage.updatedAt) }), FIGURE)
                    : null,
                machine.canRead(d.integration, account.method)
                    ? ui.button({
                        key: "account-usage-read",
                        text: I18n.T(reading ? "usageReading" : "usageRead"),
                        help: I18n.T("usageReadHelp", { provider: entry.name }),
                        size: "small",
                        variant: "ghost",
                        disabled: reading,
                        onPress: () => dispatch({ type: "usage.read", server: d.server, directory: d.directory, credential: account.id }),
                    })
                    : null,
            ]),
            until != null ? ui.text(untilText(until), Object.assign({}, MUTED, { color: "status-warning" })) : null,
            balanceText(usage) != null ? ui.text(balanceText(usage), BODY) : null,
            meters.length > 0
                ? ui.col({ w: "full", gap: 10 }, meters.map((w, i) => meter(w, now, `account-usage-m${i}`)))
                : balanceText(usage) != null ? null : ui.text(I18n.T("usageUnknownLong"), PARA),
            usage && usage.source === "observed" ? ui.text(I18n.T("usageObserved"), PARA) : null,
        ]);

        const removal = d.phase === "confirm" || (busy && d.action === "remove")
            ? ui.col({ key: "account-remove-confirm", w: "full", gap: 8 }, [
                ui.text(I18n.T("removeConfirm", { account: account.label }), Object.assign({}, BODY, { w: "full", wrap: true })),
                ui.row({ key: "account-remove-actions", w: "full", gap: 8, justify: "end" }, [
                ui.button({ key: "account-remove-cancel", text: I18n.T("cancel"), size: "small", variant: "ghost", disabled: busy, onPress: () => dispatch({ type: "dialog.cancel" }) }),
                ui.button({ key: "account-remove-yes", text: I18n.T("remove"), size: "small", variant: "danger", disabled: busy, onPress: () => dispatch({ type: "dialog.remove" }) }),
                ]),
            ])
            : ui.row({ key: "account-remove", w: "full" }, [
                ui.button({ key: "account-remove-ask", text: I18n.T("remove"), size: "small", variant: "ghost", disabled: busy, onPress: () => dispatch({ type: "dialog.remove" }) }),
            ]);

        return ui.col({ key: "account-settings", w: "full" }, [
            ui.dialogHeader({ title: account.label, description: I18n.T("settingsSubtitle", { provider: entry.name }), closeLabel: I18n.T("close") }),
            ui.col({ key: "account-settings-body", w: "full", px: 12, pb: 16, gap: 20 }, [
                problem != null
                    ? ui.col({ key: "account-problem", w: "full", gap: 10, px: 12, py: 12, radius: 8, fill: "surface-1", border: "border-weak" }, [
                        ui.row({ w: "full", gap: 8, align: "center" }, [
                            ui.icon("warning", { size: 16, color: "status-warning" }),
                            ui.text(I18n.T("problemTitle"), Object.assign({}, BODY, { weight: "medium", shrink: true, minW: 0 })),
                        ]),
                        ui.text(problem, PARA),
                        ui.row({ w: "full", justify: "end" }, [connect("account-problem-reconnect", "primary")]),
                    ])
                    : null,
                ui.settingsList({ key: "account-settings-list" }, rows),
                usageSection,
                ui.text(I18n.T("sharedNote"), PARA),
                removal,
            ]),
        ]);
    }

    ctx.AddDialog({
        id: "account",
        title: I18n.T("settingsTitle"),
        size: "tall",
        render: (view) =>
            view.Memo("account-settings", `${changed.Version()}:${rename.Version()}:${I18n.Locale().id}`, () => settingsBody(view)),
        onDismiss: () => dispatch({ type: "dialog.closed" }),
    });
};
