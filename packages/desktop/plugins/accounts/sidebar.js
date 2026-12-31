// Fork (see FORK.md): the Accounts section at the foot of the sidebar and each account's own
// settings dialog. A line per stored account names it, with a small ring for the limit window it has
// used the most (a coin for a prepaid balance), or a warning while it cannot serve.
// Pressing the line opens a popover with the details: a meter per limit window (ChatGPT and Claude: 5-hour and
// weekly; an API key: what its last call left of the per-minute limit), as the account's last answers
// reported them, or the balance, and the way to the account's settings. Those settings hold only what belongs to the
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
// As the sidebar's own rows.
const LINE = Object.freeze({ size: 13, lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0 });
const TITLE = Object.freeze(Object.assign({}, NAME, { weight: "medium" }));
const FLOATING = Object.freeze({ w: 320, pad: 2, radius: 6, fill: "surface-1", shadow: "floating" });

module.exports = function install(env) {
    const { ctx, I18n, Server, Dialog, Commands, machine, state, dispatch, changed, currentServer, methodText, problemText, reconnect, untilText } = env;
    const Popover = ctx.GetService("Popover");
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

    // How a used share reads: neutral, then a warning near its limit, then danger when full.
    function ink(percent, neutral) {
        if (percent >= 100) {
            return "status-danger-strong";
        }
        return percent >= machine.WARN_FROM ? "status-warning" : neutral;
    }

    // A track filled to the window's share.
    function track(percent, h) {
        const f = Math.min(Math.max(percent / 100, 0), 1);
        return ui.row({ w: "full", h, radius: h / 2, fill: "surface-3", clip: true }, [
            f > 0 ? ui.box({ h, grow: f, fill: ink(percent, "surface-inverse") }) : null,
            f < 1 ? ui.spacer({ grow: 1 - f }) : null,
        ]);
    }

    // A prepaid account's balance: "9,12 $ · 110,00 CN¥", or null.
    function balanceText(usage) {
        if (!usage || usage.balances.length === 0) {
            return null;
        }
        return usage.balances.map((b) => I18n.Number(b.total, { style: "currency", currency: b.currency, localePattern: true })).join(" · ");
    }

    function meter(w, now, key) {
        const figure = [`${roundInt(w.usedPercent)} %`];
        if (w.resetsAt != null && w.resetsAt > now) {
            figure.push(I18n.T("resets", { duration: durationText(w.resetsAt, now) }));
        }
        return ui.col({ key, w: "full", gap: 3 }, [
            ui.row({ w: "full", gap: 6, align: "center" }, [
                ui.text(windowLabel(w), Object.assign({}, MUTED, { color: "text-muted", truncate: true, shrink: true, minW: 0 })),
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

    function openSettings(server, directory, integration, credential) {
        const list = machine.integrations(state, server, directory);
        const account = list && list[integration] ? list[integration].accounts.find((a) => a.id === credential) : null;
        rename.SetText(account ? account.label : "");
        dispatch({ type: "dialog.open", server, directory, credential, integration });
    }

    // The same dialog, from the accounts' list in the settings.
    env.openAccount = (integration, credential) => {
        const server = currentServer();
        dispatch({ type: "integrations.fetch", server, directory: "", force: false });
        dispatch({ type: "usage.fetch", server, directory: "", force: false });
        openSettings(server, "", integration, credential);
    };

    // The window an account has used the most, among those its meters show, or null.
    function busiest(usage) {
        return machine.meters(usage).reduce((top, w) => (top && top.usedPercent >= w.usedPercent ? top : w), null);
    }

    // At the end of an account's line: a ring for its busiest window, a coin for a balance, nothing when nothing is known.
    function indicator(usage) {
        const top = busiest(usage);
        if (top) {
            return ui.progressCircle({ size: 14, strokeWidth: 2, percentage: top.usedPercent, progress: ink(top.usedPercent, "icon-base") });
        }
        if (balanceText(usage) == null) {
            return null;
        }
        return ui.icon("balance", { size: 14, color: usage.balances.some((b) => b.total > 0) ? "icon-base" : "status-danger-strong" });
    }

    env.indicator = indicator;

    // Why the account serves nothing for now, or null.
    function trouble(server, account, now) {
        if (account.problem != null) {
            return I18n.T("rotationNeedsAuth");
        }
        const until = machine.limitedUntil(state, server, account.id, now);
        return until == null ? null : untilText(until);
    }

    // "Claude pro · Limité jusqu'à 03:13 · Semaine 64 %", for the tooltip and screen readers.
    function summary(server, account, usage, now) {
        const top = busiest(usage);
        return [
            account.label,
            trouble(server, account, now),
            top ? I18n.T("usageBrief", { window: windowLabel(top), percent: roundInt(top.usedPercent) }) : null,
            balanceText(usage) != null ? I18n.T("balance", { amount: balanceText(usage) }) : null,
        ].filter((part) => part).join(" · ");
    }

    function accountRow(server, directory, row, usage, now) {
        const key = `accounts-side-${row.account.id}`;
        const warned = trouble(server, row.account, now) != null;
        return ui.row({
            key,
            role: "button",
            label: summary(server, row.account, usage, now),
            help: summary(server, row.account, usage, now),
            helpSide: "right",
            w: "full",
            h: 28,
            gap: 8,
            px: 8,
            align: "center",
            radius: 6,
            hover: "surface-hover",
            hoverTransition: "instant",
            menuTrigger: true,
            onPress: () => Popover.Toggle({
                id: "usage",
                anchorKey: key,
                triggerKey: key,
                side: "right",
                align: "end",
                gap: 8,
                data: { server, directory, integration: row.integration, credential: row.account.id },
            }),
        }, [
            ui.icon(`provider:${row.integration}`, { size: 16, color: "icon-base" }),
            ui.text(row.account.label, Object.assign({}, LINE, { grow: 1 })),
            warned ? ui.icon("warning", { size: 14, color: "status-warning" }) : indicator(usage),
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
                    const head = ui.row({ key: "accounts-side-head", w: "full", gap: 6, align: "center", pl: 8, pr: 3 }, [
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

    // Asks the provider for the account's figures now, where it answers that.
    function readButton(target, account, provider) {
        if (!machine.canRead(target.integration, account.method)) {
            return null;
        }
        const reading = machine.reading(state, target.server, target.directory) === account.id;
        return ui.iconButton({
            key: "account-usage-read",
            icon: "refresh",
            label: I18n.T(reading ? "usageReading" : "usageRead"),
            help: I18n.T("usageReadHelp", { provider }),
            size: "small",
            variant: "ghost-muted",
            mr: -4,
            disabled: reading,
            onPress: () => dispatch({ type: "usage.read", server: target.server, directory: target.directory, credential: account.id }),
        });
    }

    // What the account has left: its meters or its balance, or why there is nothing to show. `under` goes right below
    // the balance's name, with the amount centered beside the two lines.
    function usageFigures(usage, now, key, under) {
        const amount = balanceText(usage);
        const windows = usage ? usage.windows : [];
        if (amount == null && windows.length === 0) {
            return ui.text(I18n.T("usageUnknownLong"), PARA);
        }
        return ui.col({ key, w: "full", gap: 10 }, [
            amount != null
                ? ui.row({ key: `${key}-balance`, w: "full", gap: 6, align: "center" }, [
                    ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                        ui.text(I18n.T("balanceTitle"), Object.assign({}, MUTED, { color: "text-muted" })),
                        under ? ui.text(under, SMALL) : null,
                    ]),
                    ui.text(amount, Object.assign({}, LINE, { color: "text-strong", tabular: true })),
                ])
                : null,
        ].concat(windows.map((w, i) => meter(w, now, `${key}-m${i}`))));
    }

    function ageText(usage, now, key) {
        return usage && usage.updatedAt != null ? I18n.T(key, { duration: durationText(now, usage.updatedAt) }) : null;
    }

    // One account's details beside its line in the sidebar.
    function details(target) {
        const list = machine.integrations(state, target.server, target.directory);
        const entry = list ? list[target.integration] : null;
        const index = entry ? entry.accounts.findIndex((a) => a.id === target.credential) : -1;
        if (index < 0) {
            return null;
        }
        const account = entry.accounts[index];
        const now = Date.now();
        const usage = (machine.usage(state, target.server, target.directory) || {})[account.id];
        const warning = trouble(target.server, account, now);
        const problem = problemText(target.integration, account.problem);
        const about = [entry.name, usage && usage.plan, index === 0 ? I18n.T("defaultAccount") : null].filter((part) => part);
        const note = [ageText(usage, now, "usageReadAge"), usage && usage.source === "observed" ? I18n.T("usageObserved") : null].filter((part) => part);
        // Beside a balance alone, the note sits under its name rather than on a line of its own.
        const beside = problem == null && note.length > 0 && balanceText(usage) != null && usage.windows.length === 0;
        return ui.col(Object.assign({ key: "account-details", role: "group", label: account.label }, FLOATING), [
            ui.col({ key: "account-details-body", w: "full", gap: 12, px: 12, pt: 10, pb: 12 }, [
                ui.row({ w: "full", gap: 8, align: "start" }, [
                    ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                        ui.text(account.label, TITLE),
                        ui.text(about.join(" · "), SMALL),
                    ]),
                    readButton(target, account, entry.name),
                ]),
                warning != null
                    ? ui.row({ key: "account-details-warning", w: "full", gap: 6, align: "center" }, [
                        ui.icon("warning", { size: 14, color: "status-warning" }),
                        ui.text(warning, Object.assign({}, MUTED, { color: "status-warning", shrink: true, minW: 0 })),
                    ])
                    : null,
                problem != null
                    ? ui.col({ key: "account-details-problem", w: "full", gap: 10, align: "start" }, [
                        ui.text(problem, Object.assign({}, PARA, { color: "text-muted" })),
                        ui.button({
                            key: "account-details-reconnect",
                            text: I18n.T("reconnect"),
                            size: "small",
                            variant: "neutral",
                            onPress: () => {
                                Popover.Close();
                                reconnect(target.integration);
                            },
                        }),
                    ])
                    : usageFigures(usage, now, "account-details-usage", beside ? note.join(" · ") : null),
                note.length > 0 && !beside ? ui.text(note.join(" · "), Object.assign({}, SMALL, { truncate: false, wrap: true, w: "full" })) : null,
            ]),
            ui.box({ w: "full", h: 1, fill: "border-weak" }),
            ui.row({
                key: "account-details-settings",
                role: "button",
                w: "full",
                h: 28,
                mt: 2,
                px: 12,
                gap: 8,
                align: "center",
                radius: 4,
                hover: "surface-hover",
                hoverTransition: "instant",
                onPress: () => {
                    Popover.Close();
                    openSettings(target.server, target.directory, target.integration, target.credential);
                },
            }, [
                ui.icon("settings-gear", { size: 16, color: "icon-weak" }),
                ui.text(I18n.T("settingsTitle"), Object.assign({}, LINE, { color: "text-chrome" })),
            ]),
        ]);
    }

    ctx.AddPopover({
        id: "usage",
        title: I18n.T("usageTitle"),
        render: (view, props) =>
            props.data
                ? view.Memo("account-details", `${changed.Version()}:${I18n.Locale().id}:${props.data.credential}`, () => details(props.data))
                : null,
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

        const rows = [
            ui.settingsRow(
                { id: "account-name", title: I18n.T("nameTitle"), description: I18n.T("nameDescription") },
                ui.field({
                    key: "account-name-field",
                    editor: rename,
                    placeholder: entry.name,
                    label: I18n.T("nameTitle"),
                    size: "small",
                    w: 252,
                    disabled: busy,
                    onSubmit: () => {
                        const label = rename.Text().trim();
                        if (label !== "" && label !== account.label) {
                            dispatch({ type: "dialog.rename", label });
                        }
                    },
                })
            ),
            ui.settingsRow(
                {
                    id: "account-default",
                    title: I18n.T("defaultTitle"),
                    description: isDefault ? I18n.T("defaultIs", { provider: entry.name }) : I18n.T("defaultDescription"),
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

        const age = ageText(usage, now, "usageAge");
        const usageSection = ui.col({ key: "account-usage", w: "full", gap: 8 }, [
            ui.row({ w: "full", h: 24, gap: 8, align: "center" }, [
                ui.text(I18n.T("usageTitle"), Object.assign({}, BODY, { weight: "medium" })),
                ui.spacer({ grow: 1 }),
                age != null ? ui.text(age, FIGURE) : null,
                readButton(d, account, entry.name),
            ]),
            ui.col({ key: "account-usage-card", w: "full", gap: 10, px: 20, py: 14, radius: 8, fill: "surface-1", border: "border-weak" }, [
                until != null ? ui.text(untilText(until), Object.assign({}, PARA, { color: "status-warning" })) : null,
                usageFigures(usage, now, "account-usage-figures"),
                usage && usage.source === "observed" ? ui.text(I18n.T("usageObserved"), PARA) : null,
            ]),
        ]);

        const confirming = d.phase === "confirm" || (busy && d.action === "remove");
        // Disconnecting is for an account that is connected. One that no longer is signs in again, or leaves the list.
        const leave = I18n.T(problem != null ? "removeAccount" : "remove");
        const footer = confirming
            ? [
                ui.col({ grow: 1, shrink: true, minW: 0 }, [
                    ui.text(I18n.T(problem != null ? "removeAccountConfirm" : "removeConfirm", { account: account.label }), Object.assign({}, BODY, { w: "full", wrap: true })),
                ]),
                ui.button({ key: "account-remove-cancel", text: I18n.T("cancel"), size: "small", variant: "ghost", disabled: busy, onPress: () => dispatch({ type: "dialog.cancel" }) }),
                ui.button({ key: "account-remove-yes", text: leave, size: "small", variant: "danger", disabled: busy, onPress: () => dispatch({ type: "dialog.remove" }) }),
            ]
            : [
                ui.spacer({ grow: 1 }),
                ui.button({ key: "account-remove-ask", text: leave, size: "small", variant: "danger", disabled: busy, onPress: () => dispatch({ type: "dialog.remove" }) }),
                problem != null
                    ? ui.button({
                        key: "account-reconnect",
                        text: I18n.T("reconnect"),
                        size: "small",
                        variant: "primary",
                        disabled: busy,
                        onPress: () => {
                            Dialog.Close();
                            reconnect(d.integration);
                        },
                    })
                    : null,
            ];

        // A tall dialog's body does not scroll as a whole (`apps/desktop/src/plugin_host/ui/overlays.rs`): the middle
        // part shrinks and scrolls in a short window, between the header and the way to remove the account.
        return ui.col({ key: "account-settings", w: "full", shrink: true, minH: 0 }, [
            ui.dialogHeader({
                title: account.label,
                description: [entry.name, usage && usage.plan, methodText(account.method)].filter((part) => part).join(" · "),
                closeLabel: I18n.T("close"),
            }),
            ui.col({ key: "account-settings-body", w: "full", shrink: true, minH: 0, scrollY: true, px: 16, pb: 16, gap: 16 }, [
                problem != null
                    ? ui.col({ key: "account-problem", w: "full", gap: 10, px: 20, py: 14, radius: 8, fill: "surface-1", border: "border-weak" }, [
                        ui.row({ w: "full", gap: 8, align: "center" }, [
                            ui.icon("warning", { size: 16, color: "status-warning" }),
                            ui.text(I18n.T("problemTitle"), Object.assign({}, BODY, { weight: "medium", shrink: true, minW: 0 })),
                        ]),
                        ui.text(problem, Object.assign({}, PARA, { color: "text-muted" })),
                    ])
                    : null,
                ui.settingsList({ key: "account-settings-list" }, rows),
                // An account that cannot serve has nothing to come: only what was already read is worth the room.
                problem != null && !usage ? null : usageSection,
                ui.text(I18n.T("sharedNote"), PARA),
            ]),
            ui.box({ w: "full", h: 1, fill: "border-weak" }),
            ui.row({ key: "account-settings-foot", w: "full", px: 16, py: 12, gap: 12, align: "center" }, footer),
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
