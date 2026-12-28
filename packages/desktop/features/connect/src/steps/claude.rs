//! CloseCode (see FORK.md): the screens of Claude sign-ins: a Claude subscription through the browser, the same for the
//! account the computer already uses Claude with, and the session of its Claude Code. The server offers the last two
//! only where they can work. All of them run through Claude Code, which the server asks to install first where it is
//! missing (`packages/core/src/plugin/provider/claude-agent/claude/install.ts`).

use opencode_kit::integration::Method;
use opencode_ui::palette::{Pal, kit};
use rune::{El, Tx, col, icon, row, text};
use rune_kit::ButtonVariant;
use rune_theme_opencode::icons as ic;

use super::{current, input, step_text};
use crate::form;
use crate::machine::{self as conn, Event as Input, Sel, State as Conn};
use crate::ui::{self, BODY, BODY_MED};
use crate::ConnectHost;

const SUBSCRIPTION: &str = "claude-subscription";
/// The browser sign-in with the computer's own account filled in: its label ends on the address, after a dot.
const COMPUTER: &str = "claude-computer";
const SESSION: &str = "claude-login";
/// The question both sign-ins ask while Claude Code is missing.
const INSTALL_FIELD: &str = "installClaudeCode";

/// `claude auth login` opens the browser itself, on the computer the server runs on.
pub(crate) fn opens_browser(method_id: &str) -> bool {
    matches!(method_id, SUBSCRIPTION | COMPUTER)
}

/// A Claude sign-in's name and what it does, in the app's language.
pub(super) fn method_words(m: &Method) -> Option<(&'static str, String)> {
    match m.id.as_deref()? {
        SUBSCRIPTION => Some((opencode_i18n::t!("closecode.connect.claude.subscription"), opencode_i18n::t!("closecode.connect.claude.subscription.description").to_owned())),
        SESSION => Some((opencode_i18n::t!("closecode.connect.claude.session"), opencode_i18n::t!("closecode.connect.claude.session.description").to_owned())),
        COMPUTER => {
            let email = m.title().rsplit_once(" · ")?.1.to_owned();
            Some((opencode_i18n::t!("closecode.connect.claude.computer"), opencode_i18n::t!("closecode.connect.claude.computer.description", email = email)))
        }
        _ => None,
    }
}

pub(super) fn asks_install(f: &form::Form) -> bool {
    f.step.field.key == INSTALL_FIELD
}

fn installs(s: &Sel) -> bool {
    s.answer.as_ref().is_some_and(|a| a.get(INSTALL_FIELD).and_then(serde_json::Value::as_bool) == Some(true))
}

/// What the busy screen says while a Claude sign-in starts: an install takes minutes, not seconds.
pub(super) fn busy_words(c: &Conn) -> Option<(&'static str, Option<&'static str>)> {
    let Conn::Starting(s) = c else { return None };
    if installs(s) {
        return Some((opencode_i18n::t!("closecode.connect.claude.installing"), Some(opencode_i18n::t!("closecode.connect.claude.installing.description"))));
    }
    (conn::method(c)?.id.as_deref() == Some(SESSION)).then(|| (opencode_i18n::t!("provider.connect.claudeAgent.checking"), None))
}

pub(super) fn busy(p: &Pal, words: &str, description: Option<&str>) -> El {
    col().px(8.0).gap(8.0)
        .child(ui::status_row(p, "connect-busy", words))
        .children(description.map(|d| step_text(p, d.to_owned())))
}

/// The install question as a page of its own: one press installs Claude Code, then goes on with the sign-in.
pub(super) fn install<H: ConnectHost + 'static>(p: &Pal) -> El {
    let button = ui::button(opencode_i18n::t!("provider.connect.claudeAgent.install"), ButtonVariant::Submit)
        .on_press(|s: &mut H, tx: &mut Tx| input(s, Input::Form(form::Input::Submitted), tx))
        .build(&kit(p))
        .key("connect-submit");
    col().key("claude-install").px(8.0).gap(20.0)
        .child(
            col().w_full().gap(4.0)
                .child(text(opencode_i18n::t!("closecode.connect.claude.install.title")).font(BODY_MED).color(p.text).wrap())
                .child(step_text(p, opencode_i18n::t!("closecode.connect.claude.install.description").to_owned())),
        )
        .child(ui::step_actions().child(button))
}

/// Why a Claude sign-in stopped, from the server's own English message.
enum Problem {
    SignedOut,
    Missing,
    InstallFailed(String),
}

fn problem(error: &str) -> Option<Problem> {
    if error.contains("not signed in on this computer") {
        return Some(Problem::SignedOut);
    }
    if error.contains("Claude Code is not installed") {
        return Some(Problem::Missing);
    }
    error.split_once("Claude Code could not be installed: ").map(|(_, why)| Problem::InstallFailed(why.to_owned()))
}

/// The failure of a Claude sign-in, in the app's language, with the browser sign-in as the way out of a computer whose
/// Claude Code nobody signed in to. None for any other failure, which the common screen shows.
pub(super) fn failed<H: ConnectHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    let c = current(s);
    let Conn::Failed(_, error, _) = c else { return None };
    let retry = ui::button(opencode_i18n::t!("common.retry"), ButtonVariant::Submit)
        .on_press(|s: &mut H, tx: &mut Tx| input(s, Input::Retry, tx));
    let (title, description, actions) = match problem(error)? {
        Problem::SignedOut => {
            let other = conn::catalog(c)?.methods.iter().position(|m| m.id.as_deref() == Some(SUBSCRIPTION));
            let browser = other.map(|at| {
                ui::button(opencode_i18n::t!("closecode.connect.claude.signedOut.browser"), ButtonVariant::Submit)
                    .on_press(move |s: &mut H, tx: &mut Tx| input(s, Input::MethodSwitched(at), tx))
                    .build(&kit(p))
                    .key("claude-browser")
            });
            let retry = if browser.is_some() { retry.variant(ButtonVariant::Ghost) } else { retry };
            (
                opencode_i18n::t!("closecode.connect.claude.signedOut.title"),
                opencode_i18n::t!("closecode.connect.claude.signedOut.description").to_owned(),
                ui::step_actions().child(retry.build(&kit(p)).key("connect-retry")).children(browser),
            )
        }
        Problem::Missing => (
            opencode_i18n::t!("closecode.connect.claude.install.title"),
            opencode_i18n::t!("closecode.connect.claude.missing.description").to_owned(),
            ui::step_actions().child(retry.build(&kit(p)).key("connect-retry")),
        ),
        Problem::InstallFailed(why) => (
            opencode_i18n::t!("closecode.connect.claude.installFailed.title"),
            opencode_i18n::t!("closecode.connect.claude.installFailed.description", error = why),
            ui::step_actions().child(retry.build(&kit(p)).key("connect-retry")),
        ),
    };
    Some(
        col().key("connect-failed").gap(20.0)
            .child(
                row().w_full().gap(8.0)
                    .child(icon(&ic::CIRCLE_BAN_SIGN, 14.0).color(p.danger).mt(3.0))
                    .child(
                        col().grow(1.0).shrink().min_w(0.0).gap(4.0)
                            .child(text(title).role("alert").font(BODY_MED).color(p.text).wrap())
                            .child(text(description).font(BODY).color(p.muted).wrap()),
                    ),
            )
            .child(actions),
    )
}
