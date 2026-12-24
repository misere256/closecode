//! A message's actions: its hover footer, its menu, and the three ways to rewind to it.

use opencode_ui::popup::{Align, Item, Menu};
use rune::{El, Tx, icon};
use rune_theme_opencode::icons as ic;
use session_view::palette::Pal;

use super::{RewindHost, can_rewind_session, close_message_menu, files, message_body, pending_body, reply_body, rewind_to};

/// CloseCode (see FORK.md): what a rewind takes back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    Both,
    Conversation,
    Code,
}

impl Scope {
    pub const ALL: [Scope; 3] = [Scope::Both, Scope::Conversation, Scope::Code];

    /// Its menu item's id.
    pub fn id(self) -> &'static str {
        match self {
            Scope::Both => "rewind-both",
            Scope::Conversation => "rewind-conversation",
            Scope::Code => "rewind-code",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Scope::Both => opencode_i18n::t!("rune.rewind.both"),
            Scope::Conversation => opencode_i18n::t!("rune.rewind.conversation"),
            Scope::Code => opencode_i18n::t!("rune.rewind.code"),
        }
    }

    pub fn icon(self) -> &'static rune::Icon {
        match self {
            Scope::Both => &ic::RESET,
            Scope::Conversation => &ic::OUTLINE_TEXT,
            Scope::Code => &ic::CODE_SLASH,
        }
    }

    /// Whether `session` can go back this way now.
    pub fn enabled(self, host: &dyn RewindHost, session: &str) -> bool {
        match self {
            Scope::Both | Scope::Conversation => !host.rewind().busy_on(host.rewind_server(), session),
            Scope::Code => files::can_restore(host, session),
        }
    }

    pub fn run(self, host: &mut dyn RewindHost, session: &str, mid: &str, tx: &mut Tx) {
        match self {
            Scope::Both => rewind_to(host, session, mid, true, tx),
            Scope::Conversation => rewind_to(host, session, mid, false, tx),
            Scope::Code => files::restore(host, session, mid),
        }
    }
}

/// The three choices, under their title.
fn rewind_items(host: &dyn RewindHost, session: &str, menu: Menu) -> Menu {
    menu.group(opencode_i18n::t!("rune.rewind.here"))
        .items(Scope::ALL.map(|s| Item::new(s.id(), s.label()).icon(s.icon()).enabled(s.enabled(host, session))))
}

/// Opens message `message_id`'s menu from its footer's actions, as Desktop's `Menu` opens from
/// its trigger (`message-content.tsx:426-503`), or closes it when it's the one open.
pub fn toggle_message_menu(host: &mut dyn RewindHost, session: &str, message_id: &str, tx: &mut Tx) {
    let key = menu_key(message_id);
    if host.rewind().menu_is(session, message_id) && host.popup_open_at(&key) {
        tx.instant();
        host.dismiss_popup(tx);
        return;
    }
    let Some(menu) = message_menu(host, session, message_id) else { return };
    host.rewind_mut().menu = Some((session.to_owned(), message_id.to_owned()));
    host.open_message_popup(menu, key, session.to_owned(), message_id.to_owned(), tx);
}

/// Opens the three ways to rewind to `message_id` from its footer's button, or closes them.
pub fn toggle_rewind_menu(host: &mut dyn RewindHost, session: &str, message_id: &str, tx: &mut Tx) {
    let key = menu_key(message_id);
    if host.rewind().menu_is(session, message_id) && host.popup_open_at(&key) {
        tx.instant();
        host.dismiss_popup(tx);
        return;
    }
    let menu = Menu::new(opencode_i18n::t!("rune.rewind.here")).above().align(Align::End).min_width(200.0);
    let menu = rewind_items(host, session, menu);
    host.rewind_mut().menu = Some((session.to_owned(), message_id.to_owned()));
    host.open_rewind_popup(menu, key, session.to_owned(), message_id.to_owned(), tx);
}

/// Callback invoked by the host when a message popup opened via
/// [`RewindHost::open_message_popup`] closes or selects an item.
pub fn on_message_menu_picked(host: &mut dyn RewindHost, session: &str, message_id: &str, picked: Option<&str>, tx: &mut Tx) {
    close_message_menu(host);
    if let Some(id) = picked {
        run_message_item(host, session, message_id, id, tx);
    }
}

/// The key of message `id`'s footer actions, which its menu opens from.
fn menu_key(id: &str) -> String { format!("user-menu-{id}") }

/// A delivered prompt's actions after Copy in its hover footer (`message-content.tsx:440-498`'s
/// items as buttons): Fork from here, then Rewind to here, which asks what to take back
/// ([`Scope`]), where the session can rewind (a subagent's can't fork or rewind). The row carries
/// the menu's key, so both menus open from it. Its right-click menu has the rest.
pub fn user_actions<H: RewindHost + 'static>(host: &H, p: &Pal, session: &str, id: &str) -> Option<El> {
    if session.is_empty() || !can_rewind_session(host, session) { return None; }
    let busy = host.rewind().busy_on(host.rewind_server(), session);
    let turn = host.assistive()
        .then(|| host.transcript(session).and_then(|t| t.hot_index_of(id).map(|i| session_view::timeline::turn_of(t, i).0)))
        .flatten();
    let button = |key: &str, label: &'static str, glyph: &'static rune::Icon, run: fn(&mut dyn RewindHost, &str, &str, &mut Tx)| {
        let (sid, mid) = (session.to_owned(), id.to_owned());
        let b = session_view::timeline::user_action_button(p, format!("{key}-{id}"), label);
        let b = match turn { Some(n) => b.label(format!("{label} ({n})")), None => b }
            .child(icon(glyph, 14.0).color(p.icon_muted));
        if busy {
            b.inert().opacity(0.5)
        } else {
            b.on_press(move |s: &mut H, tx: &mut Tx| run(s, &sid, &mid, tx))
        }
    };
    let fork = button("fork", opencode_i18n::t!("ui.message.forkMessage"), &ic::FORK, |s, sid, mid, tx| s.fork_from_message(sid, mid, tx));
    let revert = button("revert", opencode_i18n::t!("rune.rewind.here"), &ic::RESET, toggle_rewind_menu);
    Some(rune::row().key(menu_key(id)).gap(4.0).center_y().child(fork).child(revert))
}

/// What [`user_actions`] shows for a prompt of `session`, for its row's memo key.
pub fn user_actions_version(host: &dyn RewindHost, session: &str) -> u64 {
    if session.is_empty() || !can_rewind_session(host, session) { return 0; }
    1 | (u64::from(host.rewind().busy_on(host.rewind_server(), session)) << 2) | (u64::from(host.assistive()) << 3)
}

/// Message `mid`'s menu from its footer: [`message_items`] in a menu of their own.
fn message_menu(host: &dyn RewindHost, session: &str, mid: &str) -> Option<Menu> {
    let menu = Menu::new(opencode_i18n::t!("ui.message.moreActions")).above().align(Align::End).min_width(160.0);
    message_items(host, session, mid, menu)
}

/// Message `mid`'s items after `menu`'s, as Desktop builds them (`message-content.tsx:440-498`):
/// when it was sent (or Pending), then Move to queue on a steer, Copy message, Fork from here
/// on a delivered message, and last, after a rule, Delete on a steer or the ways to
/// rewind to here ([`Scope`]) where the session can. A subagent's session can't fork or rewind. A
/// reply has when it was written and Copy message.
pub fn message_items(host: &dyn RewindHost, session: &str, mid: &str, mut menu: Menu) -> Option<Menu> {
    let now_ms = host.now_ms();
    if let Some(reply) = reply_body(host, session, mid) {
        if let Some(when) = sent_label(mid, now_ms) {
            menu = menu.group(when).separator();
        }
        return Some(menu.item(Item::new("copy", opencode_i18n::t!("ui.message.copyMessage")).icon(&ic::OUTLINE_COPY).enabled(!reply.trim().is_empty())));
    }
    let delivered = message_body(host, session, mid);
    let pending = delivered.is_none();
    let body = delivered.or_else(|| pending_body(host, session, mid))?;
    let root = can_rewind_session(host, session);
    let busy = host.rewind().busy_on(host.rewind_server(), session);
    let when = if pending { opencode_i18n::t!("ui.message.pending").to_owned() } else { sent_label(mid, now_ms).unwrap_or_default() };
    if !when.is_empty() {
        menu = menu.group(when).separator();
    }
    if root && pending {
        menu = menu.item(Item::new("queue", opencode_i18n::t!("ui.message.moveToQueue")).icon(&ic::BULLET_LIST).enabled(!busy));
    }
    menu = menu.item(Item::new("copy", opencode_i18n::t!("ui.message.copyMessage")).icon(&ic::OUTLINE_COPY).enabled(!body.trim().is_empty()));
    if !root {
        // Official `timeline-actions.ts:36-45`: child sessions omit fork, revert, and pending actions.
        return Some(menu);
    }
    if pending {
        return Some(menu.separator().item(Item::new("delete", opencode_i18n::t!("ui.message.deletePending")).icon(&ic::OUTLINE_TRASH).danger(true).enabled(!busy)));
    }
    menu = menu.item(Item::new("fork", opencode_i18n::t!("ui.message.forkMessage")).icon(&ic::FORK).enabled(!busy));
    Some(rewind_items(host, session, menu.separator()))
}

/// Runs message item `id` ([`message_items`]) on message `mid`.
pub fn run_message_item(host: &mut dyn RewindHost, sid: &str, mid: &str, id: &str, tx: &mut Tx) {
    match id {
        "queue" => host.queue_pending(sid, mid, tx),
        "copy" => {
            if let Some(body) = message_body(host, sid, mid).or_else(|| pending_body(host, sid, mid)).or_else(|| reply_body(host, sid, mid)) {
                tx.copy(body);
            }
        }
        "fork" => host.fork_from_message(sid, mid, tx),
        "delete" => host.withdraw_pending(sid, mid, tx),
        _ => {
            let Some(scope) = Scope::ALL.into_iter().find(|s| s.id() == id) else { return };
            // The menu closes in its frame, but the rows it reverts leave on their own exits, as
            // a revert from anywhere else does.
            tx.animated();
            scope.run(host, sid, mid, tx);
        }
    }
}

/// When a user message was sent, as its menu names it (`session_view::timeline::sent_label`).
pub fn sent_label(id: &str, now: i64) -> Option<String> { session_view::timeline::sent_label(id, now) }
