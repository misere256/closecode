//! Which application a window belongs to, what the user allowed for it, and how to start it.

use std::collections::HashMap;

use serde_json::{Value, json};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{
    DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute,
};
use windows::Win32::Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation};
use windows::Win32::Storage::EnhancedStorage::{PKEY_AppUserModel_ID, PKEY_Link_TargetParsingPath};
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use windows::Win32::Storage::Packaging::Appx::GetPackageFamilyName;
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcess, GetCurrentThreadId, OpenProcess, OpenProcessToken,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::Shell::{
    BHID_EnumItems, FOLDERID_AppsFolder, IEnumShellItems, IShellItem, IShellItem2, KF_FLAG_DEFAULT,
    SHGetKnownFolderItem, SIGDN_NORMALDISPLAY, ShellExecuteW,
};
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{BOOL, HSTRING, Interface, PCWSTR, PWSTR, w};

use crate::display::{self, Display};
use crate::input;
use crate::requests::{Outcome, pause};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Access {
    None,
    View,
    Full,
}

pub struct Grants(HashMap<String, Access>);

impl Grants {
    pub fn read(value: &Value) -> Self {
        let entries = value.as_object().into_iter().flatten();
        Self(
            entries
                .map(|(id, access)| {
                    let access = match access.as_str() {
                        Some("full") => Access::Full,
                        Some("view") => Access::View,
                        _ => Access::None,
                    };
                    (id.clone(), access)
                })
                .collect(),
        )
    }

    pub fn of(&self, id: &str) -> Access {
        self.0.get(id).copied().unwrap_or(Access::None)
    }

    /// Whether the user approved the Windows shell itself.
    pub fn shell(&self) -> bool {
        self.0
            .iter()
            .any(|(id, access)| id.ends_with("\\explorer.exe") && *access == Access::Full)
    }
}

/// An application, named the same way whether it is running or only installed: the package family of a Store
/// application, else the full path of its program, in lower case.
pub struct App {
    pub id: String,
    pub name: String,
    pub program: String,
    /// It runs as administrator and this process does not, so Windows drops the input sent to it.
    pub elevated: bool,
}

/// The application that owns a top-level window.
pub fn of(window: HWND) -> Option<App> {
    let mut pid = owner(window);
    let mut app = by_pid(pid)?;
    // A Store application's window belongs to a host process; its own process owns a child of it.
    if app.program == "applicationframehost.exe" {
        let mut search = (pid, 0u32);
        let _ = unsafe {
            EnumChildWindows(
                Some(window),
                Some(other_process),
                LPARAM(&raw mut search as isize),
            )
        };
        if search.1 != 0 {
            pid = search.1;
            app = by_pid(pid)?;
        }
    }
    Some(app)
}

unsafe extern "system" fn other_process(window: HWND, search: LPARAM) -> BOOL {
    let search = unsafe { &mut *(search.0 as *mut (u32, u32)) };
    let pid = owner(window);
    if pid != search.0 {
        search.1 = pid;
    }
    BOOL::from(search.1 == 0)
}

fn owner(window: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&raw mut pid)) };
    pid
}

fn by_pid(pid: u32) -> Option<App> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let app = describe(process);
    let _ = unsafe { CloseHandle(process) };
    app
}

fn describe(process: HANDLE) -> Option<App> {
    let mut buffer = [0u16; 1024];
    let mut length = buffer.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &raw mut length,
        )
    }
    .ok()?;
    let path = String::from_utf16_lossy(&buffer[..length as usize]);
    let lower = path.to_lowercase();
    let program = lower.rsplit('\\').next().unwrap_or(&lower).to_owned();
    let elevated = elevated(process) && !self::elevated(unsafe { GetCurrentProcess() });
    // The taskbar, the Start menu and its search are the Windows shell, which Explorer stands for.
    let windows = std::env::var("SystemRoot")
        .unwrap_or_else(|_| "C:\\Windows".into())
        .to_lowercase();
    if SHELL.contains(&program.as_str()) && lower.starts_with(&format!("{windows}\\")) {
        return Some(App {
            id: format!("{windows}\\explorer.exe"),
            name: "Windows Explorer".into(),
            program: "explorer.exe".into(),
            elevated,
        });
    }
    let id = family(process).unwrap_or(lower);
    Some(App {
        id,
        name: product(&path).unwrap_or_else(|| program.clone()),
        program,
        elevated,
    })
}

const SHELL: [&str; 6] = [
    "explorer.exe",
    "startmenuexperiencehost.exe",
    "searchhost.exe",
    "shellexperiencehost.exe",
    "shellhost.exe",
    "textinputhost.exe",
];

fn family(process: HANDLE) -> Option<String> {
    let mut buffer = [0u16; 256];
    let mut length = buffer.len() as u32;
    let result =
        unsafe { GetPackageFamilyName(process, &raw mut length, Some(PWSTR(buffer.as_mut_ptr()))) };
    (result.is_ok() && length > 1)
        .then(|| String::from_utf16_lossy(&buffer[..length as usize - 1]).to_lowercase())
}

/// Whether the process runs as administrator. One that won't say is taken to.
fn elevated(process: HANDLE) -> bool {
    let mut token = HANDLE::default();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &raw mut token) }.is_err() {
        return true;
    }
    let mut info = TOKEN_ELEVATION::default();
    let mut size = 0;
    let read = unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            Some((&raw mut info).cast()),
            size_of::<TOKEN_ELEVATION>() as u32,
            &raw mut size,
        )
    };
    let _ = unsafe { CloseHandle(token) };
    read.is_err() || info.TokenIsElevated != 0
}

/// The name a program gives itself in its version information.
fn product(path: &str) -> Option<String> {
    let file = HSTRING::from(path);
    let size = unsafe { GetFileVersionInfoSizeW(&file, None) };
    if size == 0 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    unsafe { GetFileVersionInfoW(&file, None, size, data.as_mut_ptr().cast()) }.ok()?;
    let query = |block: &str| {
        let mut value = std::ptr::null_mut();
        let mut length = 0;
        let found = unsafe {
            VerQueryValueW(
                data.as_ptr().cast(),
                &HSTRING::from(block),
                &raw mut value,
                &raw mut length,
            )
        };
        (found.as_bool() && length > 0).then_some((value.cast::<u16>(), length as usize))
    };
    let (language, _) = query("\\VarFileInfo\\Translation")?;
    let (language, page) = unsafe { (*language, *language.add(1)) };
    let (text, length) = query(&format!(
        "\\StringFileInfo\\{language:04x}{page:04x}\\FileDescription"
    ))?;
    let text = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) });
    let text = text.trim_end_matches('\0').trim().to_owned();
    (!text.is_empty()).then_some(text)
}

/// The visible top-level windows, front to back, with the area each covers. Not CloseCode's while it is [`aside`]: a
/// screenshot shows what is behind it.
pub fn windows() -> Vec<(HWND, RECT)> {
    let mut found: Vec<HWND> = Vec::new();
    let _ = unsafe { EnumWindows(Some(collect), LPARAM(&raw mut found as isize)) };
    found
        .into_iter()
        .filter(|window| !aside(*window))
        .filter_map(|window| area(window).map(|area| (window, area)))
        .collect()
}

unsafe extern "system" fn collect(window: HWND, found: LPARAM) -> BOOL {
    unsafe { &mut *(found.0 as *mut Vec<HWND>) }.push(window);
    BOOL::from(true)
}

/// What a window covers, or nothing for one that shows nothing or lets clicks through.
fn area(window: HWND) -> Option<RECT> {
    if !unsafe { IsWindowVisible(window) }.as_bool() || unsafe { IsIconic(window) }.as_bool() {
        return None;
    }
    let style = WINDOW_EX_STYLE(unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) } as u32);
    if style.contains(WS_EX_LAYERED | WS_EX_TRANSPARENT) {
        return None;
    }
    if style.contains(WS_EX_LAYERED) {
        let (mut alpha, mut flags) = (255u8, LAYERED_WINDOW_ATTRIBUTES_FLAGS::default());
        let read = unsafe {
            GetLayeredWindowAttributes(window, None, Some(&raw mut alpha), Some(&raw mut flags))
        };
        if read.is_ok() && flags.contains(LWA_ALPHA) && alpha == 0 {
            return None;
        }
    }
    let mut cloaked = 0u32;
    let _ = unsafe { DwmGetWindowAttribute(window, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4) };
    if cloaked != 0 {
        return None;
    }
    let mut area = RECT::default();
    let size = size_of::<RECT>() as u32;
    if unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&raw mut area).cast(),
            size,
        )
    }
    .is_err()
    {
        unsafe { GetWindowRect(window, &raw mut area) }.ok()?;
    }
    (area.right > area.left && area.bottom > area.top).then_some(area)
}

/// The applications with a window open. Titles stay out: they can name documents of applications not approved yet.
pub fn open() -> Vec<Value> {
    let mut seen = Vec::new();
    let mut list = Vec::new();
    for (window, _) in windows() {
        let titled = unsafe { GetWindowTextLengthW(window) } > 0;
        let Some(app) = of(window).filter(|app| titled && !seen.contains(&app.id)) else {
            continue;
        };
        seen.push(app.id.clone());
        list.push(json!({ "id": app.id, "name": app.name, "program": app.program, "elevated": app.elevated }));
    }
    list
}

/// What the Start menu lists, with the id each will have once running.
pub fn installed() -> Vec<Value> {
    let list = || -> windows::core::Result<Vec<Value>> {
        let folder: IShellItem =
            unsafe { SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None) }?;
        let items: IEnumShellItems = unsafe { folder.BindToHandler(None, &BHID_EnumItems) }?;
        let mut list = Vec::new();
        loop {
            let mut next = [None];
            let mut count = 0;
            if unsafe { items.Next(&mut next, Some(&raw mut count)) }.is_err() || count == 0 {
                return Ok(list);
            }
            let Some(item) = next[0]
                .take()
                .and_then(|item| item.cast::<IShellItem2>().ok())
            else {
                continue;
            };
            let (name, launch) = unsafe {
                (
                    item.GetDisplayName(SIGDN_NORMALDISPLAY),
                    item.GetString(&PKEY_AppUserModel_ID),
                )
            };
            let (Ok(name), Ok(launch)) = (name.map(text), launch.map(text)) else {
                continue;
            };
            let target = unsafe { item.GetString(&PKEY_Link_TargetParsingPath) }
                .map(text)
                .unwrap_or_default();
            let id = match launch.split_once('!') {
                Some((family, _)) => family.to_lowercase(),
                None if target.to_lowercase().ends_with(".exe") => target.to_lowercase(),
                None => continue,
            };
            let program = target
                .to_lowercase()
                .rsplit('\\')
                .next()
                .unwrap_or_default()
                .to_owned();
            list.push(json!({ "id": id, "name": name, "program": program, "launch": launch }));
        }
    };
    list().unwrap_or_default()
}

/// Text the shell allocated, freed once copied.
fn text(value: PWSTR) -> String {
    let copy = unsafe { value.to_string() }.unwrap_or_default();
    unsafe { windows::Win32::System::Com::CoTaskMemFree(Some(value.0.cast())) };
    copy
}

/// Puts an approved application's window in front, starting it (`launch`, from [`installed`]) when it has none.
pub fn bring_forward(id: &str, launch: Option<&str>, keep: Option<&Display>) -> Outcome<Value> {
    if let Some(window) = window_of(id) {
        return focus(window, keep);
    }
    start(launch, SW_SHOWNORMAL)?;
    for _ in 0..40 {
        pause(250)?;
        if let Some(window) = window_of(id) {
            // A window appears before the application reads the keyboard.
            pause(1_500)?;
            return focus(window, keep);
        }
    }
    Ok(
        json!({ "note": "It was started, but no window has appeared yet. Wait and take a screenshot." }),
    )
}

/// Starts an application behind the user's windows. Many come forward all the same.
pub fn launch(launch: Option<&str>) -> Outcome<()> {
    start(launch, SW_SHOWNOACTIVATE)
}

fn start(launch: Option<&str>, show: SHOW_WINDOW_CMD) -> Outcome<()> {
    let Some(launch) = launch else {
        return Err("This application has no open window and is not in the Start menu.".into());
    };
    let file = HSTRING::from(format!("shell:AppsFolder\\{launch}"));
    let started = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &file,
            PCWSTR::null(),
            PCWSTR::null(),
            show,
        )
    };
    // Above 32 means it started (documented on ShellExecuteW).
    if started.0 as usize <= 32 {
        return Err("Windows could not start this application.".into());
    }
    Ok(())
}

fn window_of(id: &str) -> Option<HWND> {
    windows_of(id).into_iter().next()
}

/// The application's titled windows, front to back, the minimized ones too.
pub fn windows_of(id: &str) -> Vec<HWND> {
    let mut found = Vec::new();
    let _ = unsafe { EnumWindows(Some(collect), LPARAM(&raw mut found as isize)) };
    let candidates = found.into_iter().filter(|window| {
        let visible = unsafe { IsWindowVisible(*window) }.as_bool()
            && unsafe { GetWindowTextLengthW(*window) } > 0;
        visible && (unsafe { IsIconic(*window) }.as_bool() || area(*window).is_some())
    });
    // The desktop itself is a titled Explorer window, never the one meant.
    let desktop = unsafe { GetShellWindow() };
    candidates
        .filter(|window| *window != desktop)
        .filter(|window| of(*window).is_some_and(|app| app.id == id))
        .collect()
}

/// Whether this is CloseCode's window, shrunk while the agent has the mouse: the app takes it out of screenshots.
pub fn aside(window: HWND) -> bool {
    let mut affinity = 0;
    unsafe { GetWindowDisplayAffinity(window, &raw mut affinity) }.is_ok()
        && affinity == WDA_EXCLUDEFROMCAPTURE.0
        && of(window).is_some_and(|app| ours(&app))
}

fn ours(app: &App) -> bool {
    ["opencode-desktop.exe", "closecode.exe"].contains(&app.program.as_str())
}

/// CloseCode's own window: the front one, else a minimized one.
pub fn closecode() -> Option<HWND> {
    let mut found: Vec<HWND> = Vec::new();
    let _ = unsafe { EnumWindows(Some(collect), LPARAM(&raw mut found as isize)) };
    let own = |window: &HWND| {
        (unsafe { GetWindowTextLengthW(*window) }) > 0 && of(*window).is_some_and(|app| ours(&app))
    };
    // It also owns tiny ones that show nothing.
    let shown =
        |window: &HWND| area(*window).is_some_and(|area| area.right - area.left > OWN_WIDTH);
    let minimized = |window: &HWND| unsafe {
        IsWindowVisible(*window).as_bool() && IsIconic(*window).as_bool()
    };
    let first = |pick: &dyn Fn(&HWND) -> bool| found.iter().copied().find(|w| pick(w) && own(w));
    first(&shown).or_else(|| first(&minimized))
}

/// Narrower than any window CloseCode shows.
const OWN_WIDTH: i32 = 200;

fn focus(window: HWND, keep: Option<&Display>) -> Outcome<Value> {
    unsafe {
        if IsIconic(window).as_bool() {
            let _ = ShowWindow(window, SW_RESTORE);
        }
        if let Some(display) = keep {
            display::bring(window, display);
        }
        // Windows lets a process change the window in front only if it sent the last input, or shares its queue.
        input::nudge();
        let front = GetWindowThreadProcessId(GetForegroundWindow(), None);
        let own = GetCurrentThreadId();
        let attached = front != 0 && AttachThreadInput(own, front, true).as_bool();
        let _ = BringWindowToTop(window);
        let _ = SetForegroundWindow(window);
        if attached {
            let _ = AttachThreadInput(own, front, false);
        }
    }
    pause(300)?;
    if unsafe { GetForegroundWindow() } == window {
        return Ok(json!({}));
    }
    Ok(json!({ "note": "Windows did not put it in front. Take a screenshot to see what is." }))
}
