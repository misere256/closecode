//! CloseCode (see FORK.md): Move to… in a session's menu. The session goes on in another project or folder
//! (`POST /api/session/:id/move`, the same move the missing-folder card makes): its history stays, and the sidebar
//! files it under its new project once the server's `session.moved` arrives. Picks come back as `move:to:<folder>`,
//! or `move:pick` for a folder chosen in the system dialog.

use opencode_i18n::t;
use opencode_kit::servers::ServerKey;
use opencode_ui::popup::{Item, Menu};
use rune::{FileDialogOptions, Tx};

use crate::App;
use crate::jobs::Apply;
use crate::servers::runtime::same_peer_key;

/// The folders offered, in menu order: every project of the active server but the one the session works in.
fn targets(s: &App, session: &str) -> Vec<(String, String)> {
    let here = s.session(session).map(|i| crate::projects::clean_dir(&i.directory)).unwrap_or_default();
    s.projects
        .iter()
        .filter(|p| crate::projects::clean_dir(&p.directory) != here)
        .map(|p| (opencode_feature_settings::pages::projects::name(p), p.directory.clone()))
        .collect()
}

/// The submenu, or none for a session of a server this window isn't on (the move goes to the active one).
pub(crate) fn submenu(s: &App, server: &ServerKey, session: &str) -> Option<Menu> {
    if session.is_empty() || !same_peer_key(server, s.checkout.active_untracked()) {
        return None;
    }
    let title = t!("closecode.session.moveTo");
    let menu = targets(s, session)
        .into_iter()
        .fold(Menu::new(title), |m, (name, directory)| m.item(Item::new(format!("move:to:{directory}"), name)));
    Some(menu.separator().item(Item::new("move:pick", format!("{}\u{2026}", t!("closecode.session.moveChoose")))))
}

/// Runs a `move:` pick; false for any other.
pub(crate) fn run(s: &mut App, session: &str, picked: &str, tx: &mut Tx) -> bool {
    let Some(rest) = picked.strip_prefix("move:") else { return false };
    if rest == "pick" {
        let id = session.to_owned();
        let options = FileDialogOptions { title: t!("closecode.session.moveChooseTitle").into(), ..Default::default() };
        tx.open_folder(options, move |s: &mut App, picked, _tx: &mut Tx| {
            match picked {
                Ok(Some(folder)) => start(s, id, folder.to_string_lossy().into_owned()),
                Ok(None) => {}
                Err(e) => crate::status_toast::fail(s, t!("closecode.session.moveFailed"), e.to_string()),
            }
        });
        return true;
    }
    if let Some(directory) = rest.strip_prefix("to:") {
        start(s, session.to_owned(), directory.to_owned());
    }
    true
}

/// Asks the server to move `session` to `directory`, then reads the session again so the sidebar follows even
/// when the event lags.
fn start(s: &mut App, session: String, directory: String) {
    s.job_async(move |srv| async move {
        let result = srv.move_session_within(&session, &directory, std::time::Duration::from_secs(60)).await;
        Box::new(move |s: &mut App, _tx: &mut Tx| match result {
            Ok(()) => {
                s.fetch_info(&session);
                let name = crate::projects::folder_name(&directory);
                crate::status_toast::succeed(s, t!("closecode.session.moved.title"), &t!("closecode.session.moved.description", name = name));
            }
            Err(e) => crate::status_toast::failed_wire(s, t!("closecode.session.moveFailed"), &e),
        }) as Apply
    });
}
