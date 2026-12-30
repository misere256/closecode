// CloseCode (see FORK.md): a conversation's own instructions, as a pill above its composer. They are a session
// instruction entry (`/api/experimental/session/:id/instructions/entries/conversation`): the server keeps them with
// the session and tells the model at the next step, on top of the global and project instructions.

const ui = require("@opencode/ui");

const KEY = "conversation";
const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-muted", w: "full", wrap: true });
const HEAD = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-chrome" });

module.exports = function install(env) {
    const { ctx, I18n, Server, Toast, failure, redraw, changed } = env;
    const Popover = ctx.GetService("Popover");
    const editor = ctx.CreateEditor("");
    // Per session: the saved text (null until read), why it could not be read, whether a read or a save is in flight.
    const sessions = new Map();
    let filledFor = null;

    function entry(sessionId) {
        let e = sessions.get(sessionId);
        if (!e) {
            e = { text: null, error: null, reading: false, saving: false };
            sessions.set(sessionId, e);
        }
        return e;
    }

    function path(sessionId) {
        return `/api/experimental/session/${Server.EncodeUri(sessionId)}/instructions/entries`;
    }

    function read(sessionId) {
        const e = entry(sessionId);
        if (e.reading || e.text !== null || e.error !== null) {
            return;
        }
        e.reading = true;
        task.spawn(async () => {
            const res = await Server.RequestAsync("GET", path(sessionId));
            e.reading = false;
            // Read as empty, it would be saved over what the conversation has.
            if (!res || !res.ok || !res.json || !Array.isArray(res.json.data)) {
                e.error = failure(res);
                redraw();
                return;
            }
            const list = res.json.data;
            const found = list.find((item) => item.key === KEY);
            e.text = found && typeof found.value === "string" ? found.value : "";
            if (filledFor === sessionId) {
                editor.SetText(e.text);
            }
            redraw();
        });
    }

    function save(sessionId, text) {
        const e = entry(sessionId);
        e.saving = true;
        redraw();
        task.spawn(async () => {
            const trimmed = text.trim();
            const res = trimmed === ""
                ? await Server.RequestAsync("DELETE", `${path(sessionId)}/${KEY}`)
                : await Server.RequestAsync("PUT", `${path(sessionId)}/${KEY}`, { value: trimmed });
            e.saving = false;
            if (res && res.ok) {
                e.text = trimmed;
                Popover.Close();
                Toast.Success(trimmed === "" ? I18n.T("convCleared") : I18n.T("convSaved"));
            } else {
                Toast.Error(I18n.T("saveFailed"), failure(res));
            }
            redraw();
        });
    }

    ctx.AddComposerPill({
        id: "conversation-instructions",
        order: 20,
        show(props) {
            changed.Version();
            if (!props.sessionId) {
                return null;
            }
            const e = entry(props.sessionId);
            read(props.sessionId);
            const set = typeof e.text === "string" && e.text !== "";
            return {
                label: set ? I18n.T("convPillSet") : I18n.T("convPill"),
                icon: "edit",
                tone: set ? "accent" : undefined,
                title: I18n.T("convTitle"),
            };
        },
        renderMenu(view, props) {
            const sessionId = props.sessionId;
            const e = entry(sessionId);
            if (filledFor !== sessionId) {
                filledFor = sessionId;
                const text = e.text || "";
                task.spawn(() => editor.SetText(text));
            }
            return view.Memo(`conv-${sessionId}`, `${changed.Version()}:${editor.Version()}:${I18n.Locale().id}`, () =>
                ui.col({ key: "conv-menu", w: "full", gap: 12, px: 8, py: 8 }, [
                    ui.col({ w: "full", gap: 6 }, [ui.text(I18n.T("convTitle"), HEAD), ui.text(I18n.T("convDesc"), MUTED)]),
                    ui.field({
                        key: "conv-field",
                        editor,
                        multiline: true,
                        placeholder: I18n.T("convPlaceholder"),
                        label: I18n.T("convTitle"),
                        w: "full",
                        minH: 120,
                        disabled: e.saving || e.text === null,
                    }),
                    e.error === null ? null : ui.col({ key: "conv-failed", w: "full", align: "start", gap: 8 }, [
                        ui.text(I18n.T("loadFailed", { error: e.error }), Object.assign({}, MUTED, { color: "status-danger" })),
                        ui.button({ key: "conv-retry", text: I18n.T("retry"), size: "small", variant: "neutral", onPress: () => { e.error = null; read(sessionId); redraw(); } }),
                    ]),
                    ui.row({ key: "conv-actions", w: "full", align: "center", gap: 8 }, [
                        ui.button({ key: "conv-project", text: I18n.T("convProject"), size: "small", variant: "ghost-muted", ml: -8, onPress: () => { Popover.Close(); env.openProject("instructions"); } }),
                        ui.row({ grow: 1 }, []),
                        e.text ? ui.button({ key: "conv-clear", text: I18n.T("convClear"), size: "small", variant: "ghost-muted", disabled: e.saving, onPress: () => save(sessionId, "") }) : null,
                        ui.button({
                            key: "conv-save",
                            text: I18n.T("save"),
                            size: "small",
                            variant: "contrast",
                            disabled: e.saving || e.text === null || editor.Text().trim() === (e.text || ""),
                            onPress: () => save(sessionId, editor.Text()),
                        }),
                    ]),
                ])
            );
        },
    });
};
