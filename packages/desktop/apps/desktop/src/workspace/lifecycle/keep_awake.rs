//! Keep-awake & macOS App Nap assertion while local active sessions or local browser RPC work are
//! running, and the screen kept on as Settings › Preferences › Keep the screen on asks (`KeepScreen`).
//!
//! Only sessions executing on this machine (the built-in local sidecar, an independent direct HTTP
//! server bound to loopback such as a local `opencode serve` on another port, or a Windows WSL
//! distro server) acquire the assertion; remote HTTP servers and managed/remote plugin servers
//! (such as `ssh:` loopback tunnels) continue executing independently when the client sleeps.
//! Manual `ssh -L` port forwards on loopback cannot be distinguished from local processes without
//! a server-side execution-locality field and are therefore treated as local.
//! Active browser RPC work still holds the assertion because those commands run in this window's
//! local embedded browser.
//!
//! CloseCode (see FORK.md): OpenCode only ever holds the system. Windows locks when the display turns off, so here the
//! choice says which [`rune::KeepAwakeGuard`] is held:
//! - While tasks run (the default): `display` during that work, nothing otherwise.
//! - Always: `display` as long as the window lives, with or without work.
//! - Never: `system` during that work, as OpenCode does.
//!
//! - `KeepAwakeGuard::display` acquires `kIOPMAssertionTypePreventUserIdleDisplaySleep` on macOS
//!   (`ES_DISPLAY_REQUIRED` on Windows), which blocks display sleep, and with it the idle lock.
//! - `KeepAwakeGuard::system` acquires `kIOPMAssertionTypePreventUserIdleSystemSleep` on macOS
//!   (`ES_CONTINUOUS | ES_SYSTEM_REQUIRED` without `ES_DISPLAY_REQUIRED` on Windows; `systemd-logind`
//!   `"sleep"` / XDG portal suspend-only on Linux), allowing the display to dim, turn off, and lock
//!   normally while preventing macOS App Nap and idle system sleep while local agents or browser RPC
//!   commands are actively running.
//!
//! Releases the guard immediately as soon as all local active runs and browser RPC work settle to
//! idle (or when the window closes) so battery is never drained at rest, unless the choice is Always.
//! Multiple windows refcount independent guards cleanly via OS/Rune assertion refcounting.

#![forbid(unsafe_code)]

use opencode_kernel::Slot;

pub static KEEP_AWAKE: Slot<ActivityKeepAwake> = Slot::new();

#[cfg(not(target_arch = "wasm32"))]
mod imp {
    use std::cell::{Cell, RefCell};

    use opencode_kit::servers::ServerKey;
    use opencode_servers::ServerConn;
    use opencode_feature_settings::KeepScreen;
    use rune::{KeepAwakeError, KeepAwakeGuard, KeepAwakeScope, Tracked};

    use super::KEEP_AWAKE;
    use crate::{App, Source};

    const REASON: &str = "CloseCode active sessions";

    /// Explicit lifecycle state machine for one window's keep-awake lease.
    #[derive(Default)]
    enum HoldState {
        #[default]
        Idle,
        Held { scope: KeepAwakeScope, #[allow(dead_code)] guard: KeepAwakeGuard },
        /// Platform lacks a backend for this scope; do not retry every poll.
        Unsupported(KeepAwakeScope),
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum HoldEvent {
        Sync(Option<KeepAwakeScope>),
        Close,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum HoldEffect {
        None,
        /// Take this scope's guard, then drop the one held, if any.
        Acquire(KeepAwakeScope),
        Release,
    }

    fn step_hold(state: &HoldState, event: HoldEvent) -> HoldEffect {
        match (state, event) {
            (HoldState::Held { scope, .. } | HoldState::Unsupported(scope), HoldEvent::Sync(Some(wanted))) if *scope == wanted => HoldEffect::None,
            (_, HoldEvent::Sync(Some(wanted))) => HoldEffect::Acquire(wanted),
            (HoldState::Held { .. }, HoldEvent::Sync(None) | HoldEvent::Close) => HoldEffect::Release,
            _ => HoldEffect::None,
        }
    }

    /// What `keep` holds while local work runs (`active`) or not.
    fn wanted_scope(keep: KeepScreen, active: bool) -> Option<KeepAwakeScope> {
        match (keep, active) {
            (KeepScreen::Always, _) | (KeepScreen::Tasks, true) => Some(KeepAwakeScope::Display),
            (KeepScreen::Never, true) => Some(KeepAwakeScope::System),
            (KeepScreen::Tasks | KeepScreen::Never, false) => None,
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    struct KeepAwakeStamp {
        keep: KeepScreen,
        live: bool,
        active_local: bool,
        local_server_ver: u64,
        sidecar_stamp: u64,
        runtime_ver: u64,
        running: (u64, u64),
        starts: (u64, u64),
        inboxes: (u64, u64),
        requests: (u64, u64),
        checkout: (u64, u64),
        parked_rpc: u64,
        browser_rpc_ver: u64,
    }

    #[inline]
    fn cell<T>(t: &Tracked<T>) -> (u64, u64) {
        (Tracked::id(t), Tracked::version(t))
    }

    /// Whether `url` is an `http`/`https` URL targeting a loopback host (`localhost`,
    /// `*.localhost`, `127.0.0.0/8`, `[::1]`, or IPv4-mapped loopback via
    /// [`browser_policy::loopback_host`]).
    #[inline]
    fn is_loopback_url(url: &str) -> bool {
        let Ok(parsed) = url::Url::parse(url.trim()) else {
            return false;
        };
        matches!(parsed.scheme(), "http" | "https")
            && parsed.host_str().is_some_and(browser_policy::loopback_host)
    }

    /// Whether the primary (`"sidecar"`) slot is enabled and currently targets a loopback endpoint.
    fn is_local_sidecar_slot(key: &ServerKey) -> bool {
        !crate::servers::local_server_disabled()
            && (crate::servers::runtime::is_local_sidecar(key)
                || crate::servers::runtime::with_runtime_listed(|_, sidecar| {
                    sidecar.is_none_or(|own| own.is_local() || is_loopback_url(&own.base))
                }))
    }

    /// Whether `key` names a direct HTTP server (not the sidecar and not a managed/plugin server
    /// such as `ssh:<id>`). Prefers the runtime's listed [`ServerConn`] variant so plugin entries
    /// cannot masquerade as HTTP entries, falling back to normalized `http://`/`https://` syntax
    /// when unlisted.
    fn is_direct_http_key(key: &ServerKey) -> bool {
        crate::servers::runtime::with_runtime_listed(|listed, _| {
            listed
                .iter()
                .find(|entry| &entry.key == key)
                .map(|entry| matches!(entry.conn, ServerConn::Http { .. }))
        })
        .unwrap_or_else(|| {
            let raw = key.as_str();
            raw.starts_with("http://") || raw.starts_with("https://")
        })
    }

    /// Whether `(key, source)` executes on this machine for keep-awake purposes:
    /// - the built-in local sidecar (when enabled and bound to loopback),
    /// - any server where `Server::is_local()` is `true` (sidecar and same-endpoint aliases),
    /// - any manually added direct HTTP server on a loopback host (including an independent local
    ///   `opencode serve` on another port or `127.0.0.0/8` / `[::1]` address), or
    /// - on Windows, a loopback `wsl:` plugin server (WSL suspends with the host).
    ///
    /// Remote HTTP/LAN/tailnet servers and managed/remote plugin servers (such as `ssh:<id>`
    /// loopback tunnels) return `false`.
    ///
    /// **Known limitation:** A user-managed manual SSH port forward (e.g.
    /// `ssh -L 5000:127.0.0.1:4096` added as `http://localhost:5000` or passed via
    /// `--server http://localhost:5000`) is indistinguishable from an independent local
    /// `opencode serve` because `/api/info` exposes no server-side execution-locality or machine
    /// identity field (`ServerInfo` carries only `version`, `pid`, `hostname`, `urls`, `tmp`,
    /// and `persistent_pty`). Such manual loopback tunnels are treated as local until the server
    /// exposes an execution-locality field.
    #[inline]
    fn is_local_server(key: &ServerKey, source: &Source) -> bool {
        let Source::Live { server, .. } = source else {
            return false;
        };
        if key.is_sidecar() {
            return is_local_sidecar_slot(key)
                && (server.is_local() || is_loopback_url(&server.base));
        }
        if server.is_local() {
            return true;
        }
        if is_loopback_url(&server.base) && is_direct_http_key(key) {
            return true;
        }
        #[cfg(target_os = "windows")]
        if key.as_str().starts_with("wsl:") && is_loopback_url(&server.base) {
            return true;
        }
        false
    }

    fn is_key_local(s: &App, key: &ServerKey, active_local: bool) -> bool {
        if key == s.checkout.active_untracked() {
            return active_local;
        }
        if let Some(local) = s
            .checkout
            .with_parked_source(key, |src| is_local_server(key, src))
        {
            return local;
        }
        if key.is_sidecar() {
            return is_local_sidecar_slot(key);
        }
        if is_direct_http_key(key) {
            let listed_loopback = crate::servers::runtime::with_runtime_listed(|listed, _| {
                listed
                    .iter()
                    .find(|entry| &entry.key == key)
                    .map(|entry| entry.server.is_local() || is_loopback_url(&entry.server.base))
            });
            return listed_loopback.unwrap_or_else(|| is_loopback_url(key.as_str()));
        }
        #[cfg(target_os = "windows")]
        if key.as_str().starts_with("wsl:") {
            return true;
        }
        false
    }

    #[inline]
    fn active_state_untracked(s: &App) -> (bool, bool) {
        let source = Tracked::untracked(&s.source);
        let live = matches!(*source, Source::Live { .. });
        let local = live && is_local_server(s.checkout.active_untracked(), source);
        (live, local)
    }

    fn current_stamp(s: &App, keep: KeepScreen, live: bool, active_local: bool) -> KeepAwakeStamp {
        if !live {
            return KeepAwakeStamp {
                keep,
                live: false,
                active_local: false,
                local_server_ver: 0,
                sidecar_stamp: 0,
                runtime_ver: 0,
                running: (0, 0),
                starts: (0, 0),
                inboxes: (0, 0),
                requests: (0, 0),
                checkout: (0, 0),
                parked_rpc: 0,
                browser_rpc_ver: 0,
            };
        }
        let (running, inboxes, requests) = if active_local {
            (cell(&s.running), cell(&s.inboxes), cell(&s.requests))
        } else {
            ((0, 0), (0, 0), (0, 0))
        };
        KeepAwakeStamp {
            keep,
            live: true,
            active_local,
            local_server_ver: crate::servers::local_server_version(),
            sidecar_stamp: crate::servers::runtime::sidecar_stamp(),
            runtime_ver: crate::servers::runtime::version(),
            running,
            starts: cell(&s.queue.starts),
            inboxes,
            requests,
            checkout: cell(s.checkout.tracked()),
            parked_rpc: s.checkout.parked_browser_rpc_stamp(),
            browser_rpc_ver: s.kernel.slots.version(&crate::surfaces::browser::rpc::BROWSER_RPC),
        }
    }

    fn has_active_work(s: &App, live: bool, active_local: bool) -> bool {
        if !live {
            return false;
        }
        if active_local
            && (!Tracked::untracked(&s.running).is_empty()
                || !Tracked::untracked(&s.requests).is_empty()
                || Tracked::untracked(&s.inboxes)
                    .values()
                    .any(|i| i.steering().next().is_some() || i.compaction.is_some()))
        {
            return true;
        }
        if Tracked::untracked(&s.queue.starts)
            .has_any_matching(|key| is_key_local(s, key, active_local))
        {
            return true;
        }
        if s.checkout.has_parked_active_work_where(is_local_server) {
            return true;
        }
        crate::surfaces::browser::rpc::has_active_rpc_work(s)
    }

    #[derive(Default)]
    pub struct ActivityKeepAwake {
        state: RefCell<HoldState>,
        stamp: Cell<Option<KeepAwakeStamp>>,
        /// The old switch's value was looked at ([`carry_over`]).
        carried: Cell<bool>,
    }

    /// The Pairing plugin had a switch that kept the screen on all the time: where it was on, the choice becomes Always,
    /// once. Its saved value is read once a launch, when a server answers.
    fn carry_over(s: &mut App, live: bool) {
        use crate::plugin_host::stores;

        const OLD: (&str, &str) = ("plugin.pairing", "keepScreenActive");
        if !live || s.kernel.slots.untracked(&KEEP_AWAKE).carried.replace(true) {
            return;
        }
        stores::load(s, vec!["pairing".to_owned()], false, |s, _| {
            if stores::text("pairing", OLD.0, OLD.1).is_some_and(|v| matches!(&*v, "true" | "\"true\"")) {
                stores::set(OLD.0, OLD.1, "false".to_owned());
                crate::settings::change_settings(s, |x| x.keep_screen = KeepScreen::Always);
            }
        });
    }

    /// Synchronizes this window's keep-awake / App Nap assertion against active local
    /// sessions (active and parked servers running on this machine) and active browser RPC work.
    /// O(1) stamp-gated on quiet frames; never triggers a UI redraw or bumps `Tracked` mutation
    /// epochs.
    pub fn poll(s: &mut App) -> bool {
        let (live, active_local) = active_state_untracked(s);
        carry_over(s, live);
        let slot = s.kernel.slots.untracked(&KEEP_AWAKE);
        let keep = Tracked::untracked(&s.settings).keep_screen;
        let busy = live && active_local && !Tracked::untracked(&s.running).is_empty();
        if busy && step_hold(&slot.state.borrow(), HoldEvent::Sync(wanted_scope(keep, true))) == HoldEffect::None {
            return false;
        }
        let cur = current_stamp(s, keep, live, active_local);
        if slot.stamp.get() == Some(cur) {
            return false;
        }
        let active = has_active_work(s, live, active_local);
        slot.stamp.set(Some(cur));
        let effect = step_hold(&slot.state.borrow(), HoldEvent::Sync(wanted_scope(keep, active)));
        match effect {
            HoldEffect::None => {}
            HoldEffect::Acquire(scope) => {
                let next = match KeepAwakeGuard::acquire(scope, REASON) {
                    Ok(guard) => HoldState::Held { scope, guard },
                    Err(KeepAwakeError::Unsupported(_)) => HoldState::Unsupported(scope),
                    Err(_) => HoldState::Idle,
                };
                *slot.state.borrow_mut() = next;
            }
            HoldEffect::Release => {
                *slot.state.borrow_mut() = HoldState::Idle;
            }
        }
        false
    }

    /// Immediately releases any held keep-awake assertion when the window closes.
    pub fn on_close(s: &mut App) {
        let slot = s.kernel.slots.untracked(&KEEP_AWAKE);
        slot.stamp.set(None);
        let effect = step_hold(&slot.state.borrow(), HoldEvent::Close);
        if effect == HoldEffect::Release {
            *slot.state.borrow_mut() = HoldState::Idle;
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod imp {
    use crate::App;

    #[derive(Default)]
    pub struct ActivityKeepAwake;

    pub fn poll(_: &mut App) -> bool { false }
    pub fn on_close(_: &mut App) {}
}

pub use imp::{ActivityKeepAwake, on_close, poll};