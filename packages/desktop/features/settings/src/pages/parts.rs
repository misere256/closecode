//! CloseCode (see FORK.md): plugin pages, and those that are parts of another page instead of entries of the rail: the
//! accounts' order and Privacy on Accounts, the conversations of other apps on Import and export, Computer use on Permissions, the paired devices on Devices.

use opencode_ui::palette::Pal;
use opencode_ui::popup::PopupHost;
use rune::{El, Tx, col, el};

use super::{Page, header_with, page_with, section};
use crate::host::{PluginPagePlace, SettingsHost};

/// Where a part opened by its own link lands: under the sticky header (its 48 pt, two lines and fade).
const PART_TOP: f32 = 132.0;

/// The id a plugin gave its page, without the plugin's: `sandbox` of `sandbox.sandbox`.
pub(crate) fn own_id(id: &str) -> &str {
    id.rsplit('.').next().unwrap_or(id)
}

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

/// The part `page` links to, when it stands below other settings of its holder: a link to it lands there.
pub(crate) fn own_link(s: &dyn SettingsHost, page: &Page) -> Option<String> {
    let Page::Plugin(id) = page else { return None };
    (own_id(id) != "accounts" && holder(s, page).is_some()).then(|| id.clone())
}

/// How long a link holds its part in place: what stands above it may still be loading.
const LANDING: f64 = 1.0;

/// Opens the view on `part` and holds it there while the page loads. Another page, or the time up, ends it.
pub(crate) fn land(s: &mut dyn SettingsHost, part: String, tx: &mut Tx) {
    tx.scroll_key_to(part.clone(), PART_TOP);
    tx.wake_after(std::time::Duration::from_millis(50));
    let until = s.clock() + LANDING;
    s.settings_pages_mut().landing = Some((part, until));
}

pub(crate) fn poll_landing(s: &mut dyn SettingsHost, tx: &mut Tx) -> bool {
    let (now, open) = (s.clock(), s.settings_open());
    let landing = &mut s.settings_pages_mut().landing;
    let Some((part, until)) = landing else { return false };
    if !open || now > *until {
        *landing = None;
        return false;
    }
    tx.scroll_key_to(part.clone(), PART_TOP);
    tx.wake_after(std::time::Duration::from_millis(50));
    true
}

/// A plugin's own page: its title, description, optional header actions, and body, then the pages it holds. Permissions
/// starts with the app's own switch, which answers the same requests.
pub(super) fn plugin_page<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal, id: &str) -> El {
    let (title, description, body, actions) = s.plugin_page_view(p, id).unwrap_or_else(|| (id.to_owned(), String::new(), el(), None));
    let own = (own_id(id) == "sandbox").then(|| {
        let rows = crate::preferences::render_rows(s, p, super::general::PERMISSION_PREFERENCES);
        crate::list(p, "settings-permissions-list", super::rows(s, p, 20.0, rows))
    });
    let parts = parts_of(s, p, &Page::Plugin(id.to_owned())).into_iter().map(|(key, title, part)| section(p, &key, Some(&title), part));
    let body = col().w_full().gap(32.0).children(own).child(body).children(parts);
    page_with(p, &format!("settings-{}-page", own_id(id)), header_with(p, &title, &description, actions), body, true)
}
