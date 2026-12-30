//! CloseCode (see FORK.md): Remove project. The server forgets the project and what is stored with it (name, icon,
//! color, permissions, secrets) and leaves its folder on disk (`DELETE /api/experimental/project/:id`); this window
//! then drops it too. The server refuses while any session works in it, archived ones included, since they would go
//! with it: the project then only leaves this list, sessions kept, until its folder is opened again.

use opencode_i18n::t;
use opencode_kit::client::Server;
use opencode_kit::model::Project;
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::{WireError, WireKind};
use opencode_search::query::percent_encode;
use rune::Tx;

use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsReply, SettingsRequest};

/// How a project left.
#[derive(Clone, Copy, Debug)]
pub enum Removed {
    /// The server forgot it.
    Forgotten,
    /// It has sessions: they and the project stay on the server, out of this window's lists.
    OffList,
}

/// Asks the window's server to remove `x`.
pub fn start(s: &mut dyn SettingsHost, x: &Project, tx: &mut Tx) {
    tx.instant();
    let server = s.active_server_key();
    let name = crate::pages::projects::name(x);
    s.spawn_job(SettingsJob::ForServer {
        server: server.clone(),
        request: SettingsRequest::RemoveProject { server, id: x.id.clone(), name },
    });
}

/// Runs off the UI thread.
pub async fn execute(srv: &Server, server: ServerKey, id: String, name: String) -> SettingsReply {
    let result = srv.write("DELETE", &format!("/api/experimental/project/{}", percent_encode(&id)), None).await;
    let result = match result {
        Ok(_) => Ok(Removed::Forgotten),
        Err(e) if matches!(e.kind, WireKind::Status { status: 409, .. }) => Ok(Removed::OffList),
        Err(e) => Err(reason(&e)),
    };
    SettingsReply::ProjectRemoved { server, id, name, result }
}

/// Back on the UI thread.
pub fn apply(s: &mut dyn SettingsHost, server: ServerKey, id: &str, name: &str, result: Result<Removed, String>, tx: &mut Tx) {
    tx.instant();
    match result {
        Ok(removed) => {
            // The window may be on another server by now, or never was on this one (Home lists every server's projects).
            match removed {
                Removed::Forgotten => s.forget_project(&server, id, tx),
                Removed::OffList => s.hide_project(&server, id, tx),
            }
            let description = match removed {
                Removed::Forgotten => t!("closecode.project.removed.description", name = name),
                Removed::OffList => t!("closecode.project.removed.kept", name = name),
            };
            s.toast_succeed(t!("closecode.project.removed.title").into(), description);
        }
        Err(e) => s.toast_fail(t!("closecode.project.removeFailed").into(), e),
    }
}

fn reason(err: &WireError) -> String {
    match &err.kind {
        WireKind::Status { message: Some(m), .. } if !m.is_empty() => m.clone(),
        _ => err.to_string(),
    }
}
