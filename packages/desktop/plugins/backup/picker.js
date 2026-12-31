// CloseCode (see FORK.md): the list the user ticks what to export or import from, by kind. A kind's own box ticks all of
// it, and its line opens to show what it holds.

const KINDS = ["instructions", "agent", "skill", "command", "memory", "server", "plugin", "provider", "setting", "theme", "preferences"];
// The settings of the config file people know by another name than their key.
const SETTINGS = ["model", "default_agent", "agents", "commands", "permissions", "experimental", "compaction", "formatter", "lsp", "shell", "mcp"];

const DETAIL = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0, w: "full" });
const COUNT = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-muted", tabular: true });

const itemKey = (entry) => `${entry.kind}:${entry.name}`;

function build({ ui, I18n, redraw, id }) {
    let entries = [];
    const chosen = new Set();
    const open = new Set();
    // What can be ticked: on import, only what would change something.
    let allowed = () => true;

    function fill(next, rule) {
        const known = new Set(entries.map(itemKey));
        const before = new Set(chosen);
        allowed = rule || (() => true);
        entries = next;
        chosen.clear();
        for (const entry of next) {
            const key = itemKey(entry);
            // A reload keeps what the user unticked.
            if (allowed(entry) && (!known.has(key) || before.has(key))) {
                chosen.add(key);
            }
        }
    }

    function picked() {
        return entries.filter((entry) => chosen.has(itemKey(entry)));
    }

    function set(list, on) {
        for (const entry of list) {
            if (on && allowed(entry)) {
                chosen.add(itemKey(entry));
            } else {
                chosen.delete(itemKey(entry));
            }
        }
        redraw();
    }

    function label(entry) {
        if (entry.kind === "preferences") {
            return I18n.T(`preferences.${entry.name}`);
        }
        if (entry.kind === "memory") {
            return entry.detail || entry.name;
        }
        return entry.kind === "setting" && SETTINGS.includes(entry.name) ? I18n.T(`setting.${entry.name}`) : entry.name;
    }

    function badges(entry) {
        const badge = (text, variant) => ui.badge({ text: I18n.T(text), variant });
        return [
            entry.runs ? badge("badge.runs", "subtle") : null,
            entry.secrets ? badge(id === "import" ? "badge.missing" : "badge.secrets", "subtle") : null,
            entry.status === "new" ? badge("badge.new", "success") : null,
            entry.status === "different" ? badge("badge.different", "warning") : null,
            entry.status === "same" ? badge("badge.same", "subtle") : null,
            entry.status === "failed" ? badge(entry.error === "memory-off" ? "badge.memoryOff" : "badge.failed", "danger") : null,
        ].filter(Boolean);
    }

    function row(entry, busy) {
        const key = `${id}-${itemKey(entry)}`;
        const detail = entry.kind === "memory" ? entry.name : entry.detail;
        return ui.row({ key, w: "full", pl: 28, py: 8, gap: 16, align: "center" }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                ui.checkbox({
                    key: `${key}-box`,
                    text: label(entry),
                    checked: chosen.has(itemKey(entry)),
                    surface: "layer-1",
                    disabled: busy || !allowed(entry),
                    onChange: (ev) => set([entry], ev.checked),
                }),
                detail ? ui.row({ w: "full", pl: 24 }, [ui.text(detail, DETAIL)]) : null,
            ]),
            ui.row({ align: "center", gap: 6 }, badges(entry)),
        ]);
    }

    function group(kind, list, busy) {
        const on = list.filter((entry) => chosen.has(itemKey(entry))).length;
        const can = list.filter(allowed).length;
        const shown = open.has(kind);
        return ui.col({ key: `${id}-${kind}`, w: "full", py: 12, gap: 4 }, [
            ui.row({ key: `${id}-${kind}-head`, w: "full", minH: 24, gap: 12, align: "center" }, [
                ui.checkbox({
                    key: `${id}-${kind}-box`,
                    text: I18n.T(`kind.${kind}`),
                    checked: can > 0 && on === can,
                    indeterminate: on > 0 && on < can,
                    surface: "layer-1",
                    disabled: busy || can === 0,
                    onChange: () => set(list, on < can),
                }),
                ui.row({ grow: 1 }, []),
                ui.text(I18n.T("chosen", { on, total: list.length }), COUNT),
                ui.button({
                    key: `${id}-${kind}-open`,
                    text: I18n.T(shown ? "hide" : "show"),
                    label: `${I18n.T(shown ? "hide" : "show")} ${I18n.T(`kind.${kind}`)}`,
                    variant: "ghost-muted",
                    onPress: () => {
                        if (shown) {
                            open.delete(kind);
                        } else {
                            open.add(kind);
                        }
                        redraw();
                    },
                }),
            ]),
        ].concat(shown ? list.map((entry) => row(entry, busy)) : []));
    }

    function view(busy) {
        const kinds = KINDS.map((kind) => [kind, entries.filter((entry) => entry.kind === kind)]).filter(([, list]) => list.length > 0);
        const can = entries.filter(allowed);
        const every = can.length > 0 && can.every((entry) => chosen.has(itemKey(entry)));
        return ui.settingsList({ key: `${id}-list`, catalog: true }, [
            ui.row({ key: `${id}-all`, w: "full", minH: 48, align: "center" }, [
                ui.checkbox({
                    key: `${id}-all-box`,
                    text: I18n.T("all"),
                    checked: every,
                    indeterminate: !every && chosen.size > 0,
                    surface: "layer-1",
                    disabled: busy || can.length === 0,
                    onChange: () => set(entries, !every),
                }),
            ]),
        ].concat(kinds.map(([kind, list]) => group(kind, list, busy))));
    }

    return { fill, picked, view };
}

module.exports = { build, itemKey };
