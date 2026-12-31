// CloseCode (see FORK.md): the list the user ticks what to export or import from, by kind. A kind's own box ticks all of
// it, and its line opens to show what it holds.

const KINDS = ["project", "session", "files", "instructions", "agent", "skill", "command", "memory", "automation", "server", "plugin", "provider", "setting", "permission", "secret", "startup", "theme", "preferences"];
// The settings of the config file people know by another name than their key.
const SETTINGS = ["model", "default_agent", "agents", "commands", "permissions", "experimental", "compaction", "formatter", "lsp", "shell", "mcp"];
// The kinds with one entry, which has no name of its own.
const SINGLE = ["files", "startup"];
// A history can hold thousands of sessions: more show when asked.
const PAGE = 50;

const DETAIL = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0, w: "full" });
const COUNT = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-muted", tabular: true });

const itemKey = (entry) => `${entry.kind}:${entry.name}`;

// `importing`: the entries are a file's, compared with what is here. `allowed` says what can be ticked, and `loose` whether
// the sessions are those without a project.
function build({ ui, I18n, redraw, id, importing, allowed, loose }) {
    let entries = [];
    const chosen = new Set();
    // How many lines each open kind shows.
    const open = new Map();

    const kindLabel = (kind) => I18n.T(kind === "session" && loose() ? "looseSessions" : `kind.${kind}`);
    const isOn = (entry) => allowed(entry) && chosen.has(itemKey(entry));

    function fill(next) {
        const known = new Set(entries.map(itemKey));
        const before = new Set(chosen);
        entries = next;
        chosen.clear();
        for (const entry of next) {
            const key = itemKey(entry);
            // A reload keeps what the user unticked.
            if (!known.has(key) || before.has(key)) {
                chosen.add(key);
            }
        }
    }

    const picked = () => entries.filter(isOn);

    function set(list, on) {
        for (const entry of list.filter(allowed)) {
            if (on) {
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
        if (SINGLE.includes(entry.kind)) {
            return I18n.T(`kind.${entry.kind}`);
        }
        if (entry.kind === "setting" && SETTINGS.includes(entry.name)) {
            return I18n.T(`setting.${entry.name}`);
        }
        return entry.title || (entry.kind === "session" ? I18n.T("untitled") : entry.name);
    }

    function size(bytes) {
        const units = ["B", "KB", "MB", "GB"];
        const step = Math.min(units.length - 1, bytes > 0 ? Math.floor(Math.log(bytes) / Math.log(1000)) : 0);
        return I18n.T(`size.${units[step]}`, { value: I18n.Number(bytes / 1000 ** step, { maxFraction: step === 0 ? 0 : 1 }) });
    }

    function detail(entry) {
        if (entry.kind === "memory") {
            return entry.name;
        }
        return [
            entry.detail,
            entry.updated ? I18n.Date(entry.updated, "monthDayYearTime") : null,
            entry.kind === "project" ? I18n.T("sessionCount", { count: I18n.Number(entry.sessions || 0) }) : null,
            entry.kind === "session" && entry.sessions ? I18n.T("agentCount", { count: I18n.Number(entry.sessions) }) : null,
            entry.files ? I18n.T("fileCount", { count: I18n.Number(entry.files) }) : null,
            entry.bytes ? size(entry.bytes) : null,
        ].filter(Boolean).join(" · ");
    }

    function badges(entry) {
        const badge = (text, variant) => ui.badge({ text: I18n.T(text), variant });
        return [
            entry.runs ? badge("badge.runs", "subtle") : null,
            entry.secrets ? badge(importing ? "badge.missing" : "badge.secrets", "subtle") : null,
            entry.kind === "files" ? null : {
                new: () => badge("badge.new", "success"),
                different: () => badge("badge.different", "warning"),
                same: () => badge("badge.same", "subtle"),
                failed: () => badge(entry.error === "memory-off" ? "badge.memoryOff" : "badge.failed", "danger"),
            }[entry.status]?.(),
        ].filter(Boolean);
    }

    function row(entry, busy) {
        const key = `${id}-${itemKey(entry)}`;
        const text = detail(entry);
        return ui.row({ key, w: "full", pl: 28, py: 8, gap: 16, align: "center" }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                ui.checkbox({
                    key: `${key}-box`,
                    text: label(entry),
                    checked: isOn(entry),
                    surface: "layer-1",
                    disabled: busy || !allowed(entry),
                    onChange: (ev) => set([entry], ev.checked),
                }),
                text ? ui.row({ w: "full", pl: 24 }, [ui.text(text, DETAIL)]) : null,
            ]),
            ui.row({ align: "center", gap: 6 }, badges(entry)),
        ]);
    }

    function group(kind, list, busy) {
        const on = list.filter(isOn).length;
        const can = list.filter(allowed).length;
        const shown = open.get(kind) || 0;
        const toggle = I18n.T(shown ? "hide" : "show");
        return ui.col({ key: `${id}-${kind}`, w: "full", py: 12, gap: 4 }, [
            ui.row({ key: `${id}-${kind}-head`, w: "full", minH: 24, gap: 12, align: "center" }, [
                ui.checkbox({
                    key: `${id}-${kind}-box`,
                    text: kindLabel(kind),
                    checked: can > 0 && on === can,
                    indeterminate: on > 0 && on < can,
                    surface: "layer-1",
                    disabled: busy || can === 0,
                    onChange: () => set(list, on < can),
                }),
                ui.row({ grow: 1 }, []),
                ui.text(SINGLE.includes(kind) ? detail(list[0]) : I18n.T("chosen", { on: I18n.Number(on), total: I18n.Number(list.length) }), COUNT),
                // Nothing more to say of the files: their count is here already.
                kind === "files" ? null : ui.button({
                    key: `${id}-${kind}-open`,
                    text: toggle,
                    label: `${toggle} ${kindLabel(kind)}`,
                    variant: "ghost-muted",
                    onPress: () => {
                        if (shown) {
                            open.delete(kind);
                        } else {
                            open.set(kind, PAGE);
                        }
                        redraw();
                    },
                }),
            ]),
        ].concat(list.slice(0, shown).map((entry) => row(entry, busy)), shown > 0 && shown < list.length ? [
            ui.row({ key: `${id}-${kind}-more`, w: "full", pl: 28, py: 4 }, [
                ui.button({
                    key: `${id}-${kind}-more-button`,
                    text: I18n.T("more", { count: I18n.Number(list.length - shown) }),
                    variant: "ghost-muted",
                    onPress: () => {
                        open.set(kind, shown + PAGE);
                        redraw();
                    },
                }),
            ]),
        ] : []));
    }

    function view(busy) {
        const kinds = KINDS.map((kind) => [kind, entries.filter((entry) => entry.kind === kind)]).filter(([, list]) => list.length > 0);
        const can = entries.filter(allowed);
        const on = can.filter(isOn).length;
        return ui.settingsList({ key: `${id}-list`, catalog: true }, [
            ui.row({ key: `${id}-all`, w: "full", minH: 48, align: "center" }, [
                ui.checkbox({
                    key: `${id}-all-box`,
                    text: I18n.T("all"),
                    checked: can.length > 0 && on === can.length,
                    indeterminate: on > 0 && on < can.length,
                    surface: "layer-1",
                    disabled: busy || can.length === 0,
                    onChange: () => set(entries, on < can.length),
                }),
            ]),
        ].concat(kinds.map(([kind, list]) => group(kind, list, busy))));
    }

    return { fill, picked, view };
}

module.exports = { build };
