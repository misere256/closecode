//! `closecode-computer.exe`: CloseCode's computer use on Windows (see FORK.md), as in Claude Code and
//! Codex. The server starts it when the agent first uses the computer and ends it when the turn does.
//!
//! It reads one JSON request a line on stdin (`{"id":1,"op":"left_click","x":10,"y":20,"grants":{...}}`)
//! and writes one answer a line on stdout (`{"id":1,"ok":{...}}` or `{"id":1,"error":"..."}`). `grants` maps
//! an application's id to what the user allowed: `view` or `full`. Every rule is applied here, right
//! before the input is sent, because what is on screen can change between two requests:
//!
//! - a screenshot blacks out the windows of every other application
//! - a click needs `full` on the application under the pointer, and typing on the one in front
//! - the user pressing Escape stops everything (`{"event":"stopped"}`), and the agent waits while they use the
//!   mouse or keyboard
//!
//! `--background` works in the applications' windows without the user's mouse, keyboard or focus (`background.rs`):
//! no notice, no Escape key, and any number at once.
//!
//! `--apps` only lists the open and installed applications, and `--displays` the screens, then it exits.
//!
//! `keep` in a request is the screen the user keeps the agent on (`display.rs`): nothing is done or shown on the others.
//!
//! Otherwise the screen says so the whole time (`notice.rs`): a frame, a ring around the pointer, a banner. And only one of these runs at once in a Windows session.

#![allow(
    unsafe_code,
    clippy::undocumented_unsafe_blocks,
    clippy::let_underscore_must_use,
    reason = "each file is a run of Win32 calls, whose failures leave nothing to undo"
)]
#![windows_subsystem = "windows"]

#[cfg(target_os = "windows")]
mod apps;
#[cfg(target_os = "windows")]
mod background;
#[cfg(target_os = "windows")]
mod display;
#[cfg(target_os = "windows")]
mod input;
#[cfg(target_os = "windows")]
mod keys;
#[cfg(target_os = "windows")]
mod notice;
#[cfg(target_os = "windows")]
mod requests;
#[cfg(target_os = "windows")]
mod screen;

#[cfg(not(target_os = "windows"))]
fn main() {
    eprintln!("closecode-computer: computer use only runs on Windows");
    std::process::exit(1);
}

#[cfg(target_os = "windows")]
fn main() {
    requests::serve();
}
