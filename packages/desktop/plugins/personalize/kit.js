// CloseCode (see FORK.md): how Settings › Personalization draws its sections, lists, forms and search, once for its six
// tabs, as the app draws its own settings (`features/settings/src/rows.rs` and `pages/`): the measures are the app's.

const ui = require("@opencode/ui");

const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" });
const NAME = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome", truncate: true, shrink: true, minW: 0 });
const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-muted", w: "full", wrap: true });
const NOTE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-faint", w: "full", wrap: true });
const MONO = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", mono: true, truncate: true, shrink: true, minW: 0 });
const COUNT = Object.freeze({ size: 11, weight: "medium", lineHeight: 16, color: "text-muted", tabular: true });
const TAB = Object.freeze({ size: 13, weight: "regular", lineHeight: 16, tracking: -0.04 });

module.exports = function install(env) {
    const { I18n, store, form, redraw } = env;

    // What the page edits: what every project shares, or the project whose settings show it.
    function scope() {
        return store.directory ? "project" : "global";
    }

    // The tabs, as the app's own Extensions pages have them: they go on to a second line where the page is narrow.
    function tabs(items, value, onChange) {
        return ui.row({ key: "personalize-tabs", w: "full", wrap: true, gap: 6 }, items.map((item) => {
            const picked = item.id === value;
            return ui.row({
                key: `personalize-tab-${item.id}`,
                role: "tab",
                label: item.label,
                selected: picked,
                h: 24,
                px: 8,
                radius: 6,
                center: true,
                fill: picked ? "surface-3" : undefined,
                hover: "surface-3",
                border: picked ? "border-weak" : undefined,
                onPress: () => onChange(item.id),
            }, [ui.text(item.label, Object.assign({}, TAB, { color: picked ? "text-chrome" : "text-muted" }))]);
        }));
    }

    // A section: its title, how many entries it has, what they are, and its action at the end of the title's line.
    function section(key, head, children) {
        return ui.col({ key, w: "full", gap: 16 }, [
            ui.row({ key: `${key}-head`, w: "full", gap: 16, align: "start" }, [
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 8 }, [
                    ui.row({ align: "center", gap: 6 }, [
                        ui.text(head.title, TITLE),
                        head.count ? ui.row({ h: 16, minW: 16, px: 4, center: true, radius: 3, fill: "surface-2" }, [ui.text(String(head.count), COUNT)]) : null,
                    ]),
                    head.description ? ui.text(head.description, MUTED) : null,
                ]),
                head.action ? ui.row({ key: `${key}-action`, h: 16, align: "center" }, [head.action]) : null,
            ]),
        ].concat(children));
    }

    function addButton(key, text, onPress) {
        return ui.button({ key, text, icon: "plus", variant: "ghost-muted", disabled: store.busy, onPress });
    }

    // A card of entries, a rule between them.
    function list(key, rows) {
        return ui.settingsList({ key, catalog: true }, rows);
    }

    function row(key, children) {
        return ui.row({ key, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, children);
    }

    // An entry's name, what follows it on its line, and what it is: a sentence, or nodes of its own.
    function words(name, detail, beside) {
        return ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
            ui.row({ w: "full", align: "center", gap: 8 }, [ui.text(name, NAME)].concat(beside || [])),
        ].concat(typeof detail === "string" ? [ui.text(detail, Object.assign({}, MUTED, { maxLines: 2 }))] : detail || []));
    }

    function empty(key, text) {
        return list(key, [row(`${key}-row`, [ui.text(text, MUTED)])]);
    }

    // An entry's Edit and Remove. Removing asks for a second press.
    function entryActions(id, onEdit, onRemove) {
        const asking = form.confirm === id;
        return ui.row({ key: `${id}-actions`, align: "center", gap: 4, mr: -8 }, [
            onEdit ? ui.button({ key: `${id}-edit`, text: I18n.T("edit"), variant: "ghost-muted", disabled: store.busy, onPress: onEdit }) : null,
            ui.button({
                key: `${id}-remove`,
                text: I18n.T(asking ? "confirmRemove" : "remove"),
                variant: "danger",
                disabled: store.busy,
                onPress: () => {
                    form.confirm = asking ? null : id;
                    if (asking) {
                        onRemove();
                        return;
                    }
                    redraw();
                },
            }),
        ]);
    }

    // The first field of a form that opens takes the focus, once it is drawn: the page scrolls to it.
    function focus(editor) {
        task.spawn(async () => {
            await task.wait(0.05);
            editor.Focus();
        });
    }

    // A form: its fields in one card, then Cancel and Save. It takes its tab's place while it is open.
    function formSection(key, title, fields, actions) {
        return section(key, { title }, [ui.settingsList({ key: `${key}-fields` }, fields), actions]);
    }

    // A field under its name and what to put in it, as a project's startup script.
    function labelled(key, label, field, help, after) {
        return ui.col({ key: `${key}-row`, w: "full", gap: 12, py: 20 }, [
            ui.col({ w: "full", gap: 8 }, [ui.text(label, TITLE), help ? ui.text(help, MUTED) : null]),
            field,
        ].concat(after || []));
    }

    function input(key, editor, label, options) {
        return ui.field(Object.assign({ key, editor, label, w: "full" }, options));
    }

    // Closes a form the server took, unless another one was opened since.
    function closes(kind, opened) {
        return () => {
            if (form[kind] === opened) {
                form[kind] = null;
            }
        };
    }

    function formActions(key, valid, onCancel, onSave) {
        return ui.row({ key: `${key}-actions`, w: "full", align: "center", justify: "end", gap: 8 }, [
            ui.button({ key: `${key}-cancel`, text: I18n.T("cancel"), variant: "neutral", onPress: onCancel }),
            ui.button({ key: `${key}-save`, text: I18n.T("save"), variant: "contrast", disabled: store.busy || !valid, onPress: onSave }),
        ]);
    }

    // The app's settings search (`settings::pages::filter_box`), which no `ui.field` variant draws.
    function search(key, editor, placeholder) {
        const typed = editor.Text() !== "";
        const focused = editor.Focused();
        const whole = { top: 0, right: 0, bottom: 0, left: 0 };
        return ui.row({ key, w: "full", h: 36, pl: 16, pr: 8, gap: 8, align: "center", radius: 6, hover: "surface-2" }, [
            ui.box({ key: `${key}-fill`, pin: whole, radius: 6, fill: "surface-2", opacity: focused || typed ? 1 : 0.6, border: focused ? "border-focus" : undefined }),
            ui.icon("magnifying-glass", { size: 16, color: "icon-weak" }),
            ui.field({ key: `${key}-input`, editor, variant: "bare", placeholder, label: placeholder, keys: ["Escape"] }),
            typed
                ? ui.box({ key: `${key}-clear`, role: "button", label: I18n.T("clear"), w: 20, h: 20, radius: 4, center: true, hover: "surface-hover", press: "surface-press", onPress: () => { editor.SetText(""); editor.Focus(); } }, [ui.icon("xmark-small", { size: 16, color: "icon-weak" })])
                : null,
        ]);
    }

    function noResults(key, query) {
        return ui.row({ key, w: "full", py: 48, px: 24, justify: "center" }, [ui.text(I18n.T("noResults", { query }), Object.assign({}, MUTED, { w: undefined }))]);
    }

    // On a project's page: what every project shares is one click away, on the general page.
    function shared(text, tab) {
        return ui.settingsList({ key: `shared-${tab}` }, [
            ui.settingsRow(
                { id: `personalize-shared-${tab}`, title: I18n.T("sharedTitle"), description: I18n.T(text) },
                ui.button({ key: `shared-${tab}-open`, text: I18n.T("sharedOpen"), variant: "neutral", onPress: () => env.openAt(tab) }),
            ),
        ]);
    }

    return { TITLE, NAME, MUTED, NOTE, MONO, scope, form, tabs, section, addButton, list, row, words, empty, entryActions, focus, formSection, labelled, input, formActions, closes, search, noResults, shared };
};
