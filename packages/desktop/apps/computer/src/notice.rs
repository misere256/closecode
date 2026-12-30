//! What the user sees while the agent has their mouse: a glowing frame around the screen it works on, a ring around the
//! pointer, a banner attached to CloseCode's window, and that window shrunk into a corner (the app does that itself, `computer_use.rs` in
//! `apps/desktop`). Screenshots show none of it. Also the Escape key, which stops the agent.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

use serde_json::json;
use windows::Win32::Foundation::*;
use windows::Win32::Globalization::GetUserDefaultUILanguage;
use windows::Win32::Graphics::Dwm::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::System::Threading::{EVENT_MODIFY_STATE, OpenEventW, SetEvent};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::Input::KeyboardAndMouse::VK_ESCAPE;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HSTRING, w};

use crate::apps;
use crate::display::Display;
use crate::requests::{Outcome, STOPPED, pause, write};

/// OpenCode's own blues (`packages/ui/src/theme/themes/oc-2.json`): `v2-blue-600` as red, green, blue for the frame and the
/// ring, and `v2-blue-800` as 0x00BBGGRR for the banner, on which white text reads well.
const GLOW: [f32; 3] = [59.0, 92.0, 246.0];
const BANNER: COLORREF = COLORREF(0x00DF_5032);
/// The banner's status dot, a light grayish blue.
const STATUS: [f32; 3] = [195.0, 210.0, 245.0];
/// How often a wave leaves the dot.
const WAVE_MS: u32 = 1800;
/// How long the ring stays spread out after a click.
const TAP_MS: u32 = 350;

/// The screen the agent works on, set by each request.
static AREA: Mutex<Option<RECT>> = Mutex::new(None);
/// When the agent last clicked, 0 for never.
static TAPPED: AtomicU32 = AtomicU32::new(0);

/// Puts the frame around the screen the agent works on.
pub fn follow(display: &Display) {
    if let Ok(mut area) = AREA.lock() {
        *area = Some(display.area);
    }
}

/// The agent clicks: the ring shows it.
pub fn tap() {
    TAPPED.store(unsafe { GetTickCount() }.max(1), Ordering::SeqCst);
}

/// Asks the app to shrink its window, and waits for it: the first screenshot would find it in the way. An app without a
/// window, or whose window is minimized, has nothing to shrink.
pub fn shrink() {
    let Some(window) = apps::closecode().filter(|w| !unsafe { IsIconic(*w) }.as_bool()) else {
        return;
    };
    let mut process = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&raw mut process)) };
    let name = HSTRING::from(format!("Local\\CloseCodeWindow-{process}"));
    let Ok(event) = (unsafe { OpenEventW(EVENT_MODIFY_STATE, false, &name) }) else {
        return;
    };
    let _ = unsafe { SetEvent(event) };
    let _ = unsafe { CloseHandle(event) };
    for _ in 0..20 {
        if apps::aside(window) || pause(50).is_err() {
            return;
        }
    }
}

/// Moves CloseCode's shrunk window to a corner where it covers none of these places.
pub fn clear(points: &[(i32, i32)], display: Option<&Display>) -> Outcome<()> {
    let window = apps::closecode().filter(|window| apps::aside(*window));
    let (Some(window), Some(display)) = (window, display) else {
        return Ok(());
    };
    let mut place = RECT::default();
    if unsafe { GetWindowRect(window, &raw mut place) }.is_err() {
        return Ok(());
    }
    let (width, height) = (place.right - place.left, place.bottom - place.top);
    let covers = |left: i32, top: i32| {
        points
            .iter()
            .any(|&(x, y)| (left..left + width).contains(&x) && (top..top + height).contains(&y))
    };
    if !covers(place.left, place.top) {
        return Ok(());
    }
    let (work, gap) = (display.work, scale(&display.area, GAP));
    let (left, right) = (work.left + gap, work.right - gap - width);
    // Room above it for the banner.
    let (top, bottom) = (
        work.top + gap + scale(&display.area, HEIGHT),
        work.bottom - gap - height,
    );
    let free = [(right, bottom), (left, bottom), (right, top), (left, top)]
        .into_iter()
        .find(|&(left, top)| !covers(left, top));
    if let Some((left, top)) = free {
        let flags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE;
        let _ = unsafe { SetWindowPos(window, None, left, top, 0, 0, flags) };
        pause(60)?;
    }
    Ok(())
}

/// Shows it all and takes messages until the process exits.
pub fn run() {
    // Without the hook the user could not stop the agent, so it must not start.
    let hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), None, 0) };
    if hook.is_err() {
        write(&json!({ "event": "failed", "message": "the Escape key could not be watched" }));
        std::process::exit(4);
    }
    let mut shown = Shown::create();
    unsafe { SetTimer(None, 0, 15, None) };
    let mut message = MSG::default();
    while unsafe { GetMessageW(&raw mut message, None, 0, 0) }.0 > 0 {
        if message.message == WM_TIMER && message.hwnd.is_invalid() {
            if let Some(shown) = &mut shown {
                shown.tick();
            }
            continue;
        }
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

// Sizes at 100% scaling.
/// How far the frame's light reaches into the screen, and its solid edge.
const REACH: i32 = 64;
const EDGE: i32 = 6;
/// The square the ring is drawn in, around the pointer.
const RING: i32 = 84;
const WIDTH: i32 = 420;
const HEIGHT: i32 = 40;
/// Between the screen's edges and CloseCode's shrunk window with its banner. Also how round the banner's corners are, and
/// how far it goes down behind the window, whose own corners are as round.
const GAP: i32 = 8;
/// The square the status dot and its wave are drawn in, the dot itself, and its distance from the text.
const STATUS_BOX: i32 = 24;
const DOT: i32 = 8;
const DOT_GAP: i32 = 11;

/// A size on this screen, whose scaling is its own.
fn scale(area: &RECT, size: i32) -> i32 {
    let (mut dpi, mut same) = (96, 96);
    unsafe {
        let monitor = MonitorFromRect(area, MONITOR_DEFAULTTONEAREST);
        let _ = GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &raw mut dpi, &raw mut same);
    }
    size * dpi as i32 / 96
}

struct Shown {
    area: RECT,
    /// Top, bottom, left, right. One window the size of the screen would pass for a full screen application.
    frame: [HWND; 4],
    ring: HWND,
    /// How far the ring drawn now is spread out, from 0 to 1.
    spread: f32,
    banner: HWND,
    status: HWND,
    /// CloseCode's window while it is shrunk.
    aside: Option<HWND>,
    ticks: u32,
}

impl Shown {
    fn create() -> Option<Self> {
        let module = unsafe { GetModuleHandleW(None) }.ok()?;
        let class = WNDCLASSW {
            lpfnWndProc: Some(draw),
            hInstance: module.into(),
            lpszClassName: w!("CloseCodeComputer"),
            hbrBackground: unsafe { CreateSolidBrush(BANNER) },
            ..Default::default()
        };
        unsafe { RegisterClassW(&raw const class) };
        // Clicks go through every one of them.
        let window = || {
            let window = unsafe {
                CreateWindowExW(
                    WS_EX_TOPMOST
                        | WS_EX_LAYERED
                        | WS_EX_TRANSPARENT
                        | WS_EX_NOACTIVATE
                        | WS_EX_TOOLWINDOW,
                    w!("CloseCodeComputer"),
                    w!("CloseCode"),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    None,
                    None,
                    Some(module.into()),
                    None,
                )
            }
            .ok()?;
            // They would hide what the agent needs to see.
            let _ = unsafe { SetWindowDisplayAffinity(window, WDA_EXCLUDEFROMCAPTURE) };
            Some(window)
        };
        let shown = Self {
            area: RECT::default(),
            frame: [window()?, window()?, window()?, window()?],
            ring: window()?,
            spread: -1.0,
            banner: window()?,
            status: window()?,
            aside: None,
            ticks: 0,
        };
        let _ = unsafe { SetLayeredWindowAttributes(shown.banner, COLORREF(0), 245, LWA_ALPHA) };
        Some(shown)
    }

    fn tick(&mut self) {
        // Nothing before the first request, which says on which screen.
        let Some(area) = AREA.lock().ok().and_then(|area| *area) else {
            return;
        };
        if area != self.area {
            self.area = area;
            self.spread = -1.0;
            self.surround();
        }
        if self.ticks.is_multiple_of(2) {
            // Breathes in and out every 2.4 seconds.
            let phase = f64::from(unsafe { GetTickCount() } % 2400) / 2400.0;
            let light = 200.0 + 55.0 * (phase * std::f64::consts::TAU).cos();
            for side in self.frame {
                blend(side, light as u8);
            }
        }
        if self.ticks.is_multiple_of(20) {
            self.aside = apps::closecode().filter(|window| apps::aside(*window));
        }
        if self.ticks.is_multiple_of(60) {
            // The taskbar and others come above them when used.
            let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
            for window in self.frame.into_iter().chain([self.status, self.ring]) {
                let _ = unsafe { SetWindowPos(window, Some(HWND_TOPMOST), 0, 0, 0, 0, flags) };
            }
            let under = self.aside.unwrap_or(HWND_TOPMOST);
            let _ = unsafe { SetWindowPos(self.banner, Some(under), 0, 0, 0, 0, flags) };
        }
        self.ticks = self.ticks.wrapping_add(1);
        self.place_ring();
        self.place_banner();
        self.place_status();
    }

    /// Draws the frame, brightest along the edge of the screen.
    fn surround(&self) {
        let RECT {
            left,
            top,
            right,
            bottom,
        } = self.area;
        let (reach, edge) = (scale(&self.area, REACH), scale(&self.area, EDGE) as f32);
        let sides = [
            (left, top, right, top + reach),
            (left, bottom - reach, right, bottom),
            (left, top + reach, left + reach, bottom - reach),
            (right - reach, top + reach, right, bottom - reach),
        ];
        for (window, (x0, y0, x1, y1)) in self.frame.into_iter().zip(sides) {
            paint(window, GLOW, (x0, y0), (x1 - x0, y1 - y0), |x, y| {
                let across = (x0 + x - left).min(right - 1 - x0 - x);
                let down = (y0 + y - top).min(bottom - 1 - y0 - y);
                let depth = across.min(down) as f32;
                if depth < edge {
                    return 1.0;
                }
                0.7 * (1.0 - (depth - edge) / (reach as f32 - edge)).powi(2)
            });
            let _ = unsafe { ShowWindow(window, SW_SHOWNOACTIVATE) };
        }
    }

    fn place_ring(&mut self) {
        let mut at = POINT::default();
        if unsafe { GetCursorPos(&raw mut at) }.is_err() {
            return;
        }
        let size = scale(&self.area, RING);
        let tapped = TAPPED.load(Ordering::SeqCst);
        let since = unsafe { GetTickCount() }.wrapping_sub(tapped);
        let spread = if tapped != 0 && since < TAP_MS {
            1.0 - since as f32 / TAP_MS as f32
        } else {
            0.0
        };
        let corner = (at.x - size / 2, at.y - size / 2);
        if spread == self.spread {
            let flags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE;
            let _ = unsafe { SetWindowPos(self.ring, None, corner.0, corner.1, 0, 0, flags) };
            return;
        }
        self.spread = spread;
        let unit = size as f32 / RING as f32;
        let (radius, half) = ((22.0 + 12.0 * spread) * unit, 1.75 * unit);
        paint(self.ring, GLOW, corner, (size, size), |x, y| {
            let middle = size as f32 / 2.0;
            let from = (x as f32 + 0.5 - middle).hypot(y as f32 + 0.5 - middle);
            let line = (half + 0.5 - (from - radius).abs()).clamp(0.0, 1.0);
            // A light around the ring, and a faint one inside it.
            let halo = 0.45 * (1.0 - ((from - radius).abs() / (8.0 * unit))).clamp(0.0, 1.0);
            let inside = if from < radius {
                0.14 + 0.2 * spread
            } else {
                0.0
            };
            line.max(halo).max(inside)
        });
        let _ = unsafe { ShowWindow(self.ring, SW_SHOWNOACTIVATE) };
    }

    /// Attached to the top of CloseCode's shrunk window, else at the top of the screen.
    fn place_banner(&self) {
        let (mut width, mut height) = (scale(&self.area, WIDTH), scale(&self.area, HEIGHT));
        let gap = scale(&self.area, GAP);
        let mut round = height;
        let mut above = HWND_TOPMOST;
        let window = self.aside.filter(|window| apps::aside(*window));
        let (left, top) = if let Some((window, place)) = window.and_then(|w| Some((w, visible(w)?)))
        {
            let top = place.top - height;
            width = place.right - place.left;
            height += gap;
            // Its bottom corners are cut off: only the top ones are round.
            round = height + gap;
            above = window;
            (place.left, top)
        } else {
            let middle = i32::midpoint(self.area.left, self.area.right);
            (middle - width / 2, self.area.top + gap * 2)
        };
        let mut now = RECT::default();
        let read = unsafe { GetWindowRect(self.banner, &raw mut now) }.is_ok();
        let wanted = RECT {
            left,
            top,
            right: left + width,
            bottom: top + height,
        };
        if read && now == wanted {
            return;
        }
        unsafe {
            let round = CreateRoundRectRgn(0, 0, width + 1, round + 1, gap * 2, gap * 2);
            SetWindowRgn(self.banner, Some(round), true);
            let flags = SWP_NOACTIVATE | SWP_SHOWWINDOW;
            let _ = SetWindowPos(self.banner, Some(above), left, top, width, height, flags);
            let _ = InvalidateRect(Some(self.banner), None, true);
        }
    }

    /// The dot before the banner's text, which a wave leaves again and again.
    fn place_status(&self) {
        let mut banner = RECT::default();
        if unsafe { GetWindowRect(self.banner, &raw mut banner) }.is_err() {
            return;
        }
        let size = scale(&self.area, STATUS_BOX);
        let unit = size as f32 / STATUS_BOX as f32;
        let dot = unsafe {
            let dc = GetDC(Some(self.banner));
            let dot = text_left(dc, &banner) - scale(&banner, DOT_GAP) - scale(&banner, DOT) / 2;
            ReleaseDC(Some(self.banner), dc);
            dot
        };
        let corner = (
            banner.left + dot - size / 2,
            banner.top + (scale(&self.area, HEIGHT) - size) / 2,
        );
        // The wave is gone for the last quarter, and slows down as it spreads.
        let phase = (unsafe { GetTickCount() } % WAVE_MS) as f32 / WAVE_MS as f32;
        let spread = 1.0 - (1.0 - (phase / 0.75).min(1.0)).powi(2);
        let radius = DOT as f32 / 2.0 * unit;
        paint(self.status, STATUS, corner, (size, size), |x, y| {
            let middle = size as f32 / 2.0;
            let from = (x as f32 + 0.5 - middle).hypot(y as f32 + 0.5 - middle);
            let disc = |radius: f32| (radius + 0.5 - from).clamp(0.0, 1.0);
            disc(radius).max(0.7 * (1.0 - spread) * disc(radius * (1.0 + 1.6 * spread)))
        });
        let _ = unsafe { ShowWindow(self.status, SW_SHOWNOACTIVATE) };
    }
}

/// What the user sees of a window: `GetWindowRect` counts the invisible borders it is resized by.
fn visible(window: HWND) -> Option<RECT> {
    let mut place = RECT::default();
    unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&raw mut place).cast(),
            size_of::<RECT>() as u32,
        )
    }
    .ok()
    .map(|()| place)
}

fn blending(light: u8) -> BLENDFUNCTION {
    BLENDFUNCTION {
        BlendOp: AC_SRC_OVER as u8,
        BlendFlags: 0,
        SourceConstantAlpha: light,
        AlphaFormat: AC_SRC_ALPHA as u8,
    }
}

/// How bright a painted window is as a whole.
fn blend(window: HWND, light: u8) {
    let blend = blending(light);
    let _ = unsafe {
        UpdateLayeredWindow(
            window,
            None,
            None,
            None,
            None,
            None,
            COLORREF(0),
            Some(&raw const blend),
            ULW_ALPHA,
        )
    };
}

/// Moves a window there and fills it with this color, as opaque at each point as `opacity` says, from 0 to 1.
fn paint(
    window: HWND,
    color: [f32; 3],
    (left, top): (i32, i32),
    (width, height): (i32, i32),
    opacity: impl Fn(i32, i32) -> f32,
) {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            // Negative: rows from the top.
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    unsafe {
        let memory = CreateCompatibleDC(None);
        let mut bits = std::ptr::null_mut();
        let made = CreateDIBSection(
            Some(memory),
            &raw const info,
            DIB_RGB_COLORS,
            &raw mut bits,
            None,
            0,
        );
        if let Ok(bitmap) = made {
            let count = (width * height) as usize;
            let pixels = std::slice::from_raw_parts_mut(bits.cast::<u32>(), count);
            for (index, pixel) in pixels.iter_mut().enumerate() {
                let alpha = opacity(index as i32 % width, index as i32 / width);
                // The colors have to be multiplied by the opacity beforehand.
                let [red, green, blue] = color.map(|part| (part * alpha) as u32);
                *pixel = ((alpha * 255.0) as u32) << 24 | red << 16 | green << 8 | blue;
            }
            let previous = SelectObject(memory, bitmap.into());
            let blend = blending(255);
            let _ = UpdateLayeredWindow(
                window,
                None,
                Some(&POINT { x: left, y: top }),
                Some(&SIZE {
                    cx: width,
                    cy: height,
                }),
                Some(memory),
                Some(&POINT::default()),
                COLORREF(0),
                Some(&raw const blend),
                ULW_ALPHA,
            );
            SelectObject(memory, previous);
            let _ = DeleteObject(bitmap.into());
        }
        let _ = DeleteDC(memory);
    }
}

/// The banner's font, for the screen it is on.
fn font(banner: &RECT) -> HFONT {
    unsafe {
        CreateFontW(
            -scale(banner, 15),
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
        )
    }
}

/// Where the text starts in the banner, for the dot and the text to be centered together.
fn text_left(dc: HDC, banner: &RECT) -> i32 {
    let text: Vec<u16> = label().encode_utf16().collect();
    let mut size = SIZE::default();
    unsafe {
        let font = font(banner);
        let previous = SelectObject(dc, font.into());
        let _ = GetTextExtentPoint32W(dc, &text, &raw mut size);
        SelectObject(dc, previous);
        let _ = DeleteObject(font.into());
    }
    let before = scale(banner, DOT + DOT_GAP);
    (banner.right - banner.left - before - size.cx) / 2 + before
}

/// The banner's text. The other windows are never asked to draw themselves.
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
        let mut banner = RECT::default();
        let _ = GetWindowRect(window, &raw mut banner);
        // Without what is behind CloseCode's window. Capitals sit a little low in a line of this font.
        let raised = scale(&banner, 1);
        let mut area = RECT {
            left: text_left(dc, &banner),
            top: -raised,
            right: banner.right - banner.left,
            bottom: scale(&banner, HEIGHT) - raised,
        };
        let font = font(&banner);
        let previous = SelectObject(dc, font.into());
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, COLORREF(0x00FF_FFFF));
        let mut text: Vec<u16> = label().encode_utf16().collect();
        DrawTextW(
            dc,
            &mut text,
            &raw mut area,
            DT_LEFT | DT_VCENTER | DT_SINGLELINE,
        );
        SelectObject(dc, previous);
        let _ = DeleteObject(font.into());
        let _ = EndPaint(window, &raw const paint);
    }
    LRESULT(0)
}
