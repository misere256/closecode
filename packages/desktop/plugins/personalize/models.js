// CloseCode (see FORK.md): how an agent's form names a model and lets the user pick its reasoning level.
// The same few lines live in the `accounts` plugin: plugins share no code.

const ui = require("@opencode/ui");

const DEFAULT = "";

module.exports = function install(I18n) {
    // The server names the row that follows a family's newest version "Claude Opus 5.6 (latest)".
    const plain = (name) => name.replace(/ \(latest\)$/, "");
    const label = (name) => plain(name) === name ? name : I18n.T("modelLatest", { model: plain(name) });

    // The composer's own names for the levels.
    function level(id) {
        return id === "xhigh" ? "XHigh" : id.split(/[-_]/).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
    }

    // The menu of a model's levels, or null when it has none. `onChange` gets the level, or undefined for the default.
    function levels(key, variants, value, disabled, onChange) {
        if (!variants || variants.length === 0) {
            return null;
        }
        const options = [{ value: DEFAULT, label: I18n.T("reasoningDefault") }].concat(variants.map((id) => ({ value: id, label: level(id) })));
        return ui.select({
            key,
            label: I18n.T("reasoning"),
            value: variants.includes(value) ? value : DEFAULT,
            options,
            disabled,
            w: 170,
            shrink: true,
            minW: 90,
            onChange: (event) => {
                if (event && typeof event.value === "string") {
                    onChange(event.value === DEFAULT ? undefined : event.value);
                }
            },
        });
    }

    return { plain, label, levels };
};
