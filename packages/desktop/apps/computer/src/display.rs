//! The screens, and the one the user keeps the agent on (`experimental.computer_display`, see FORK.md).

use serde_json::{Value, json};
use windows::Win32::Foundation::{HWND, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::BOOL;

use crate::apps;

#[derive(Clone, Copy)]
pub struct Display {
    pub area: RECT,
    /// The area without the taskbar.
    pub work: RECT,
    primary: bool,
}

fn info(monitor: HMONITOR) -> Option<Display> {
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetMonitorInfoW(monitor, &raw mut info) }
        .as_bool()
        .then_some(Display {
            area: info.rcMonitor,
            work: info.rcWork,
            primary: info.dwFlags & MONITORINFOF_PRIMARY != 0,
        })
}

/// The primary screen first, then left to right: a screen's number is its place here, from 1.
pub fn all() -> Vec<Display> {
    unsafe extern "system" fn add(monitor: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> BOOL {
        unsafe { &mut *(list.0 as *mut Vec<Display>) }.extend(info(monitor));
        BOOL::from(true)
    }
    let mut list: Vec<Display> = Vec::new();
    let _ = unsafe { EnumDisplayMonitors(None, None, Some(add), LPARAM(&raw mut list as isize)) };
    list.sort_by_key(|display| (!display.primary, display.area.left, display.area.top));
    list
}

/// What the settings offer to choose from (`--displays`).
pub fn list() -> Value {
    all()
        .iter()
        .enumerate()
        .map(|(index, display)| {
            json!({
                "number": index + 1,
                "primary": display.primary,
                "width": display.area.right - display.area.left,
                "height": display.area.bottom - display.area.top,
            })
        })
        .collect()
}

/// The screen a window is on, for a minimized one the one it comes back to.
pub fn of(window: HWND) -> Option<Display> {
    info(unsafe { MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST) })
}

/// The screen the user keeps the agent on: the one of the number they chose, else the one with the CloseCode window.
/// The primary one stands for a screen that is unplugged, or for CloseCode's when it has no window.
pub fn kept(chosen: &Value) -> Option<Display> {
    let displays = all();
    let found = match chosen.as_u64() {
        Some(number) => displays.get((number as usize).wrapping_sub(1)).copied(),
        None => apps::closecode().and_then(of),
    };
    found.or_else(|| displays.first().copied())
}

/// Moves a window to a screen without activating it, and says whether it had to.
pub fn bring(window: HWND, to: &Display) -> bool {
    let Some(from) = of(window).filter(|from| from.area != to.area) else {
        return false;
    };
    let mut place = RECT::default();
    if unsafe { GetWindowRect(window, &raw mut place) }.is_err() {
        return false;
    }
    let maximized = unsafe { IsZoomed(window) }.as_bool();
    if place == from.area && !maximized {
        // Full screen there, so full screen here.
        set(window, &to.area);
        return true;
    }
    if maximized {
        // Windows maximizes a window on the screen its normal size is on.
        let _ = unsafe { ShowWindow(window, SW_SHOWNOACTIVATE) };
    }
    // Twice: an application can change its size when the new screen has another scale.
    for start in [from.work, to.work] {
        if unsafe { GetWindowRect(window, &raw mut place) }.is_err() {
            break;
        }
        let (left, right) = fit(
            (place.left, place.right),
            start.left,
            (to.work.left, to.work.right),
        );
        let (top, bottom) = fit(
            (place.top, place.bottom),
            start.top,
            (to.work.top, to.work.bottom),
        );
        set(
            window,
            &RECT {
                left,
                top,
                right,
                bottom,
            },
        );
    }
    if maximized {
        let _ = unsafe { ShowWindow(window, SW_MAXIMIZE) };
    }
    true
}

/// One side of a window, as far from the edge of its new screen as it was from the old one's, and inside it.
fn fit((start, end): (i32, i32), edge: i32, (low, high): (i32, i32)) -> (i32, i32) {
    let size = (end - start).min(high - low);
    let start = (low + start - edge).clamp(low, high - size);
    (start, start + size)
}

fn set(window: HWND, area: &RECT) {
    let _ = unsafe {
        SetWindowPos(
            window,
            None,
            area.left,
            area.top,
            area.right - area.left,
            area.bottom - area.top,
            SWP_NOZORDER | SWP_NOACTIVATE,
        )
    };
}
