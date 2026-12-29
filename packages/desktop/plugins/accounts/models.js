// CloseCode (see FORK.md): which models the rotation offers, how it names them and their reasoning levels.
// The same few lines live in the `personalize` plugin: plugins share no code.

module.exports = function install(I18n, ctx, redraw) {
    const Models = ctx.GetService("Models");
    // What Settings › Models says of each model, by "<provider>/<id>": the row that stands for it, or null when it is
    // switched off. Read again when a switch, or the catalog, changes.
    let catalog = null;
    Models.Changed.Connect(() => {
        catalog = null;
        redraw();
    });

    const keyOf = (ref) => `${ref.providerID}/${ref.id}`;

    function known() {
        if (!catalog) {
            const list = Models.List();
            catalog = {
                providers: new Set(list.map((model) => model.providerId)),
                rows: new Map(list.map((model) => [`${model.providerId}/${model.modelId}`, model.listed === false ? null : `${model.providerId}/${model.row || model.modelId}`])),
            };
        }
        return catalog;
    }

    // Among the models of `choices` (`{ providerID, id }`, bare or under `ref`), those a menu offers: switched on in
    // Settings › Models, each one once though its provider lists it as an alias and as an exact version. `chosen` (one
    // "<provider>/<id>", or several) stays, whatever its switch says. The first choice, which the server takes on its
    // own, is left when nothing is switched on.
    function offered(choices, chosen) {
        const { providers, rows } = known();
        const kept = [].concat(chosen || []);
        const groups = new Map();
        for (const choice of choices) {
            const ref = choice.ref || choice;
            const key = keyOf(ref);
            // A provider the app hasn't listed yet has no switches to follow.
            const row = rows.has(key) ? rows.get(key) : providers.has(ref.providerID) ? null : key;
            if (row !== null || kept.includes(key)) {
                groups.set(row || key, (groups.get(row || key) || []).concat([{ key, choice }]));
            }
        }
        const list = [...groups].flatMap(([row, same]) => {
            const picked = same.filter((item) => kept.includes(item.key));
            return picked.length > 0 ? picked : [same.find((item) => item.key === row) || same[0]];
        }).map((item) => item.choice);
        return list.length > 0 ? list : choices.slice(0, 1);
    }

    // The models switched off in Settings › Models, for the server to pass over. `saved` is what it was told before: it
    // stands for the providers the app hasn't listed yet. Null while the app lists none.
    function hidden(saved) {
        const { providers } = known();
        if (providers.size === 0) {
            return null;
        }
        const off = Models.List().filter((model) => model.listed === false).map((model) => ({ providerID: model.providerId, id: model.modelId }));
        return saved.filter((ref) => !providers.has(ref.providerID)).concat(off);
    }

    // The server names the row that follows a family's newest version "Claude Opus 5.6 (latest)".
    const plain = (name) => name.replace(/ \(latest\)$/, "");
    const label = (name) => plain(name) === name ? name : I18n.T("modelLatest", { model: plain(name) });

    // The composer's own names for the levels.
    function level(id) {
        return id === "xhigh" ? "XHigh" : id.split(/[-_]/).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
    }

    return { keyOf, plain, label, level, offered, hidden };
};
