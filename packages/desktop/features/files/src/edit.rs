//! CloseCode (see FORK.md): editing an open text file in the side panel. OpenCode only reads it
//! and takes line comments; here the toolbar's pencil swaps the code view for a text field, and
//! saving writes it back through the server (`experimental.fs.write`), then reads it again.

use opencode_ui::palette::Pal;
use opencode_ui::style::{CODE, UI_SMALL};
use rune::{El, KeyEvent, TextEdit, Tx, col, text};

use crate::{FilesHost, FilesJob, FilesReply, SessionFiles};

/// The clickable space under the text that focuses it.
const EDIT_TAIL_H: f32 = 320.0;

/// The largest file the panel edits: a text field holds the whole file.
pub const MAX_EDIT_BYTES: usize = 2 << 20;

/// An open file being edited: its field, and whether a save is under way or failed.
#[derive(Clone, Default)]
pub struct FileEdit {
    pub text: TextEdit,
    pub saving: bool,
    pub error: Option<String>,
}

/// What the toolbar offers for `path`.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
pub enum EditState {
    /// Not a text file the panel can write (media, preview only, virtual, too large).
    None,
    /// A text file shown read-only, with the pencil.
    Can,
    /// Being edited, with Save and Cancel.
    Editing { saving: bool },
}

pub fn state(ws: &SessionFiles, path: &str) -> EditState {
    if let Some(e) = ws.edits.get(path) {
        return EditState::Editing { saving: e.saving };
    }
    let editable = !crate::data::is_virtual(path)
        && ws.docs.get(path).is_some_and(|d| d.content().is_text() && d.text().len() <= MAX_EDIT_BYTES);
    if editable { EditState::Can } else { EditState::None }
}

pub fn start(host: &mut dyn FilesHost, sid: &str, path: &str, tx: &mut Tx) {
    let Some(ws) = host.files_mut().sessions.get_mut(sid) else { return };
    let Some(current) = ws.docs.get(path).map(|d| d.text().to_owned()) else { return };
    tx.instant();
    ws.edits.insert(path.to_owned(), FileEdit { text: TextEdit::new(&current), saving: false, error: None });
    // Typing starts at once, without first clicking into the text.
    tx.focus(field_key(sid, path), false);
}

fn field_key(sid: &str, path: &str) -> String {
    format!("files-edit-field-{sid}-{path}")
}

pub fn cancel(host: &mut dyn FilesHost, sid: &str, path: &str, tx: &mut Tx) {
    if let Some(ws) = host.files_mut().sessions.get_mut(sid)
        && ws.edits.get(path).is_some_and(|e| !e.saving)
    {
        tx.instant();
        ws.edits.remove(path);
    }
}

pub fn save(host: &mut dyn FilesHost, sid: &str, path: &str, tx: &mut Tx) {
    let Some(directory) = crate::data::read_directory(host, sid, path) else { return };
    let Some(server_base) = host.live_server().map(|s| s.base.clone()) else {
        set_error(host, sid, path, opencode_i18n::t!("closecode.files.edit.offline").to_owned(), tx);
        return;
    };
    let Some(edit) = host.files_mut().sessions.get_mut(sid).and_then(|w| w.edits.get_mut(path)) else { return };
    if edit.saving {
        return;
    }
    tx.instant();
    edit.saving = true;
    edit.error = None;
    let content = edit.text.text.clone();
    host.spawn_job(FilesJob::WriteFile {
        session_id: sid.to_owned(),
        server_base,
        directory,
        path: path.to_owned(),
        content,
    });
}

fn set_error(host: &mut dyn FilesHost, sid: &str, path: &str, error: String, tx: &mut Tx) {
    if let Some(edit) = host.files_mut().sessions.get_mut(sid).and_then(|w| w.edits.get_mut(path)) {
        tx.instant();
        edit.saving = false;
        edit.error = Some(error);
    }
}

/// Writes a [`FilesJob::WriteFile`] off the UI thread.
pub async fn execute(server: &opencode_kit::client::Server, job: FilesJob) -> FilesReply {
    let FilesJob::WriteFile { session_id, server_base, directory, path, content } = job else {
        unreachable!("edit::execute takes WriteFile jobs")
    };
    let error = server.write_file(&directory, &path, content.as_bytes()).await.err().map(|e| match e {
        opencode_kit::client::UploadError::Failed(msg) => *msg,
        other => format!("{other:?}"),
    });
    FilesReply::FileWritten { session_id, server_base, path, error }
}

/// Applies a [`FilesReply::FileWritten`] from the server the panel still shows.
pub fn apply(host: &mut dyn FilesHost, reply: FilesReply, tx: &mut Tx) {
    let FilesReply::FileWritten { session_id, server_base, path, error } = reply else { return };
    if host.live_server().is_some_and(|s| s.base == server_base) {
        apply_written(host, &session_id, &path, error, tx);
    }
}

/// The server answered a save: on success the field closes and the file is read again.
pub fn apply_written(host: &mut dyn FilesHost, sid: &str, path: &str, error: Option<String>, tx: &mut Tx) {
    if let Some(error) = error {
        set_error(host, sid, path, error, tx);
        return;
    }
    if let Some(ws) = host.files_mut().sessions.get_mut(sid) {
        tx.instant();
        ws.edits.remove(path);
    }
    crate::watch::reload(host, sid, path);
    let name = opencode_kit::path::basename(path).to_owned();
    host.toast_succeed(opencode_i18n::t!("closecode.files.edit.saved").to_owned(), name);
}

pub fn edit_text<'a>(host: &'a mut dyn FilesHost, sid: &str, path: &str) -> Option<&'a mut TextEdit> {
    host.files_mut().sessions.get_mut(sid).and_then(|w| w.edits.get_mut(path)).map(|e| &mut e.text)
}

/// Ctrl+S (Cmd+S) saves, Escape cancels.
pub fn on_key(host: &mut dyn FilesHost, sid: &str, path: &str, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if ev.is_command('s') {
        save(host, sid, path, tx);
        return true;
    }
    if ev.key == rune::Key::Escape && ev.mods == rune::Mods::default() {
        cancel(host, sid, path, tx);
        return true;
    }
    false
}

/// The field over the whole code area, with a save error above it.
pub fn view<H: FilesHost + 'static>(p: &Pal, sid: &str, path: &str, edit: &FileEdit, spellcheck: bool) -> El {
    let (sid_e, path_e) = (sid.to_owned(), path.to_owned());
    let (sid_k, path_k) = (sid.to_owned(), path.to_owned());
    let field = opencode_ui::style::field(&edit.text, CODE)
        .key(field_key(sid, path))
        .label_static(opencode_i18n::t!("closecode.files.edit.label"))
        .color(p.text)
        .w_full()
        .min_h(0.0)
        .caret(p.text, p.selection)
        .selection_style(p.field_selection)
        .spellcheck(spellcheck && !spellcheck_off(path))
        .on_edit(move |s: &mut H| -> &mut TextEdit {
            // The field exists only while the file is edited; once it closes, a spare takes input.
            let crate::FilesPane { sessions, spare_edit, .. } = s.files_mut();
            sessions.get_mut(&sid_e).and_then(|w| w.edits.get_mut(&path_e)).map_or(spare_edit, |e| &mut e.text)
        })
        .on_input_key(move |s: &mut H, ev: &KeyEvent, tx: &mut Tx| on_key(s, &sid_k, &path_k, ev, tx));
    // Below a short file, a click on the empty space still lands in the text, as in an editor.
    let focus_key = field_key(sid, path);
    let tail = col()
        .key("files-edit-tail")
        .w_full()
        .min_h(EDIT_TAIL_H)
        .on_press(move |_: &mut H, tx: &mut Tx| tx.focus(focus_key.clone(), false));
    let body = col().w_full().px(20.0).py(12.0).child(field).child(tail);
    let scroll = opencode_ui::scroller::scroller(format!("files-edit-scroll-{sid}-{path}"))
        .build::<H>(p, col().w_full().grow(1.0).min_h(0.0), body);
    let mut out = col().key("files-edit").w_full().grow(1.0).min_h(0.0).fill(p.code_bg);
    if let Some(error) = &edit.error {
        out = out.child(
            col()
                .key("files-edit-error")
                .w_full()
                .px(20.0)
                .py(8.0)
                .fill(p.layer1)
                .child(text(error.clone()).font(UI_SMALL).color(p.danger).wrap()),
        );
    }
    out.child(scroll)
}

/// Code and data files read better without spellcheck squiggles; prose keeps it.
fn spellcheck_off(path: &str) -> bool {
    !matches!(
        path.rsplit('.').next().map(str::to_ascii_lowercase).as_deref(),
        Some("md" | "markdown" | "txt" | "rst" | "adoc")
    )
}
