// CloseCode (see FORK.md): the accounts and models an agent works with, in order, as part of its form. They are kept with
// the account rotation (`agents` of `/api/experimental/rotation`), not in the agent's file: an account belongs to this
// computer, while the file may be shared with a project's repository.

const ui = require("@opencode/ui");

const PATH = "/api/experimental/rotation";
const RANK = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", tabular: true });

const modelKey = (ref) => `${ref.providerID}/${ref.id}`;

module.exports = function install(env, kit) {
    const { I18n, Server, Toast, store, redraw, query, failure } = env;
    const { label, levels, offered } = kit.models;

    // An agent of a project is told apart from one of the same name in another project.
    function keyOf(scope, id) {
        return scope === "project" ? `${store.rotation.project}#${id}` : id;
    }

    // The agent's own accounts, or null when it follows the general order. A project's agent nothing is saved for takes
    // those of the user's agent of the same name.
    function of(scope, id) {
        const list = store.rotation && id ? store.rotation.agents[keyOf(scope, id)] || store.rotation.agents[id] : null;
        return list && list.length > 0 ? list.map((choice) => ({ credentialID: choice.credentialID, model: choice.model })) : null;
    }

    // The models an account can be given, `chosen` (one key, or several) among them.
    function modelsOf(credentialID, chosen) {
        const entry = store.rotation.entries.find((item) => item.credentialID === credentialID);
        return offered((entry && store.rotation.models[entry.integrationID]) || [], chosen);
    }

    // The accounts that can serve a model at all.
    function usable() {
        return store.rotation ? store.rotation.entries.filter((entry) => !entry.needsDefault && modelsOf(entry.credentialID).length > 0) : [];
    }

    // The next account to offer: one the list doesn't have, with the model asked for (`<provider>/<model>#<level>`) when
    // it serves it.
    function next(list, asked) {
        const [wanted, variant] = (asked || "").split("#");
        const accounts = usable();
        const serves = (entry) => modelsOf(entry.credentialID, wanted).find((choice) => modelKey(choice.ref) === wanted);
        const entry = accounts.find(serves) || accounts.find((item) => !list.some((choice) => choice.credentialID === item.credentialID)) || accounts[0];
        const models = modelsOf(entry.credentialID, list.map((item) => modelKey(item.model)));
        const free = models.find((choice) => !list.some((item) => item.credentialID === entry.credentialID && modelKey(item.model) === modelKey(choice.ref)));
        const same = serves(entry);
        return { credentialID: entry.credentialID, model: same ? Object.assign({}, same.ref, variant ? { variant } : {}) : (free || models[0]).ref };
    }

    function row(f, choice, index) {
        const id = `agent-account-${index}`;
        const accounts = usable();
        const set = (patch) => {
            f.accounts = f.accounts.map((item, at) => (at === index ? Object.assign({}, item, patch) : item));
            redraw();
        };
        const move = (to) => {
            const list = f.accounts.slice();
            list.splice(to, 0, list.splice(index, 1)[0]);
            f.accounts = list;
            redraw();
        };
        const accountOptions = accounts.map((entry) => ({ value: entry.credentialID, label: `${entry.label} · ${entry.provider}` }));
        const served = modelsOf(choice.credentialID, modelKey(choice.model));
        const modelOptions = served.map((item) => ({ value: modelKey(item.ref), label: label(item.name) }));
        const used = served.find((item) => modelKey(item.ref) === modelKey(choice.model));
        // An account signed out since, or a model its provider no longer lists: shown until the user picks another.
        if (!accountOptions.some((option) => option.value === choice.credentialID)) {
            accountOptions.unshift({ value: choice.credentialID, label: I18n.T("agentAccountGone") });
        }
        if (!modelOptions.some((option) => option.value === modelKey(choice.model))) {
            modelOptions.unshift({ value: modelKey(choice.model), label: choice.model.id });
        }
        return ui.col({ key: id, w: "full", gap: 4, py: 14 }, [ui.row({ key: `${id}-head`, w: "full", align: "center", gap: 8 }, [
            ui.text(String(index + 1), RANK),
            ui.col({ grow: 1, shrink: true, minW: 0 }, [ui.select({
                key: `${id}-account`,
                label: I18n.T("agentAccount"),
                value: choice.credentialID,
                options: accountOptions,
                w: "full",
                disabled: store.busy,
                onChange: (ev) => {
                    const models = modelsOf(ev.value, modelKey(choice.model));
                    const same = models.some((item) => modelKey(item.ref) === modelKey(choice.model));
                    if (models.length > 0) {
                        set({ credentialID: ev.value, model: same ? choice.model : models[0].ref });
                    }
                },
            })]),
            ui.iconButton({ key: `${id}-up`, icon: "move-up", label: I18n.T("agentAccountUp"), size: "small", variant: "ghost-muted", disabled: store.busy || index === 0, onPress: () => move(index - 1) }),
            ui.iconButton({ key: `${id}-down`, icon: "move-down", label: I18n.T("agentAccountDown"), size: "small", variant: "ghost-muted", disabled: store.busy || index === f.accounts.length - 1, onPress: () => move(index + 1) }),
            ui.iconButton({ key: `${id}-remove`, icon: "trash", label: I18n.T("agentAccountRemove"), size: "small", variant: "ghost-muted", disabled: store.busy || f.accounts.length === 1, onPress: () => { f.accounts = f.accounts.filter((_, at) => at !== index); redraw(); } }),
        ]), ui.row({ key: `${id}-serves`, w: "full", align: "center", gap: 8, pl: 16 }, [
            ui.select({
                key: `${id}-model`,
                label: I18n.T("agentModel"),
                value: modelKey(choice.model),
                options: modelOptions,
                shrink: true,
                minW: 0,
                disabled: store.busy,
                onChange: (ev) => {
                    const chosen = served.find((item) => modelKey(item.ref) === ev.value);
                    if (chosen) {
                        set({ model: chosen.ref });
                    }
                },
            }),
            levels(`${id}-reasoning`, used && used.variants, choice.model.variant, store.busy, (variant) => set({ model: Object.assign({}, used.ref, variant ? { variant } : {}) })),
        ])]);
    }

    // The rows of the form: which accounts, then either one model for all of them or the agent's own list.
    function rows(f, model) {
        const own = f.accounts !== null;
        const out = [kit.setting("agent-accounts", I18n.T("agentAccounts"), ui.select({
            key: "agent-accounts-select",
            label: I18n.T("agentAccounts"),
            value: own ? "own" : "all",
            options: [{ value: "all", label: I18n.T("agentAccountsAll") }, { value: "own", label: I18n.T("agentAccountsOwn") }],
            disabled: store.busy || (!own && usable().length === 0),
            onChange: (ev) => { f.accounts = ev.value === "own" ? f.accounts || [next([], f.model)] : null; redraw(); },
        }), I18n.T(own ? "agentAccountsOwnHelp" : "agentAccountsAllHelp"))];
        if (!own) {
            return out.concat([model]);
        }
        return out.concat(f.accounts.map((choice, index) => row(f, choice, index)), [
            ui.row({ key: "agent-accounts-add", w: "full", py: 10 }, [
                ui.button({ key: "agent-accounts-add-button", text: I18n.T("agentAccountAdd"), icon: "plus", variant: "ghost-muted", ml: -11, disabled: store.busy || usable().length === 0, onPress: () => { f.accounts = f.accounts.concat([next(f.accounts)]); redraw(); } }),
            ]),
        ]);
    }

    // The same account with the same model twice would only be refused twice.
    function distinct(list) {
        return list.filter((choice, index) => list.findIndex((item) => item.credentialID === choice.credentialID && modelKey(item.model) === modelKey(choice.model)) === index);
    }

    // Saves the agent's list, `null` for the general order. A project's agent says so with an empty list, or it would take
    // the accounts of the user's agent of the same name.
    function save(scope, id, list) {
        return write(scope, id, list ? distinct(list) : scope === "project" ? [] : null);
    }

    // A deleted agent leaves nothing behind.
    function forget(scope, id) {
        return write(scope, id, null);
    }

    async function write(scope, id, choices) {
        if (!store.rotation) {
            // The list was picked, then the accounts could not be read again.
            if (choices && choices.length > 0) {
                Toast.Error(I18n.T("agentAccountsFailed"), I18n.T("offline"));
            }
            return;
        }
        const saved = store.rotation.agents[keyOf(scope, id)] || null;
        if (JSON.stringify(saved) === JSON.stringify(choices)) {
            return;
        }
        const res = await Server.RequestAsync("PUT", `${PATH}${query(store.directory)}`, { agents: { [keyOf(scope, id)]: choices } });
        if (res && res.ok && res.json) {
            store.rotation = res.json.data;
        } else {
            Toast.Error(I18n.T("agentAccountsFailed"), failure(res));
        }
        redraw();
    }

    const first = (list) => modelKey(list[0].model) + (list[0].model.variant ? `#${list[0].model.variant}` : "");

    return { of, rows, save, forget, first };
};
