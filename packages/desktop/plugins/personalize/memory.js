// CloseCode (see FORK.md): the "Memory" tab of Settings › Personalization and of a project's Personalization tab: the
// notes agents keep from one conversation to the next, about you everywhere or about one project. The page lists,
// corrects and removes them, and adds the ones you want every agent to have.

const ui = require("@opencode/ui");

const NAME = Object.freeze({ size: 13, lineHeight: 18, color: "text-strong", truncate: true });
const PREVIEW = 160;

module.exports = function install(env, kit) {
    const { ctx, I18n, store, mutate, redraw } = env;
    const { TITLE, MUTED, MONO, card, ruled, sectionHead, confirmButton, form } = kit;
    const ed = { title: ctx.CreateEditor(""), text: ctx.CreateEditor("") };

    function open(note) {
        form.note = { name: note ? note.name : null };
        ed.title.SetText(note ? note.title : "");
        ed.text.SetText(note ? note.text : "");
        redraw();
    }

    function noteForm() {
        const name = form.note.name;
        const title = ed.title.Text().trim();
        const valid = title !== "" && ed.text.Text().trim() !== "";
        return card("note-form", [
            ui.text(I18n.T(name ? "noteEdit" : "noteNew"), TITLE),
            ui.field({ key: "note-title", editor: ed.title, placeholder: I18n.T("noteTitlePlaceholder"), label: I18n.T("noteTitle"), w: "full", size: "small" }),
            ui.field({ key: "note-text", editor: ed.text, multiline: true, placeholder: I18n.T("noteTextPlaceholder"), label: I18n.T("noteText"), w: "full", minH: 180 }),
            ui.row({ key: "note-actions", w: "full", align: "center", justify: "end", gap: 8 }, [
                ui.button({ key: "note-cancel", text: I18n.T("cancel"), size: "small", variant: "ghost", onPress: () => { form.note = null; redraw(); } }),
                ui.button({
                    key: "note-save",
                    text: I18n.T("save"),
                    size: "small",
                    variant: "primary",
                    disabled: store.busy || !valid,
                    onPress: () => {
                        const body = { scope: kit.scope(), title, text: ed.text.Text() };
                        form.note = null;
                        mutate("PUT", "/memory", name ? Object.assign({ name }, body) : body, I18n.T("noteSaved"));
                    },
                }),
            ]),
        ]);
    }

    // A note's first words, without its Markdown marks or a heading that only repeats its title.
    function preview(note) {
        if (note.text === null) {
            return I18n.T("noteTooLarge");
        }
        const text = note.text.split(/\r?\n/).map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).filter((line) => line !== "" && line !== note.title).join(" ");
        return text.length > PREVIEW ? `${text.slice(0, PREVIEW)}…` : text;
    }

    function noteRow(note) {
        const id = `note-${note.name}`;
        return ui.row({ key: id, w: "full", align: "center", gap: 12, px: 12, py: 9 }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
                ui.text(note.title, NAME),
                ui.text(preview(note), Object.assign({}, MUTED, { maxLines: 2 })),
            ]),
            note.text === null ? null : ui.button({ key: `${id}-edit`, text: I18n.T("edit"), size: "small", variant: "ghost", disabled: store.busy, onPress: () => open(note) }),
            confirmButton(id, () => mutate("POST", "/memory/remove", { scope: kit.scope(), name: note.name }, I18n.T("noteRemoved"))),
        ]);
    }

    function tab() {
        const project = kit.scope() === "project";
        const memory = (store.snapshot.memory || []).find((item) => item.scope === kit.scope());
        if (!memory) {
            return card("memory-off", [ui.text(I18n.T("memoryOff"), MUTED)]);
        }
        return ui.col({ key: "tab-memory", w: "full", gap: 10 }, [
            sectionHead("memory-head", `${I18n.T(project ? "memoryProject" : "memoryOwn")} (${memory.notes.length})`, form.note ? null : ui.button({ key: "note-new", text: I18n.T("noteNew"), size: "small", icon: "plus", onPress: () => open(null) })),
            ui.text(I18n.T(project ? "memoryProjectDesc" : "memoryDesc"), MUTED),
            form.note ? noteForm() : null,
            memory.notes.length > 0
                ? ui.col({ key: "memory-list", w: "full", radius: 8, fill: "surface-1", border: "border-weak" }, ruled(memory.notes.map(noteRow)))
                : form.note ? null : card("memory-empty", [ui.text(I18n.T("memoryEmpty"), MUTED)]),
            ui.text(memory.directory, MONO),
            project ? kit.sharedHint("memorySharedHint", "memory") : null,
        ]);
    }

    return { tab, version: () => Object.values(ed).map((e) => e.Version()).join(".") };
};
