//! `closecode-sandbox.exe`: runs one of the agent's shell commands in CloseCode's Windows sandbox
//! (see FORK.md), the way Codex's unelevated Windows sandbox does (`codex-rs/windows-sandbox-rs`):
//!
//! 1. Each writable root gets its own capability SID (random, kept in `<state>/cap_sid.json`), and the
//!    root an inheritable ACE that lets that SID read, write, run and delete in it. Protected children
//!    (`--deny`: `.git`, the project's `opencode.json`) get a deny-write ACE for it. Reserved folders (`--reserve`:
//!    `.opencode`, `.agents`) do too, and a missing one exists, empty, while the command runs.
//! 2. The command runs under a write-restricted token made from the user's own
//!    (`DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED`) whose restricting SIDs are those
//!    capability SIDs, the logon SID and Everyone: a write succeeds only where both the user and one of
//!    them may write. Reads are not restricted.
//! 3. Without network access, proxies pointing nowhere, offline package managers and `ssh`/`scp` stubs
//!    first on `PATH` keep common tools off the network. As in Codex, this part is advisory.
//! 4. The command and its children run in a job that ends them all if this process is ended.
//!
//! Usage: `closecode-sandbox --state <dir> --mode workspace-write|read-only --temp <dir>
//! [--write <dir>]... [--deny <name>]... [--reserve <name>]... [--network on|off] -- <command line>`.
//! Everything after `--` is passed on as written, so the command sees the same command line it would have seen unsandboxed.

#![allow(unsafe_code)]

#[cfg(target_os = "windows")]
mod acl;
#[cfg(target_os = "windows")]
mod caps;
mod cmdline;
#[cfg(target_os = "windows")]
mod network;
#[cfg(target_os = "windows")]
mod reserve;
#[cfg(target_os = "windows")]
mod spawn;
#[cfg(target_os = "windows")]
mod token;

use std::path::PathBuf;

/// What the command may do, from the arguments.
struct Options {
    state: PathBuf,
    writable: bool,
    temp: PathBuf,
    roots: Vec<PathBuf>,
    deny: Vec<String>,
    reserve: Vec<String>,
    network: bool,
}

fn main() {
    let code = match run() {
        Ok(code) => code,
        Err(message) => {
            eprintln!("closecode-sandbox: {message}");
            1
        }
    };
    std::process::exit(code);
}

fn parse() -> Result<Options, String> {
    let mut args = std::env::args().skip(1);
    let mut options = Options {
        state: PathBuf::new(),
        writable: true,
        temp: PathBuf::new(),
        roots: Vec::new(),
        deny: Vec::new(),
        reserve: Vec::new(),
        network: false,
    };
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or_else(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "--" => break,
            "--state" => options.state = PathBuf::from(value()?),
            "--temp" => options.temp = PathBuf::from(value()?),
            "--write" => options.roots.push(PathBuf::from(value()?)),
            "--deny" => options.deny.push(value()?),
            "--reserve" => options.reserve.push(value()?),
            "--mode" => {
                options.writable = match value()?.as_str() {
                    "workspace-write" => true,
                    "read-only" => false,
                    other => return Err(format!("unknown mode {other}")),
                }
            }
            "--network" => options.network = value()? == "on",
            other => return Err(format!("unknown argument {other}")),
        }
    }
    if options.state.as_os_str().is_empty() || options.temp.as_os_str().is_empty() {
        return Err("--state and --temp are required".into());
    }
    Ok(options)
}

#[cfg(not(target_os = "windows"))]
fn run() -> Result<i32, String> {
    parse()?;
    Err("the sandbox only runs on Windows".into())
}

#[cfg(target_os = "windows")]
fn run() -> Result<i32, String> {
    let options = parse()?;
    let command = cmdline::after_separator(&spawn::raw_command_line())
        .ok_or("no command after --")?
        .to_owned();
    std::fs::create_dir_all(&options.state).map_err(|e| format!("cannot create {}: {e}", options.state.display()))?;
    std::fs::create_dir_all(&options.temp).map_err(|e| format!("cannot create {}: {e}", options.temp.display()))?;

    let mut sids = caps::Store::load(&options.state)?;
    // The temporary folder is writable in both modes, under its own SID.
    let temp = canonical(&options.temp)?;
    let mut granted = vec![(temp.clone(), sids.for_root(&temp)?)];
    if options.writable {
        for root in &options.roots {
            let Ok(root) = canonical(root) else { continue };
            let sid = sids.for_root(&root)?;
            granted.push((root, sid));
        }
    }
    sids.save()?;

    let parsed: Vec<_> = granted
        .iter()
        .map(|(path, sid)| acl::Sid::parse(sid).map(|parsed| (path, parsed)))
        .collect::<Result<_, _>>()?;
    // Held until the command ends: a write-restricted token may still delete, so the ACEs alone don't keep a file.
    let mut held = Vec::new();
    // Two commands starting together would trip over the folders they make.
    let turn = std::fs::File::create(options.state.join("reserve.lock"))
        .and_then(|file| file.lock().map(|()| file))
        .map_err(|e| format!("cannot take a turn: {e}"))?;
    for (path, sid) in &parsed {
        acl::ensure(path, sid, acl::Kind::AllowWrite)?;
        if **path != temp {
            for name in &options.reserve {
                let child = path.join(name);
                if let Some(folder) = reserve::make(&child)? {
                    acl::ensure(&child, sid, acl::Kind::DenyWrite)?;
                    held.push(folder);
                }
            }
        }
        for name in &options.deny {
            let child = path.join(name);
            if child.exists() {
                acl::ensure(&child, sid, acl::Kind::DenyWrite)?;
                held.push(reserve::keep(&child)?);
            }
        }
    }

    drop(turn);

    network::prepare(&options.state, &temp, options.network)?;
    let capabilities: Vec<_> = parsed.iter().map(|(_, sid)| sid).collect();
    let token = token::restricted(&capabilities)?;
    let cwd = std::env::current_dir().map_err(|e| format!("no current directory: {e}"))?;
    let code = spawn::run(&token, &command, &cwd);
    drop(held);
    code
}

/// The path as Windows names it, without the `\\?\` prefix `canonicalize` adds.
#[cfg(target_os = "windows")]
fn canonical(path: &std::path::Path) -> Result<PathBuf, String> {
    let full = std::fs::canonicalize(path).map_err(|e| format!("cannot resolve {}: {e}", path.display()))?;
    let text = full.to_string_lossy();
    Ok(PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text)))
}
