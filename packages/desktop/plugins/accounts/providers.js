// CloseCode (see FORK.md): the API providers of Settings › Accounts: any service that speaks OpenAI's or Anthropic's
// API, added with its address and key. They live in the `providers` of the opencode.json every project shares, as if
// written by hand (`/api/experimental/customize/provider`); their keys go to the server's credential store, where they
// are accounts like the others. Before saving, the server asks the provider for its models, which it then follows.

const ui = require("@opencode/ui");

const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" });
const NAME = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-chrome", truncate: true, shrink: true, minW: 0 });
const MUTED = Object.freeze({ size: 13, lineHeight: 18, color: "text-muted", w: "full", wrap: true });
const DETAIL = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", w: "full", truncate: true });
const BASE = "/api/experimental/customize/provider";
const APIS = ["openai", "responses", "anthropic"];
const STALE_MS = 30 * 1000;

module.exports = function install(env) {
    const { ctx, I18n, Server, currentServer, redraw, failure } = env;
    const Toast = ctx.GetService("Toast");
    const Models = ctx.GetService("Models");
    const editors = {
        name: ctx.CreateEditor(""),
        url: ctx.CreateEditor(""),
        key: ctx.CreateEditor(""),
        models: ctx.CreateEditor(""),
    };
    // `list`: the providers of the shared config file, null until read. `form`: the one being added or changed, with
    // `asked`, the last answer that kept it from being saved. `confirm`: the one whose Remove was pressed once.
    const store = { server: null, list: null, readAt: 0, busy: false, form: null, confirm: null };
    let disposed = false;
    ctx.Disposing.Connect(() => {
        disposed = true;
    });
    for (const editor of Object.values(editors)) {
        editor.Changed.Connect(redraw);
        editor.FocusChanged.Connect(redraw);
    }
    Models.Changed.Connect(redraw);

    async function load() {
        const server = currentServer();
        store.server = server;
        store.readAt = Date.now();
        const res = await Server.RequestAsync("GET", BASE);
        if (disposed || server !== currentServer()) {
            return;
        }
        if (res && res.ok && Array.isArray(res.json)) {
            store.list = res.json.filter((item) => item.scope === "global");
        }
        redraw();
    }

    function counted(count) {
        return count === 0 ? I18n.T("providerModels_none") : I18n.T(I18n.Plural(count) === "one" ? "providerModels_one" : "providerModels_other", { count });
    }

    function open(item) {
        store.form = { item, api: item ? item.api : "openai", asked: null };
        store.confirm = null;
        editors.name.SetText(item ? item.name : "");
        editors.url.SetText(item ? item.url : "");
        editors.key.SetText("");
        editors.models.SetText(item ? item.models.join("\n") : "");
        redraw();
        task.spawn(async () => {
            await task.wait(0.05);
            editors.name.Focus();
        });
    }

    function close() {
        store.form = null;
        // The key stays nowhere in the app once its form is closed.
        editors.key.SetText("");
        redraw();
    }

    function typed() {
        return {
            name: editors.name.Text().trim(),
            url: editors.url.Text().trim(),
            key: editors.key.Text().trim(),
            models: [...new Set(editors.models.Text().split(/[\n,]/).map((id) => id.trim()).filter(Boolean))],
        };
    }

    async function save() {
        const form = store.form;
        const values = typed();
        const attempt = JSON.stringify([values, form.api]);
        store.busy = true;
        redraw();
        // Pressing Save again on the same answer saves without the provider's list, when there are models to offer.
        const insist = form.asked !== null && form.asked.attempt === attempt;
        const res = insist ? null : await Server.RequestAsync("POST", `${BASE}/check`, Object.assign(
            { url: values.url },
            form.item ? { id: form.item.id } : {},
            values.key ? { key: values.key } : {},
        ));
        if (disposed) {
            return;
        }
        const check = res && res.ok ? res.json : null;
        if (!insist && (!check || check.status !== "found")) {
            store.busy = false;
            form.asked = { attempt, status: check ? check.status : "unreachable" };
            redraw();
            return;
        }
        const saved = await Server.RequestAsync("PUT", BASE, Object.assign(
            { scope: "global", name: values.name, url: values.url, api: form.api, models: values.models },
            form.item ? { id: form.item.id } : {},
            check && check.discovery ? { discovery: check.discovery } : {},
            values.key ? { key: values.key } : {},
        ));
        if (disposed) {
            return;
        }
        store.busy = false;
        if (saved && saved.ok) {
            Toast.Success(I18n.T("providerSaved", { name: values.name }), check ? counted(check.models) : undefined);
            close();
            await load();
            return;
        }
        Toast.Error(I18n.T("providerSaveFailed"), failure(saved));
        redraw();
    }

    async function remove(item) {
        store.busy = true;
        store.confirm = null;
        redraw();
        const res = await Server.RequestAsync("POST", `${BASE}/remove`, { scope: "global", id: item.id });
        if (disposed) {
            return;
        }
        store.busy = false;
        if (res && res.ok) {
            Toast.Success(I18n.T("providerRemoved", { name: item.name }));
        } else {
            Toast.Error(I18n.T("providerSaveFailed"), failure(res));
        }
        await load();
    }

    function field(id, label, help, options) {
        return ui.col({ key: `provider-${id}-row`, w: "full", gap: 10, py: 16 }, [
            ui.col({ w: "full", gap: 6 }, [ui.text(I18n.T(label), TITLE), help ? ui.text(help, MUTED) : null]),
            ui.field(Object.assign({ key: `provider-${id}`, editor: editors[id], label: I18n.T(label), w: "full" }, options)),
        ]);
    }

    function formView() {
        const form = store.form;
        const values = typed();
        const web = /^https?:\/\/\S+$/.test(values.url) || (form.item !== null && values.url === form.item.url);
        const asked = form.asked !== null && form.asked.attempt === JSON.stringify([values, form.api]) ? form.asked.status : null;
        const offers = values.models.length > 0 || (form.item !== null && form.item.discovers);
        const apis = form.item && form.item.api === "other" ? APIS.concat("other") : APIS;
        return ui.col({ key: "provider-form", w: "full", gap: 16 }, [
            ui.text(form.item ? I18n.T("providerEdit", { name: form.item.name }) : I18n.T("providerNew"), TITLE),
            ui.settingsList({ key: "provider-form-fields" }, [
                field("name", "providerName", null, { placeholder: I18n.T("providerNamePlaceholder") }),
                field("url", "providerUrl", I18n.T("providerUrlHelp"), { mono: true, dir: "ltr", placeholder: "https://api.example.com/v1", invalid: values.url !== "" && !web }),
                field("key", "providerKey", I18n.T(form.item ? "providerKeyKeep" : "providerKeyHelp"), { secure: true, dir: "ltr", placeholder: form.item ? "••••••••" : "sk-…" }),
                ui.settingsRow({ id: "provider-api-row", title: I18n.T("providerApi"), description: I18n.T("providerApiHelp") }, ui.select({
                    key: "provider-api",
                    label: I18n.T("providerApi"),
                    value: form.api,
                    options: apis.map((api) => ({ value: api, label: I18n.T(`providerApi_${api}`) })),
                    onChange: (event) => {
                        form.api = event.value;
                        redraw();
                    },
                })),
                field("models", "providerModelList", I18n.T("providerModelHelp"), { multiline: true, mono: true, dir: "ltr", minH: 64 }),
            ]),
            asked ? ui.text([I18n.T(`providerCheck_${asked}`), I18n.T(offers ? "providerInsist" : "providerNeedsModels")].join(" "), Object.assign({}, MUTED, { color: "status-warning" })) : null,
            ui.row({ key: "provider-form-actions", w: "full", align: "center", justify: "end", gap: 8 }, [
                ui.button({ key: "provider-cancel", text: I18n.T("cancel"), variant: "neutral", onPress: close }),
                ui.button({
                    key: "provider-save",
                    text: I18n.T(store.busy ? "providerChecking" : asked && offers ? "providerSaveAnyway" : "providerSave"),
                    variant: "contrast",
                    disabled: store.busy || values.name === "" || !web || (asked !== null && !offers),
                    onPress: () => task.spawn(save),
                }),
            ]),
        ]);
    }

    function row(item) {
        const asking = store.confirm === item.id;
        const count = Models.List().filter((model) => model.providerId === item.id).length;
        return ui.row({ key: `provider-${item.id}`, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                ui.text(item.name, NAME),
                ui.text([item.url, counted(count)].join(" · "), DETAIL),
                asking ? ui.text(I18n.T("providerRemoveHelp"), Object.assign({}, MUTED, { size: 12, lineHeight: 16 })) : null,
            ]),
            ui.row({ key: `provider-actions-${item.id}`, align: "center", gap: 4, mr: -8 }, [
                ui.button({ key: `provider-edit-${item.id}`, text: I18n.T("providerChange"), variant: "ghost-muted", disabled: store.busy, onPress: () => open(item) }),
                ui.button({
                    key: `provider-remove-${item.id}`,
                    text: I18n.T(asking ? "providerRemoveConfirm" : "providerRemove"),
                    variant: asking ? "danger" : "ghost-muted",
                    disabled: store.busy,
                    onPress: () => {
                        if (asking) {
                            task.spawn(() => remove(item));
                            return;
                        }
                        store.confirm = item.id;
                        redraw();
                    },
                }),
            ]),
        ]);
    }

    // Drawn at the end of the accounts plugin's part of the page, above the ways to add an account.
    // What the fields show, for the page's memo: their text, caret and focus.
    function version() {
        return Object.values(editors).map((editor) => editor.Version()).join("-");
    }

    function section() {
        if (store.server !== currentServer()) {
            store.list = null;
            store.form = null;
        }
        if (store.server !== currentServer() || Date.now() - store.readAt > STALE_MS) {
            store.server = currentServer();
            store.readAt = Date.now();
            task.spawn(load);
        }
        if (store.form) {
            return formView();
        }
        const list = store.list || [];
        return ui.col({ key: "providers", w: "full", gap: 16 }, [
            ui.row({ key: "providers-head", w: "full", gap: 16, align: "start" }, [
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 8 }, [ui.text(I18n.T("providersTitle"), TITLE), ui.text(I18n.T("providersHelp"), MUTED)]),
                ui.row({ h: 16, align: "center" }, [
                    ui.button({ key: "providers-add", text: I18n.T("providersAdd"), icon: "plus", variant: "ghost-muted", disabled: store.busy, onPress: () => open(null) }),
                ]),
            ]),
            list.length > 0 ? ui.settingsList({ key: "providers-list", catalog: true }, list.map(row)) : null,
        ]);
    }

    ctx.AddCommand({
        id: "closecode.accounts.provider",
        title: I18n.T("providerNew"),
        keywords: "api provider custom openai anthropic compatible fournisseur personnalisé url clé key",
        group: I18n.T("rotationTitle"),
        run: () => {
            open(null);
            ctx.GetService("Layout").OpenSettings("accounts");
        },
    });

    return { section, version };
};
