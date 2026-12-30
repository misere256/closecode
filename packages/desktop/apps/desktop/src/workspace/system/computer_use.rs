//! CloseCode (see FORK.md): while the agent has the user's mouse, the window shrinks into a corner, above the others and
//! out of screenshots, so the user can follow and stop the agent, and the agent sees what is behind.
//!
//! `closecode-computer.exe` (`apps/computer/src/notice.rs`) sets the event `Local\CloseCodeWindow-<process>` when it
//! starts and holds the mutex `Local\CloseCodeComputerShown` until it ends, even by a crash: the window then gets its
//! place back.
#![allow(unsafe_code)]

use std::ptr::null;

use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT, WAIT_OBJECT_0};
use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcessId, INFINITE, OpenMutexW, ReleaseMutex, SYNCHRONIZATION_SYNCHRONIZE,
    WaitForSingleObject,
};
use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GWL_EXSTYLE, GetWindowLongW, GetWindowRect, GetWindowTextLengthW, GetWindowThreadProcessId,
    HWND_NOTOPMOST, HWND_TOPMOST, IsIconic, IsWindowVisible, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSENDCHANGING,
    SWP_NOSIZE, SetWindowDisplayAffinity, SetWindowPos, WDA_EXCLUDEFROMCAPTURE, WDA_NONE, WS_EX_TOPMOST,
};
use windows_sys::core::BOOL;

/// The shrunk window and its distance from the screen's edges, at 100% scaling: the app's narrow layout.
const WIDTH: i32 = 420;
const HEIGHT: i32 = 620;
const GAP: i32 = 8;
/// Narrower than any window the user works in: the app also owns tiny ones that show nothing.
const OWN_WIDTH: i32 = 200;

/// Waits for the agent on a thread of its own, which sleeps until then.
pub fn start() {
    std::thread::Builder::new().name("computer-use".into()).stack_size(64 << 10).spawn(watch).ok();
}

fn watch() {
    // SAFETY: plain calls on a named event and mutex this thread owns; the names end with a zero.
    unsafe {
        let name = wide(&format!("Local\\CloseCodeWindow-{}", GetCurrentProcessId()));
        let asked = CreateEventW(null(), 0, 0, name.as_ptr());
        if asked.is_null() {
            return;
        }
        let shown = wide("Local\\CloseCodeComputerShown");
        while WaitForSingleObject(asked, INFINITE) == WAIT_OBJECT_0 {
            let agent = OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, shown.as_ptr());
            if agent.is_null() {
                continue;
            }
            let shrunk = front().and_then(Shrunk::new);
            WaitForSingleObject(agent, INFINITE);
            ReleaseMutex(agent);
            CloseHandle(agent);
            if let Some(shrunk) = shrunk {
                shrunk.restore();
            }
        }
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn rect(window: HWND) -> Option<RECT> {
    let mut place = RECT::default();
    // SAFETY: `place` outlives the call, which tolerates a window closed since.
    (unsafe { GetWindowRect(window, &raw mut place) } != 0).then_some(place)
}

/// The app's window closest to the user, unless it is minimized.
fn front() -> Option<HWND> {
    unsafe extern "system" fn each(window: HWND, found: LPARAM) -> BOOL {
        // SAFETY: `found` points to the `HWND` of `front`, which outlives `EnumWindows`; the calls tolerate a closed window.
        unsafe {
            let mut process = 0;
            GetWindowThreadProcessId(window, &raw mut process);
            let mine = process == GetCurrentProcessId()
                && IsWindowVisible(window) != 0
                && IsIconic(window) == 0
                && GetWindowTextLengthW(window) > 0
                && rect(window).is_some_and(|place| place.right - place.left > OWN_WIDTH);
            if mine {
                *(found as *mut HWND) = window;
            }
            BOOL::from(!mine)
        }
    }
    let mut found: HWND = std::ptr::null_mut();
    // SAFETY: `found` outlives the enumeration, which ends before this returns.
    unsafe { EnumWindows(Some(each), &raw mut found as LPARAM) };
    (!found.is_null()).then_some(found)
}

struct Shrunk {
    window: HWND,
    /// Where it was, and whether it stayed above the others.
    place: RECT,
    topmost: bool,
    size: (i32, i32),
}

impl Shrunk {
    fn new(window: HWND) -> Option<Self> {
        let place = rect(window)?;
        // SAFETY: calls on a window of this process, which may be closed meanwhile: they then fail.
        unsafe {
            let mut screen = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
            if GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &raw mut screen) == 0 {
                return None;
            }
            let work = screen.rcWork;
            let scale = |size: i32| size * GetDpiForWindow(window) as i32 / 96;
            let size = (scale(WIDTH).min(place.right - place.left), scale(HEIGHT).min(place.bottom - place.top));
            let (left, top) = (work.right - scale(GAP) - size.0, work.bottom - scale(GAP) - size.1);
            let topmost = GetWindowLongW(window, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST != 0;
            // A maximized window stays so for Windows, and comes back without being activated.
            SetWindowPos(window, HWND_TOPMOST, left, top, size.0, size.1, SWP_NOACTIVATE | SWP_NOSENDCHANGING);
            // Last: the helper takes it as the sign that the window is in its corner.
            SetWindowDisplayAffinity(window, WDA_EXCLUDEFROMCAPTURE);
            Some(Self { window, place, topmost, size })
        }
    }

    fn restore(self) {
        // The user can have given it another size meanwhile, which stays.
        let kept = rect(self.window).is_some_and(|now| (now.right - now.left, now.bottom - now.top) == self.size);
        let flags = if kept { SWP_NOSENDCHANGING } else { SWP_NOMOVE | SWP_NOSIZE };
        let RECT { left, top, right, bottom } = self.place;
        let above = if self.topmost { HWND_TOPMOST } else { HWND_NOTOPMOST };
        // SAFETY: as in `new`.
        unsafe {
            SetWindowPos(self.window, above, left, top, right - left, bottom - top, flags | SWP_NOACTIVATE);
            SetWindowDisplayAffinity(self.window, WDA_NONE);
        }
    }
}
