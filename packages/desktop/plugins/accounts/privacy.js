// CloseCode (see FORK.md): Settings › Privacy, and the privacy row of each account's settings. A provider's training
// setting belongs to the account and no provider lets an app read or change it, so each account links to the
// provider's own page. The page also holds the one download the app makes on its own (the model catalog,
// `experimental.model_catalog`) and says what is always off and how the app names itself.

const ui = require("@opencode/ui");

const TEXT = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", w: "full", wrap: true });
const MUTED = Object.freeze({ size: 13, lineHeight: 18, color: "text-muted", w: "full", wrap: true });

// By integration, then by how the account signs in (`oauth` for a subscription, `key` for an API key).
const PAGES = Object.freeze({
    openai: {
        oauth: { text: "privacyChatgpt", action: "privacyOpen", url: "https://chatgpt.com/#settings/DataControls" },
        key: { text: "privacyOpenaiKey", action: "privacyOpen", url: "https://platform.openai.com/settings/organization/data-controls/sharing" },
    },
    "claude-agent": {
        oauth: { text: "privacyClaude", action: "privacyOpen", url: "https://claude.ai/settings/data-privacy-controls" },
        external: { text: "privacyClaude", action: "privacyOpen", url: "https://claude.ai/settings/data-privacy-controls" },
    },
    anthropic: {
        key: { text: "privacyClaudeKey", action: "privacyRead", url: "https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training" },
    },
    deepseek: {
        key: { text: "privacyDeepseek", action: "privacyRead", url: "https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html" },
    },
});

module.exports = function install(env) {
    const { ctx, I18n, Server, System, Toast, machine, state, dispatch, changed, currentServer } = env;
    const Layout = ctx.GetService("Layout");

    // `phase`: idle (nothing read yet), loading, ready, failed, saving. `catalog` is the saved switch.
    const store = { phase: "idle", catalog: true, error: "" };
    let disposed = false;
    ctx.Disposing.Connect(() => {
        disposed = true;
    });

    function enter(phase, patch) {
        Object.assign(store, { phase }, patch);
        if (!disposed) {
            changed.Fire();
        }
    }

    function failure(res) {
        const json = res && res.json && typeof res.json === "object" ? res.json : null;
        return (json && json.message) || (res && res.error) || (res ? `HTTP ${res.status}` : "");
    }

    async function load() {
        enter("loading");
        const res = await Server.RequestAsync("GET", "/api/config");
        if (!res || !res.ok || !Array.isArray(res.json)) {
            enter("failed", { error: failure(res) });
            return;
        }
        const latest = res.json
            .filter((entry) => entry && entry.type === "document" && entry.info && entry.info.experimental && typeof entry.info.experimental.model_catalog === "boolean")
            .pop();
        enter("ready", { catalog: latest ? latest.info.experimental.model_catalog : true });
    }

    async function save(catalog) {
        const previous = store.catalog;
        enter("saving", { catalog });
        const res = await Server.RequestAsync("PATCH", "/api/experimental/config", { experimental: { model_catalog: catalog } });
        if (res && res.ok) {
            enter("ready");
            return;
        }
        enter("ready", { catalog: previous });
        if (!disposed) {
            Toast.Error(I18n.T("privacySaveFailed"), failure(res));
        }
    }

    // `brief`: one line instead of the page's explanation, for the account's own dialog.
    function accountRow(integration, account, key, title, brief) {
        const page = PAGES[integration] ? PAGES[integration][account.method] : null;
        return ui.settingsRow(
            { id: key, title, description: I18n.T(`${page ? page.text : "privacyOther"}${brief ? "Short" : ""}`) },
            page
                ? ui.button({
                    key: `${key}-open`,
                    text: I18n.T(page.action),
                    size: "small",
                    variant: "neutral",
                    onPress: () => System.OpenExternal(page.url),
                })
                : null,
        );
    }

    env.privacyRow = (integration, account, key) => accountRow(integration, account, key, I18n.T("privacyRow"), true);

    function accounts() {
        const server = currentServer();
        dispatch({ type: "integrations.fetch", server, directory: "", force: false });
        const list = machine.integrations(state, server, "");
        const rows = list ? env.accountsOf(list) : [];
        if (rows.length === 0) {
            return ui.text(I18n.T(list ? "noAccounts" : "loading"), MUTED);
        }
        return ui.col({ key: "privacy-accounts", w: "full", gap: 8 }, [
            ui.settingsList({ key: "privacy-accounts-list" }, rows.map((row) =>
                accountRow(row.integration, row.account, `privacy-account-${row.account.id}`,
                    // "DeepSeek" already names its provider, "Travail" does not.
                    row.account.label.includes(row.provider.split(" ")[0]) ? row.account.label : `${row.account.label} · ${row.provider}`))),
            ui.text(I18n.T("privacyAccountsHint"), MUTED),
        ]);
    }

    function section(key, title, children) {
        return ui.col({ key, w: "full", gap: 8 }, [ui.text(I18n.T(title), TEXT)].concat(children));
    }

    function page() {
        return ui.col({ key: "privacy-page", w: "full", gap: 20 }, [
            ui.text(I18n.T("privacyIntro"), MUTED),
            section("privacy-section-accounts", "privacyAccounts", [accounts()]),
            section("privacy-section-app", "privacyApp", [
                ui.settingsList({ key: "privacy-app" }, [
                    ui.settingsRow(
                        {
                            id: "privacy-catalog",
                            title: I18n.T("privacyCatalog"),
                            description: store.phase === "failed" ? I18n.T("privacyLoadFailed", { error: store.error }) : I18n.T("privacyCatalogDescription"),
                        },
                        store.phase === "failed"
                            ? ui.button({ key: "privacy-retry", text: I18n.T("rotationRetry"), size: "small", variant: "neutral", onPress: () => task.spawn(load) })
                            : ui.switch({
                                key: "privacy-catalog-switch",
                                label: I18n.T("privacyCatalog"),
                                checked: store.catalog,
                                disabled: store.phase !== "ready",
                                onChange: (event) => task.spawn(() => save(event != null && event.checked === true)),
                            }),
                    ),
                ]),
            ]),
            section("privacy-section-off", "privacyOff", ["privacyOffTelemetry", "privacyOffUpdates", "privacyOffIcons"].map((key) =>
                ui.row({ key, w: "full", gap: 8, align: "start" }, [
                    ui.icon("check", { size: 14, color: "icon-weak" }),
                    ui.col({ grow: 1, shrink: true, minW: 0 }, [ui.text(I18n.T(key), MUTED)]),
                ]))),
            section("privacy-section-identity", "privacyIdentity", [ui.text(I18n.T("privacyIdentityBody"), MUTED)]),
        ]);
    }

    ctx.AddSettingsPage({
        id: "privacy",
        icon: "lock",
        title: I18n.T("privacyTitle"),
        description: I18n.T("privacyDescription"),
        entries: [{
            id: "privacy-catalog",
            title: I18n.T("privacyTitle"),
            keywords: "privacy telemetry training data sharing tracking confidentialité télémétrie entraînement données partage suivi",
        }],
        render: (view) => {
            if (store.phase === "idle") {
                task.spawn(load);
            }
            return view.Memo("privacy-page", `${changed.Version()}:${I18n.Locale().id}:${currentServer()}`, page);
        },
    });

    ctx.AddCommand({
        id: "closecode.privacy",
        title: I18n.T("privacyCommand"),
        keywords: "privacy telemetry training data confidentialité télémétrie entraînement données",
        group: I18n.T("privacyTitle"),
        run: () => {
            store.phase = "idle";
            Layout.OpenSettings("privacy");
        },
    });
};
