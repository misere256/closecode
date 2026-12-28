//! Where this app keeps its files, resolved once from the environment through `rune::dirs`.
//!
//! | What | macOS | Windows |
//! | --- | --- | --- |
//! | The app's database (`opencode.sqlite`: settings, windows, tabs, drafts, prompt history) | `~/Library/Application Support/rune-opencode` | `%APPDATA%\rune-opencode` |
//! | Caches (Office fonts, updates) | `~/Library/Caches/rune-opencode` | `%LOCALAPPDATA%\rune-opencode\Cache` |
//! | Motion log, historical `perf/` logs | `~/Library/Logs/opencode-rune` (`opencode-rune.stable`, `.beta`, `.pr-<N>`, `.debug` on those channels) | `%LOCALAPPDATA%\rune-opencode\Logs` |
//! | Update downloads and records | `~/Library/Caches/<team bundle id>/Updates` | `%LOCALAPPDATA%\rune-opencode\Cache\Updates` |
//! | Browser engine: installed versions, browser profiles (shared with every app with a browser pane) | `~/Library/Application Support/co.anomaly.opencode` | `%LOCALAPPDATA%\co.anomaly.opencode` |
//!
//! Linux follows XDG. The folder names differ from OpenCode Desktop's (`ai.opencode.desktop*`),
//! so the two apps never share files. `RUNE_DIRS_ROOT=<root>` moves every folder this app writes
//! under `<root>` for an isolated run.
//!
//! A debug build keeps its own folders, `rune-opencode.debug` in place of `rune-opencode`, unless
//! `RUNE_DIRS_ROOT` places them: a development or harness run never reads or writes the profile a
//! release build keeps, as OpenCode Desktop's unpackaged runs keep `ai.opencode.desktop.dev`
//! apart from the release's (`packages/desktop/src/main/constants.ts`, `APP_ID`). A pull
//! request's build (`anomaly.opencode-rune.pr.<N>`) keeps `rune-opencode.pr-<N>`, as each of
//! OpenCode Desktop's channels has its own `userData`: installing, running or uninstalling one
//! never touches another's profile (a `RUNE_DIRS_ROOT` run, apart already, keeps `rune-opencode`
//! under its root). Stable and beta builds keep `rune-opencode.stable` and `rune-opencode.beta`
//! (apps of their own beside dev's, as OpenCode Desktop's Dev, Beta and production apps are);
//! dev keeps `rune-opencode`. The browser engine's folder stays shared.

use std::path::PathBuf;
use std::sync::OnceLock;

use rune::dirs::AppDirs;

use crate::App;

const APP_ID: &str = "rune-opencode";
const DEBUG_APP_ID: &str = "rune-opencode.debug";
/// Fork (see FORK.md): an installed CloseCode's folders, `%APPDATA%\CloseCode` and
/// `%LOCALAPPDATA%\CloseCode`, which also hold its browser and office engines; its server's files
/// are in `server_home`. Nothing is shared with an OpenCode on the same machine.
pub(crate) const CLOSECODE_APP_ID: &str = "CloseCode";
const CLOSECODE_BUNDLE: &str = "dev.closecode.";

/// Whether this is a packaged CloseCode (`script/fork/build-windows.ps1`), not a dev run.
fn closecode() -> bool {
    !cfg!(debug_assertions) && option_env!("OPENCODE_RUNE_BUNDLE_ID").is_some_and(|id| id.starts_with(CLOSECODE_BUNDLE))
}

/// Whether `bundle_id` names a packaged CloseCode.
#[cfg(windows)]
pub(crate) fn is_closecode(bundle_id: &str) -> bool {
    bundle_id.starts_with(CLOSECODE_BUNDLE)
}

/// Points this process and what it starts, the server first, at CloseCode's own folder
/// (`opencode_kit::local_service::own_home`). An already set one stays, as a test run's.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn claim_own_home() {
    if !closecode() || std::env::var_os("CLOSECODE_HOME").is_some_and(|v| !v.is_empty()) {
        return;
    }
    let Some(home) = server_home() else { return };
    let home = match app().map(|app| app.state().join("server")) {
        Some(old) if !home.exists() && old.is_dir() && !move_home(&old, &home) => old,
        _ => home,
    };
    // SAFETY: called at the top of `run_native`, before any other thread exists.
    #[allow(unsafe_code)]
    unsafe {
        std::env::set_var("CLOSECODE_HOME", home);
    }
}

/// The installed CloseCode's server folder, `%LOCALAPPDATA%\opencode-server`. The AI providers read
/// its path in the agent's instructions (its memory, its saved outputs), so it's named for OpenCode.
/// None in a dev run.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn server_home() -> Option<PathBuf> {
    closecode().then(app).flatten()?.state().parent().map(|local| local.join("opencode-server"))
}

/// The page a phone opens keeps no files.
#[cfg(target_arch = "wasm32")]
pub(crate) fn server_home() -> Option<PathBuf> { None }

/// Moves the folder up to 0.1.2 (`%LOCALAPPDATA%\CloseCode\server`) to its new place, and leaves a
/// junction there for the paths conversations saved. Windows refuses the move while a server runs
/// from the folder: it stays, and the next launch tries again.
#[cfg(windows)]
fn move_home(old: &std::path::Path, home: &std::path::Path) -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    if std::fs::rename(old, home).is_err() {
        return false;
    }
    let linked = std::process::Command::new("cmd")
        .args(["/c", "mklink", "/J"])
        .arg(old)
        .arg(home)
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    linked || std::fs::rename(home, old).is_err()
}

#[cfg(not(any(windows, target_arch = "wasm32")))]
fn move_home(old: &std::path::Path, home: &std::path::Path) -> bool {
    std::fs::rename(old, home).is_ok()
}

/// The app's folders, for code that removes them (`install`).
pub(crate) fn app() -> Option<&'static AppDirs> {
    static DIRS: OnceLock<Option<AppDirs>> = OnceLock::new();
    DIRS.get_or_init(|| {
        let dirs = AppDirs::new(APP_ID)?;
        // A `RUNE_DIRS_ROOT` run is apart already, and the harness seeds `rune-opencode` there.
        if dirs.is_rooted() {
            return Some(dirs);
        }
        AppDirs::new(if cfg!(debug_assertions) { DEBUG_APP_ID } else { release_id() })
    })
    .as_ref()
}

/// A release build's folders' name: `rune-opencode`, or a pull request's build's own
/// `rune-opencode.pr-<N>` (its bundle id, `anomaly.opencode-rune.pr.<N>`, is set at build time).
fn release_id() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(pr_id)
}

fn pr_id() -> String {
    let pr = option_env!("OPENCODE_RUNE_BUNDLE_ID").and_then(|id| {
        id.strip_prefix("ai.opencode.desktop.pr.")
            .or_else(|| id.strip_prefix("anomaly.opencode-rune.pr."))
    });
    match pr {
        Some(n) if !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()) => format!("{APP_ID}.pr-{n}"),
        _ if closecode() => CLOSECODE_APP_ID.to_owned(),
        // Stable and beta are apps of their own beside dev's (`win_install::side_by_side`), each
        // with its own `userData` as OpenCode Desktop's channels have; dev keeps `rune-opencode`.
        _ => match option_env!("OPENCODE_RUNE_BUILD_CHANNEL") {
            Some(c @ ("stable" | "beta")) => format!("{APP_ID}.{c}"),
            _ => APP_ID.to_owned(),
        },
    }
}

/// Whether `RUNE_DIRS_ROOT` put every folder this app writes under one scratch root.
pub fn rooted() -> bool {
    app().is_some_and(AppDirs::is_rooted)
}

/// The app's database (`opencode.sqlite`) and the files it imported from, retired beside it.
pub fn data() -> Option<PathBuf> {
    Some(app()?.data().to_owned())
}

/// User configuration: `plugins-override/` (the same folder as `data` on macOS and Windows).
#[cfg(not(target_arch = "wasm32"))]
pub fn config() -> Option<PathBuf> {
    Some(app()?.config().to_owned())
}

/// Rebuildable caches; safe to delete.
pub fn cache() -> Option<PathBuf> {
    Some(app()?.cache().to_owned())
}

/// The log folder: the motion log (and any historical `perf/` logs), what Export logs packs.
/// macOS keeps the folder it always had on dev (and under `RUNE_DIRS_ROOT`); each other channel's
/// app id (`stable`, `beta`, `pr-<N>`, `debug`) names its own beside it, so two running channels
/// never share one `motion.jsonl`.
pub fn logs() -> Option<PathBuf> {
    let app = app()?;
    #[cfg(target_os = "macos")]
    let logs = app.sibling(&format!("opencode-rune{}", app.id().strip_prefix(APP_ID).unwrap_or_default())).logs().to_owned();
    #[cfg(not(target_os = "macos"))]
    let logs = app.logs().to_owned();
    Some(logs)
}

/// The motion log (`motion.jsonl`).
#[cfg(not(target_arch = "wasm32"))]
pub fn motion_log() -> Option<PathBuf> {
    Some(logs()?.join("motion.jsonl"))
}

/// Where the updater downloads a release and keeps its records: the team bundle's caches on
/// macOS (`ai.opencode.desktop` on stable, `ai.opencode.desktop.dev` on dev, beta its own), the
/// app's cache folder elsewhere.
pub fn updates() -> Option<PathBuf> {
    let app = app()?;
    #[cfg(target_os = "macos")]
    let cache = {
        let bundle = match option_env!("OPENCODE_RUNE_BUILD_CHANNEL") {
            Some("beta") => "anomaly.opencode-rune.beta",
            _ => opencode_feature_updater::mac::TEAM_BUNDLE_ID,
        };
        app.sibling(bundle).cache().join("Updates")
    };
    #[cfg(not(target_os = "macos"))]
    let cache = app.cache().join("Updates");
    Some(cache)
}

/// OpenCode Desktop's Electron `userData` folders in deterministic channel priority order
/// (`packages/desktop/src/main/identity.ts:12-31`):
/// - `stable` release: strictly production (`ai.opencode.desktop`) — never cross-imports beta/dev.
/// - `beta` release: strictly Beta (`ai.opencode.desktop.beta`).
/// - `dev` / PR / debug / `RUNE_DIRS_ROOT`: Dev first (`ai.opencode.desktop.dev`), falling back
///   to production (`ai.opencode.desktop`) only when Dev is confirmed absent (also matches
///   `perf/launch.bench.ts`, which places its fixture under `config/ai.opencode.desktop`).
pub fn official() -> Vec<PathBuf> {
    let Some(app) = app() else { return Vec::new() };
    let names: &[&str] = if app.is_rooted() || cfg!(debug_assertions) {
        &["ai.opencode.desktop.dev", "ai.opencode.desktop"]
    } else {
        match option_env!("OPENCODE_RUNE_BUILD_CHANNEL") {
            Some("stable") => &["ai.opencode.desktop"],
            Some("beta") => &["ai.opencode.desktop.beta"],
            _ => &["ai.opencode.desktop.dev", "ai.opencode.desktop"],
        }
    };
    names.iter().map(|n| app.sibling(n).config().to_owned()).collect()
}

/// The browser and office engines' folders (installed versions, profiles, sockets), shared
/// with every Rune app: beside this app's, so `RUNE_DIRS_ROOT` moves them too.
#[cfg(not(target_arch = "wasm32"))]
pub fn engine() -> Option<AppDirs> {
    let app = app()?;
    Some(if closecode() { app.clone() } else { app.sibling("co.anomaly.opencode") })
}

/// The folder the Hex dictation app writes its endpoint file to.
#[cfg(not(target_arch = "wasm32"))]
pub fn hex_support() -> Option<PathBuf> {
    Some(app()?.sibling("hex").data().to_owned())
}

/// Where Export saves a session or debug logs.
/// On Windows, honors the user's Downloads known folder (including OneDrive or custom drive
/// redirection) unless `RUNE_DIRS_ROOT` roots all folders under a scratch directory.
pub fn downloads() -> Option<PathBuf> {
    let app = app()?;
    #[cfg(target_os = "windows")]
    if !app.is_rooted()
        && let Some(dir) = win_install::downloads()
    {
        return Some(dir);
    }
    Some(app.downloads()?.to_owned())
}

/// The user's home folder as text (`USERPROFILE` on Windows), or empty when there is none.
pub fn home() -> String {
    app().and_then(AppDirs::home).map(|h| h.to_string_lossy().into_owned()).unwrap_or_default()
}

impl App {
    /// `dir` on `server` with that server's home folder shown as `~`: this machine's (the
    /// fixture's, in a fixture run) for the app's own server, another's as it reported it
    /// (`servers::health::home`), else the folder as it is (`previewPath`, `tab-nav.tsx:146-155`).
    pub(crate) fn tilde(&self, server: &opencode_kit::servers::ServerKey, dir: &str) -> String {
        if crate::servers::runtime::is_local_sidecar(server) {
            return opencode_kit::path::tilde(dir, &self.home);
        }
        crate::servers::health::home(server).map_or_else(|| dir.to_owned(), |home| opencode_kit::path::tilde(dir, &home))
    }
}
