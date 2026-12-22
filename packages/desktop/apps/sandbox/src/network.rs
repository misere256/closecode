//! The command's environment: its own temporary folder and, without network access, what Codex's
//! `apply_no_network_to_env` sets. Advisory, as in Codex: a program that ignores proxies still connects.

use std::path::Path;

pub fn prepare(state: &Path, temp: &Path, network: bool) -> Result<(), String> {
    set("TEMP", &temp.to_string_lossy());
    set("TMP", &temp.to_string_lossy());
    if network {
        return Ok(());
    }
    set("SBX_NONET_ACTIVE", "1");
    for (key, value) in [
        ("HTTP_PROXY", "http://127.0.0.1:9"),
        ("HTTPS_PROXY", "http://127.0.0.1:9"),
        ("ALL_PROXY", "http://127.0.0.1:9"),
        ("NO_PROXY", "localhost,127.0.0.1,::1"),
        ("PIP_NO_INDEX", "1"),
        ("PIP_DISABLE_PIP_VERSION_CHECK", "1"),
        ("NPM_CONFIG_OFFLINE", "true"),
        ("CARGO_NET_OFFLINE", "true"),
        ("GIT_HTTP_PROXY", "http://127.0.0.1:9"),
        ("GIT_HTTPS_PROXY", "http://127.0.0.1:9"),
        ("GIT_SSH_COMMAND", "cmd /c exit 1"),
        ("GIT_ALLOW_PROTOCOLS", ""),
    ] {
        if std::env::var_os(key).is_none() {
            set(key, value);
        }
    }
    // `ssh` and `scp` stubs that fail, found before the real ones.
    let denybin = state.join("denybin");
    std::fs::create_dir_all(&denybin).map_err(|e| format!("cannot create {}: {e}", denybin.display()))?;
    for name in ["ssh.bat", "ssh.cmd", "scp.bat", "scp.cmd"] {
        let file = denybin.join(name);
        if !file.exists() {
            std::fs::write(&file, "@echo off\r\nexit /b 1\r\n")
                .map_err(|e| format!("cannot write {}: {e}", file.display()))?;
        }
    }
    // This helper is its own process boundary: it edits the environment its command inherits.
    #[allow(clippy::disallowed_methods)]
    let path = std::env::var("PATH").unwrap_or_default();
    set("PATH", &format!("{};{path}", denybin.display()));
    #[allow(clippy::disallowed_methods)]
    let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let (stubs, rest): (Vec<_>, Vec<_>) =
        pathext.split(';').partition(|ext| ext.eq_ignore_ascii_case(".BAT") || ext.eq_ignore_ascii_case(".CMD"));
    set("PATHEXT", &stubs.into_iter().chain(rest).collect::<Vec<_>>().join(";"));
    Ok(())
}

fn set(key: &str, value: &str) {
    // SAFETY: this process has a single thread when it prepares the command's environment.
    unsafe { std::env::set_var(key, value) };
}
