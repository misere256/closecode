//! The `"Fork from message"` dialog, which `/rewind` shares ([`Purpose`]).

use opencode_ui::dialog as dlg;
use opencode_ui::widgets::{DialogSize, dialog_window};
use rune::{Cx, El, KeyEvent, TextEdit, Tx, row, text};
use rune_theme_opencode::icons as ic;
use session_view::palette::Pal;
use session_view::style::UI;

use super::{ForkHost, ForkModal, ForkableMessage, Purpose, cached_filtered, choose, close, key};
use crate::message_nav::jump::{COMPACT_STRIDE, compact_listbox_scroll, compact_window, flush_compact_gap};

/// What the dialog says for its purpose.
struct Words {
    title: &'static str,
    note: &'static str,
    empty: &'static str,
}

impl Words {
    fn of(purpose: &Purpose) -> Words {
        match purpose {
            Purpose::Fork => Words {
                title: opencode_i18n::t!("command.session.fork"),
                note: opencode_i18n::t!("dialog.fork.description"),
                empty: opencode_i18n::t!("dialog.fork.empty"),
            },
            Purpose::RewindTo => Words {
                title: opencode_i18n::t!("rune.command.session.rewind"),
                note: opencode_i18n::t!("rune.rewind.choose"),
                empty: opencode_i18n::t!("rune.rewind.empty"),
            },
            Purpose::RewindScope { .. } => Words {
                title: opencode_i18n::t!("rune.command.session.rewind"),
                note: opencode_i18n::t!("rune.rewind.scope"),
                empty: opencode_i18n::t!("rune.rewind.empty"),
            },
        }
    }
}

fn set_modal_active(host: &mut dyn ForkHost, next: Option<String>) {
    match &mut host.fork_mut().modal {
        ForkModal::Open { active, .. } => *active = next,
        ForkModal::Closed => {}
    }
}

fn on_query_change(host: &mut dyn ForkHost, tx: &mut Tx) {
    tx.instant();
    let first = cached_filtered(host).1.first().map(|m| m.id.clone());
    set_modal_active(host, first);
}

fn key_or_shortcut(host: &mut dyn ForkHost, ev: &KeyEvent, tx: &mut Tx) -> bool {
    key(host, ev, tx) || host.handle_shortcut(ev, tx)
}

fn clear_search(host: &mut dyn ForkHost, tx: &mut Tx) {
    tx.instant();
    {
        let f = host.fork_mut();
        f.search = TextEdit::new("");
        f.search.focused = true;
    }
    let first = cached_filtered(host).1.first().map(|m| m.id.clone());
    set_modal_active(host, first);
}

fn on_row_hover(host: &mut dyn ForkHost, id: &str, inside: bool, tx: &mut Tx) {
    let next = inside.then_some(id);
    let fork = host.fork();
    if fork.is_pending() || !fork.is_open() || fork.active() == next {
        tx.live_only();
        return;
    }
    tx.instant();
    set_modal_active(host, next.map(str::to_owned));
}

fn on_row_press(host: &mut dyn ForkHost, sid: &str, key: &str, tx: &mut Tx) {
    tx.instant();
    choose(host, sid, key, tx);
}

fn row_shell(p: &Pal, item: &ForkableMessage, is_active: bool, is_pending: bool, slow: bool) -> El {
    let trailing = if is_pending {
        // Past `SLOW` the wait says what it waits for (Desktop's loader says nothing).
        let words = slow.then(|| text(opencode_i18n::t!("rune.fork.slow")).key("slow").font(UI).color(p.muted));
        Some(row().key("pending").gap(6.0).center_y().children(words).child(rune_kit::Loader::new().size(12.0).build(&opencode_ui::palette::kit(p))))
    } else {
        (!item.time.is_empty()).then(|| text(item.time.clone()).key("time").font(dlg::COMPACT_TIME_STYLE).color(p.muted))
    };
    dlg::compact_option_row(p, format!("fork-row-{}", item.id), item.text.clone(), is_active, 12.0)
        .child(text(item.text.clone()).key("text").font(UI).color(p.text).truncate().grow(1.0).shrink().min_w(0.0))
        .children(trailing)
}

/// Desktop's `DialogFork` (`fork-dialog.tsx`, `search-list.css:243-289`) in
/// `<Dialog size="large" fit>`: large on bg-base with `--v2-elevation-overlay` and 12 pt corners,
/// as tall as its rows up to the size's height, growing down from its top edge.
pub fn view<H: ForkHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> [El; 2] {
    let host: &dyn ForkHost = s;
    let win = dialog_window(cx, host.zoom());
    let size = DialogSize::Large;
    let (w, max_h) = (size.width(win[0]), size.height(win[1]));
    let (any, list_items) = cached_filtered(host);
    let (active, slow) = match &host.fork().modal {
        ForkModal::Open { active, slow, .. } => (active.as_deref(), *slow),
        ForkModal::Closed => (None, false),
    };
    let session = host.active_session_id().unwrap_or_default().to_owned();
    let typed = !host.fork().search.text.is_empty();
    let words = Words::of(host.fork().purpose());

    let search_input = dlg::compact_search_field(&host.fork().search, p, "fork-input", opencode_i18n::t!("common.search.placeholder"))
        .spellcheck(host.spellcheck())
        .on_edit(|s: &mut H| &mut s.fork_mut().search)
        .on_input_change(|s: &mut H, tx: &mut Tx| on_query_change(s, tx))
        .on_input_key(|s: &mut H, ev, tx| key_or_shortcut(s, ev, tx));
    let clear = typed.then(|| dlg::compact_clear_button(p, "fork-clear", &ic::CIRCLE_XMARK).on_press(|s: &mut H, tx: &mut Tx| clear_search(s, tx)));
    let search_metrics = dlg::SearchRowMetrics { pr: if typed { 2.0 } else { 6.0 }, ..dlg::COMPACT_SEARCH_ROW_WIDE };
    let search = dlg::compact_search_row("fork-field", search_metrics, dlg::compact_search_icon(p), search_input, clear);

    let max_scroll_h = (max_h - dlg::COMPACT_HEAD_H - dlg::COMPACT_SECTION_H).max(0.0);
    let (list, scroll_h, windowed) = if list_items.is_empty() {
        let empty = if any { opencode_i18n::t!("dialog.fork.search.empty") } else { words.empty };
        (dlg::compact_empty_results(p, "fork-results", "fork-empty", empty), dlg::COMPACT_EMPTY_H.min(max_scroll_h), false)
    } else {
        let content_h = dlg::compact_rows_height(list_items.len());
        let scroll_h = content_h.min(max_scroll_h);
        let window = compact_window("fork-scroll", "fork-results", list_items.len(), content_h, scroll_h);
        // While a fork runs the rows hold still, and its row shows a loader for its time
        // (`fork-dialog.tsx:164-189`, `Loader class="size-3"`).
        let pending_key = host.fork().pending_key();
        let mut children = Vec::with_capacity(if window.is_some() { 40 } else { list_items.len() });
        let mut skipped: Option<(usize, usize)> = None;
        for (idx, item) in list_items.iter().enumerate() {
            let is_active = active == Some(item.id.as_str());
            let is_pending = pending_key == Some(item.id.as_str());
            if !is_active && !is_pending && !window.is_none_or(|w| w.contains(idx as f32 * COMPACT_STRIDE, dlg::COMPACT_ROW_H)) {
                match &mut skipped { Some((_, n)) => *n += 1, None => skipped = Some((idx, 1)) }
                continue;
            }
            flush_compact_gap(&mut children, &mut skipped, "fork-gap");
            let (sid, mid, hover_id) = (session.clone(), item.id.clone(), item.id.clone());
            let r = row_shell(p, item, is_active, is_pending, slow)
                .on_hover_change(move |s: &mut H, inside, tx: &mut Tx| on_row_hover(s, &hover_id, inside, tx))
                .on_press(move |s: &mut H, tx: &mut Tx| on_row_press(s, &sid, &mid, tx));
            children.push(r);
        }
        flush_compact_gap(&mut children, &mut skipped, "fork-gap");
        (dlg::compact_results_col("fork-results").children(children), scroll_h, window.is_some())
    };
    let scroll = compact_listbox_scroll::<H>("fork-scroll", words.title, p, scroll_h, list, windowed);
    let section = dlg::compact_section_bar(p, "fork-desc", words.note, None);
    let card = dlg::CompactCard { dialog: "fork-dialog", label: words.title, search: "fork-search", divider: "fork-divider" };
    let dialog = dlg::compact_dialog_card(p, card, [w, dlg::COMPACT_HEAD_H + dlg::COMPACT_SECTION_H + scroll_h], search, Some(section), scroll)
        .modal(true, |s: &mut H| close(s, true));
    let [scrim, card] = dlg::compact_modal_layer("fork-scrim", p, size, win, dialog);
    [scrim, card.raise()]
}
