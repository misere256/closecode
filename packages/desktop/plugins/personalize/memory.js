// CloseCode (see FORK.md): the "Memory" tab of Settings › Personalization and of a project's Personalization tab: the
// notes agents keep from one conversation to the next, about you everywhere or about one project. The page lists,
// corrects and removes them, and adds the ones you want every agent to have.

const ui = require("@opencode/ui");

const PREVIEW = 160;

module.exports = function install(env, kit) {
    const { ctx, I18n, store, mutate, redraw } = env;
    const { MONO, form } = kit;
    const ed = { title: ctx.CreateEditor(""), text: ctx.CreateEditor("") };

    function open(note) {
        form.note = { name: note ? note.name : null };
        ed.title.SetText(note ? note.title : "");
        ed.text.SetText(note ? note.text : "");
        redraw();
        kit.focus(ed.title);
    }

    function noteForm() {
        const name = form.note.name;
        const title = ed.title.Text().trim();
        const valid = title !== "" && ed.text.Text().trim() !== "";
        return kit.formSection("note-form", I18n.T(name ? "noteEdit" : "noteNew"), [
            kit.labelled("note-title", I18n.T("noteTitle"), kit.input("note-title", ed.title, I18n.T("noteTitle"), { placeholder: I18n.T("noteTitlePlaceholder") })),
            kit.labelled("note-text", I18n.T("noteText"), kit.input("note-text", ed.text, I18n.T("noteText"), { multiline: true, placeholder: I18n.T("noteTextPlaceholder"), minH: 180 })),
        ], kit.formActions("note", valid, () => { form.note = null; redraw(); }, () => {
            const body = { scope: kit.scope(), title, text: ed.text.Text() };
            mutate("PUT", "/memory", name ? Object.assign({ name }, body) : body, I18n.T("noteSaved"), undefined, kit.closes("note", form.note));
        }));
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
        return kit.row(id, [
            kit.words(note.title, preview(note)),
            kit.entryActions(id, note.text === null ? null : () => open(note), () => mutate("POST", "/memory/remove", { scope: kit.scope(), name: note.name }, I18n.T("noteRemoved"))),
        ]);
    }

    function tab() {
        if (form.note) {
            return noteForm();
        }
        const project = kit.scope() === "project";
        const memory = (store.snapshot.memory || []).find((item) => item.scope === kit.scope());
        if (!memory) {
            return kit.empty("memory-off", I18n.T("memoryOff"));
        }
        return ui.col({ key: "tab-memory", w: "full", gap: 32 }, [
            kit.section("memory-own", {
                title: I18n.T(project ? "memoryProject" : "memoryOwn"),
                count: memory.notes.length,
                description: I18n.T(project ? "memoryProjectDesc" : "memoryDesc"),
                action: kit.addButton("note-new", I18n.T("noteNew"), () => open(null)),
            }, [
                memory.notes.length > 0 ? kit.list("memory-list", memory.notes.map(noteRow)) : kit.empty("memory-empty", I18n.T("memoryEmpty")),
                ui.text(memory.directory, MONO),
            ]),
            project ? kit.shared("memorySharedHint", "memory") : null,
        ]);
    }

    return { tab, version: () => Object.values(ed).map((e) => e.Version()).join(".") };
};
