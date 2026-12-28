//! CloseCode (see FORK.md): the names agents show. Sessions, prompts and rules refer to an agent by its id; one made in
//! Settings › Personalization also has a name its author chose ("Créatifs & pub" for `creatifs-pub`). Rows that only
//! know the id ask here, so every place says the same name.

use std::sync::{OnceLock, PoisonError, RwLock};

use rustc_hash::FxHashMap;

use super::capitalize;

fn names() -> &'static RwLock<FxHashMap<String, String>> {
    static NAMES: OnceLock<RwLock<FxHashMap<String, String>>> = OnceLock::new();
    NAMES.get_or_init(RwLock::default)
}

/// Keeps the name the server gives an agent (`/api/agent`).
pub fn learn_agent_name(id: &str, name: &str) {
    if name.is_empty() || agent_label(id) == name {
        return;
    }
    names().write().unwrap_or_else(PoisonError::into_inner).insert(id.to_owned(), name.to_owned());
}

/// What an agent is called: its own name, else its id with a capital.
pub fn agent_label(id: &str) -> String {
    names().read().unwrap_or_else(PoisonError::into_inner).get(id).cloned().unwrap_or_else(|| capitalize(id))
}
