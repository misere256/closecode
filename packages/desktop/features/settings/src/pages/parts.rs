//! CloseCode (see FORK.md): plugin pages that are parts of another page instead of entries of the rail: the accounts'
//! order on Accounts, the paired devices on Devices.

use opencode_ui::palette::Pal;
use rune::El;

use super::Page;
use crate::host::{PluginPagePlace, SettingsHost};

/// The page a plugin's page is a part of, when it has no entry of its own in the rail.
pub(super) fn holder(s: &dyn SettingsHost, page: &Page) -> Option<Page> {
    let Page::Plugin(id) = page else { return None };
    s.plugin_pages().into_iter().find(|p| p.id == *id).and_then(|p| match p.place {
        PluginPagePlace::Inside(page) => Some(page),
        PluginPagePlace::Rail(_) => None,
    })
}

/// The plugin pages that are parts of `page`: each one's id, title and body.
pub(crate) fn parts_of(s: &dyn SettingsHost, p: &Pal, page: &Page) -> Vec<(String, String, El)> {
    s.plugin_pages()
        .into_iter()
        .filter(|part| part.place == PluginPagePlace::Inside(page.clone()))
        .filter_map(|part| s.plugin_page_view(p, &part.id).map(|(title, _, body, _)| (part.id, title, body)))
        .collect()
}
