//! CloseCode (see FORK.md): Remove project. The server forgets the project and what is stored with it (name, icon,
//! color, permissions, secrets) and leaves its folder on disk (`DELETE /api/experimental/project/:id`); this window
//! then drops it too. The server refuses while any session works in it, archived ones included.

use opencode_i18n::t;
use opencode_kit::client::Server;
use opencode_kit::model::Project;
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::{WireError, WireKind};
use opencode_search::query::percent_encode;
use rune::Tx;

use crate::host::SettingsHost;
use crate::jobs::{SettingsJob, SettingsReply, SettingsRequest};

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
    SettingsReply::ProjectRemoved { server, id, name, result: result.map(|_| ()).map_err(|e| reason(&e)) }
}

/// Back on the UI thread.
pub fn apply(s: &mut dyn SettingsHost, server: ServerKey, id: &str, name: &str, result: Result<(), String>, tx: &mut Tx) {
    tx.instant();
    match result {
        Ok(()) => {
            if s.active_server_key() == server {
                s.forget_project(id, tx);
            }
            s.toast_succeed(t!("closecode.project.removed.title").into(), t!("closecode.project.removed.description", name = name));
        }
        Err(e) => s.toast_fail(t!("closecode.project.removeFailed").into(), e),
    }
}

fn reason(err: &WireError) -> String {
    match &err.kind {
        WireKind::Status { status: 409, .. } => t!("closecode.project.removeBusyReason").into(),
        WireKind::Status { message: Some(m), .. } if !m.is_empty() => m.clone(),
        _ => err.to_string(),
    }
}
