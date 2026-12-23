//! CloseCode (see FORK.md): putting the code back without touching the conversation. Nothing
//! shows before the server answers, so there is no state to keep here: the toast that says what
//! went back carries what undoes it.

use opencode_kit::client::{RestoreTarget, RestoredFiles, Write};
use opencode_kit::wire_error::WireError;

use super::{RewindHost, can_rewind_session, on_server};

/// The restored-files toast's Undo: the files, and the snapshot from just before they went back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UndoFiles {
    pub server: String,
    pub session: String,
    pub snapshot: String,
    pub files: Vec<String>,
}

/// Whether the code alone can go back: a staged rewind already moved some files, and its undo
/// puts them where they were before it.
pub(super) fn can_restore(host: &dyn RewindHost, session: &str) -> bool {
    can_rewind_session(host, session)
        && !host.rewind().busy_on(host.rewind_server(), session)
        && host.session(session).is_some_and(|i| !i.has_revert())
}

/// Puts the files `session` changed since message `mid` back as they were then.
pub(super) fn restore(host: &mut dyn RewindHost, session: &str, mid: &str) {
    if !can_restore(host, session) { return; }
    // The fixture and the storybook have no files: they show what a server's answer would.
    if host.is_simulated() {
        let files = vec!["src/main.rs".to_owned()];
        files_restored(host, session, Ok(RestoredFiles { snapshot: Some(String::new()), files }));
        return;
    }
    send(host, session, RestoreTarget::Message(mid.to_owned()));
}

/// The toast's Undo, on the server whose files it moved.
pub fn undo_files(host: &mut dyn RewindHost, undo: UndoFiles) {
    let UndoFiles { server, session, snapshot, files } = undo;
    if on_server(host, &server, |h| send(h, &session, RestoreTarget::Snapshot { snapshot, files })).is_none() {
        host.toast_fail(opencode_i18n::t!("common.requestFailed").to_owned(), opencode_i18n::t!("rune.send.disconnected").to_owned());
    }
}

fn send(host: &mut dyn RewindHost, session: &str, target: RestoreTarget) {
    if host.is_simulated() || host.send_write(Write::RestoreFiles { session: session.to_owned(), target }) { return; }
    let why = host.status_text().to_owned();
    host.toast_fail(opencode_i18n::t!("common.requestFailed").to_owned(), why);
}

/// `Incoming::FilesRestored`.
pub fn files_restored(host: &mut dyn RewindHost, session: &str, result: Result<RestoredFiles, WireError>) {
    match result {
        Ok(RestoredFiles { snapshot: Some(snapshot), files }) if !files.is_empty() => {
            let count = files.len();
            let undo = UndoFiles { server: host.rewind_server().to_owned(), session: session.to_owned(), snapshot, files };
            host.toast_files_restored(undo, count);
        }
        Ok(_) => host.toast_say(opencode_i18n::t!("rune.rewind.noFiles").to_owned(), opencode_i18n::t!("rune.rewind.noFiles.description").to_owned()),
        Err(e) => {
            let why = host.format_wire_error(&e);
            host.toast_fail(opencode_i18n::t!("common.requestFailed").to_owned(), why);
        }
    }
}
