//! The notice shown while the agent has the computer, and the Escape key that stops it.

use std::sync::atomic::{AtomicIsize, Ordering};

use serde_json::json;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Globalization::GetUserDefaultUILanguage;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForSystem;
use windows::Win32::UI::Input::KeyboardAndMouse::VK_ESCAPE;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::w;

use crate::requests::{STOPPED, write};

static WINDOW: AtomicIsize = AtomicIsize::new(0);

pub fn window() -> HWND {
    HWND(WINDOW.load(Ordering::SeqCst) as *mut _)
}

/// Shows the notice and takes messages until the process exits.
pub fn run() {
    // Without the hook the user could not stop the agent, so it must not start.
    let hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), None, 0) };
    if hook.is_err() {
        write(&json!({ "event": "failed", "message": "the Escape key could not be watched" }));
        std::process::exit(4);
    }
    show();
    let mut message = MSG::default();
    while unsafe { GetMessageW(&raw mut message, None, 0, 0) }.0 > 0 {
        unsafe { DispatchMessageW(&raw const message) };
    }
}

/// Escape pressed by the user, not by the agent, stops it. The key goes no further, so it closes nothing on screen.
unsafe extern "system" fn keyboard(code: i32, message: WPARAM, data: LPARAM) -> LRESULT {
    let event = unsafe { &*(data.0 as *const KBDLLHOOKSTRUCT) };
    if code == HC_ACTION as i32
        && event.vkCode == u32::from(VK_ESCAPE.0)
        && !event.flags.contains(LLKHF_INJECTED)
    {
        if message.0 as u32 == WM_KEYDOWN && !STOPPED.swap(true, Ordering::SeqCst) {
            // The hook has to answer fast, and the server may be slow to read.
            std::thread::spawn(|| write(&json!({ "event": "stopped" })));
        }
        return LRESULT(1);
    }
    unsafe { CallNextHookEx(None, code, message, data) }
}

fn label() -> &'static str {
    // The low 10 bits are the language: 0x0C is French.
    let french = unsafe { GetUserDefaultUILanguage() } & 0x3FF == 0x0C;
    if french {
        "CloseCode utilise l'ordinateur · Échap pour arrêter"
    } else {
        "CloseCode is using the computer · Esc to stop"
    }
}

fn show() {
    unsafe {
        let Ok(module) = GetModuleHandleW(None) else {
            return;
        };
        let class = WNDCLASSW {
            lpfnWndProc: Some(draw),
            hInstance: module.into(),
            lpszClassName: w!("CloseCodeComputer"),
            hbrBackground: CreateSolidBrush(COLORREF(0x0028_2422)),
            ..Default::default()
        };
        RegisterClassW(&raw const class);
        let scale = |size: i32| size * GetDpiForSystem() as i32 / 96;
        let (width, height) = (scale(400), scale(36));
        let window = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            w!("CloseCodeComputer"),
            w!("CloseCode"),
            WS_POPUP,
            (GetSystemMetrics(SM_CXSCREEN) - width) / 2,
            scale(12),
            width,
            height,
            None,
            None,
            Some(module.into()),
            None,
        );
        let Ok(window) = window else { return };
        WINDOW.store(window.0 as isize, Ordering::SeqCst);
        let _ = SetLayeredWindowAttributes(window, COLORREF(0), 235, LWA_ALPHA);
        // It would hide what the agent needs to see.
        let _ = SetWindowDisplayAffinity(window, WDA_EXCLUDEFROMCAPTURE);
        SetWindowRgn(
            window,
            Some(CreateRoundRectRgn(
                0,
                0,
                width + 1,
                height + 1,
                height,
                height,
            )),
            false,
        );
        let _ = ShowWindow(window, SW_SHOWNOACTIVATE);
        let _ = UpdateWindow(window);
    }
}

unsafe extern "system" fn draw(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message != WM_PAINT {
        return unsafe { DefWindowProcW(window, message, wparam, lparam) };
    }
    unsafe {
        let mut paint = PAINTSTRUCT::default();
        let dc = BeginPaint(window, &raw mut paint);
        let mut area = RECT::default();
        let _ = GetClientRect(window, &raw mut area);
        let font = CreateFontW(
            -(area.bottom * 14 / 36),
            0,
            0,
            0,
            FW_SEMIBOLD.0 as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            CLEARTYPE_QUALITY,
            0,
            w!("Segoe UI"),
        );
        let previous = SelectObject(dc, font.into());
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, COLORREF(0x00FF_FFFF));
        let mut text: Vec<u16> = label().encode_utf16().collect();
        DrawTextW(
            dc,
            &mut text,
            &raw mut area,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE,
        );
        SelectObject(dc, previous);
        let _ = DeleteObject(font.into());
        let _ = EndPaint(window, &raw const paint);
    }
    LRESULT(0)
}
