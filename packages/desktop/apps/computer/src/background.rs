//! Acting in one application's window without the user's mouse, keyboard or focus (`--background`, see FORK.md).
//!
//! A click goes through UI Automation, which presses a control without a pointer, or is posted to the control under
//! the point. Neither works everywhere: drawing surfaces and games read the real mouse. The screenshot after an action
//! tells the agent when nothing changed, and it then has to ask the user for the mouse.
//!
//! Some applications come forward when a control is used this way. [`Seat`] puts the user's window back at once.

use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{BOOL, BSTR, Interface};

use crate::apps::{self, Access, Grants};
use crate::requests::{ELSEWHERE, Outcome, pause, running};
use crate::{display, input, keys, screen};

/// `PrintWindow`: what the window draws through the compositor too, which most applications now do.
const RENDER_FULL_CONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);
/// How long an application may take to come forward after an action.
const SETTLE: Duration = Duration::from_millis(400);
/// `UIA_E_TIMEOUT`: the control opened a dialog and only answers once it is closed.
const TIMED_OUT: i32 = 0x8013_1505_u32 as i32;

/// The window the agent works in, as of its latest screenshot.
struct Target {
    window: HWND,
    view: screen::View,
    /// What was clicked last, where text goes.
    field: Option<(IUIAutomationElement, HWND)>,
    pixels: Vec<u8>,
}

#[derive(Default)]
pub struct Session {
    target: Option<Target>,
    /// Windows found minimized, put back so at the end.
    raised: Vec<HWND>,
}

impl Drop for Session {
    fn drop(&mut self) {
        for window in &self.raised {
            let _ = unsafe { ShowWindow(*window, SW_SHOWMINNOACTIVE) };
        }
    }
}

pub fn handle(request: &Value, session: &mut Session) -> Outcome<Value> {
    running()?;
    let grants = Grants::read(&request["grants"]);
    let op = request["op"].as_str().unwrap_or_default();
    if op == "wait" {
        pause(request["ms"].as_u64().unwrap_or(1000).min(30_000))?;
        return Ok(json!({}));
    }
    screen::unlocked()?;
    if op == "screenshot" {
        return session.screenshot(&grants, request);
    }
    let target = session
        .target
        .as_mut()
        .filter(|target| unsafe { IsWindow(Some(target.window)) }.as_bool())
        .ok_or("Take a screenshot of the application first.")?;
    let app = apps::of(target.window).ok_or("Windows did not say which application this is.")?;
    if grants.of(&app.id) == Access::None {
        return Err(format!("The user has not approved {}.", app.name));
    }
    let number = |name: &str| {
        request[name]
            .as_f64()
            .ok_or_else(|| format!("{op} needs {name}"))
    };
    if op == "zoom" {
        let corner = |n: usize| {
            request["region"][n]
                .as_f64()
                .ok_or("region needs [x0, y0, x1, y1]")
        };
        let region = [corner(0)?, corner(1)?, corner(2)?, corner(3)?];
        return screen::crop(&target.pixels, &target.view, region);
    }
    if grants.of(&app.id) != Access::Full {
        return Err(format!(
            "{} is view-only: read it in screenshots, and use the browser, shell or file tools or ask the user for anything else.",
            app.name
        ));
    }
    if app.elevated {
        return Err(format!(
            "{} runs as administrator, so Windows ignores input from here. Ask the user to do this step.",
            app.name
        ));
    }
    if let (Some(keep), Some(display)) =
        (display::kept(&request["keep"]), display::of(target.window))
        && keep.area != display.area
    {
        return Err(ELSEWHERE.into());
    }
    // One that went back to sleep since the screenshot would ignore the action.
    if asleep(target.window) {
        wake(target.window, &app.id)?;
    }
    let seat = Seat::take(&app.id, Some(target.window))?;
    let text = || request["text"].as_str().ok_or(format!("{op} needs text"));
    let done = match op {
        "left_click" | "double_click" | "right_click" => {
            let at = target.view.to_screen(number("x")?, number("y")?)?;
            target.click(&app.id, at, op)
        }
        "left_click_drag" => {
            let from = target
                .view
                .to_screen(number("start_x")?, number("start_y")?)?;
            let to = target.view.to_screen(number("x")?, number("y")?)?;
            target.drag(&app.id, from, to)
        }
        "scroll" => {
            let at = target.view.to_screen(number("x")?, number("y")?)?;
            let ticks = request["amount"].as_i64().unwrap_or(3).clamp(1, 50) as i32;
            target.scroll(
                &app.id,
                at,
                request["direction"].as_str().unwrap_or("down"),
                ticks,
            )
        }
        "type" => target.type_text(&seat, text()?),
        "set_text" => {
            let at = target.view.to_screen(number("x")?, number("y")?)?;
            target.set_text(&app.id, at, text()?)
        }
        "key" => {
            let repeat = request["repeat"].as_u64().unwrap_or(1).clamp(1, 100);
            target.press(&seat, text()?, repeat)
        }
        other => Err(format!("{other} does not exist in the background")),
    };
    seat.keep()?;
    done.map(|()| json!({}))
}

/// The user's place: the window in front when an action starts.
struct Seat<'a> {
    front: HWND,
    app: &'a str,
    /// The user has the application itself in front: there is nothing to put back.
    theirs: bool,
    /// The window the agent works in, and the one right over it, to put it back under.
    place: Option<(HWND, HWND)>,
    /// Hides it until the seat is given back, so that coming forward doesn't show.
    _veil: Option<Veil>,
}

/// A window made invisible for the time of an action. It is one the user can't see anyway, under other windows.
struct Veil(HWND);

impl Veil {
    fn over(window: HWND) -> Option<Self> {
        let style = unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) };
        // One that is already see-through has an opacity of its own.
        if style & WS_EX_LAYERED.0 as isize != 0 || !covered(window) {
            return None;
        }
        unsafe {
            SetWindowLongPtrW(window, GWL_EXSTYLE, style | WS_EX_LAYERED.0 as isize);
            // Not 0, which `apps::windows` leaves out.
            let _ = SetLayeredWindowAttributes(window, COLORREF(0), 1, LWA_ALPHA);
        }
        Some(Self(window))
    }
}

impl Drop for Veil {
    fn drop(&mut self) {
        unsafe {
            let _ = SetLayeredWindowAttributes(self.0, COLORREF(0), 255, LWA_ALPHA);
            let style = GetWindowLongPtrW(self.0, GWL_EXSTYLE);
            SetWindowLongPtrW(self.0, GWL_EXSTYLE, style & !(WS_EX_LAYERED.0 as isize));
        }
    }
}

/// Whether other windows hide all of this one, looked at in points spread over it.
fn covered(window: HWND) -> bool {
    const STEPS: i32 = 12;
    let mut area = RECT::default();
    if unsafe { GetWindowRect(window, &raw mut area) }.is_err() {
        return false;
    }
    let (w, h) = (area.right - area.left, area.bottom - area.top);
    (0..=STEPS).all(|row| {
        (0..=STEPS).all(|column| {
            // Inside the invisible border Windows keeps around a window to resize it.
            let point = POINT {
                x: area.left + 10 + (w - 20) * column / STEPS,
                y: area.top + 10 + (h - 20) * row / STEPS,
            };
            unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) != window }
        })
    })
}

impl<'a> Seat<'a> {
    fn take(app: &'a str, window: Option<HWND>) -> Outcome<Self> {
        let front = unsafe { GetForegroundWindow() };
        let theirs = apps::of(front).is_some_and(|other| other.id == app);
        if theirs {
            // They may be typing in this very window.
            input::yield_to_user()?;
        } else {
            input::lull()?;
        }
        // Forgets the clicks made so far, see `switched`.
        switched();
        let place = window.and_then(|window| {
            let over = unsafe { GetWindow(window, GW_HWNDPREV) }.ok()?;
            Some((window, over))
        });
        Ok(Self {
            front,
            app,
            theirs,
            place,
            _veil: window.filter(|_| !theirs).and_then(Veil::over),
        })
    }

    /// Watches for the application coming forward, and puts the user's window back unless they switched themselves.
    fn keep(&self) -> Outcome<()> {
        self.keep_until(Instant::now() + SETTLE)
    }

    fn keep_until(&self, end: Instant) -> Outcome<()> {
        if self.theirs || self.front.is_invalid() {
            return pause(SETTLE.as_millis() as u64);
        }
        while Instant::now() < end {
            let now = unsafe { GetForegroundWindow() };
            if now != self.front && apps::of(now).is_some_and(|app| app.id == self.app) {
                if switched() {
                    return Ok(());
                }
                self.restore();
            }
            std::thread::sleep(Duration::from_millis(4));
        }
        running()
    }
}

impl Seat<'_> {
    fn restore(&self) {
        bring(self.front);
        // Chromium looks at what covers it when the window in front changes, not when its own goes back down: it goes on
        // drawing if it is still up at that time.
        std::thread::sleep(Duration::from_millis(40));
        if let Some((window, over)) = self.place {
            lower(window, over);
        }
    }
}

/// Puts a window under another without activating either.
fn lower(window: HWND, under: HWND) {
    let _ = unsafe {
        SetWindowPos(
            window,
            Some(under),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
    };
}

/// Whether the user clicked or used Alt or Windows since the last call: how they change windows themselves.
fn switched() -> bool {
    // Every key is read, since reading one is what forgets it.
    [VK_LBUTTON, VK_MENU, VK_LWIN, VK_RWIN]
        .iter()
        .filter(|key| unsafe { GetAsyncKeyState(i32::from(key.0)) } != 0)
        .count()
        > 0
}

fn bring(window: HWND) {
    let change = || unsafe {
        let front = GetWindowThreadProcessId(GetForegroundWindow(), None);
        let own = GetCurrentThreadId();
        let attached = front != 0 && AttachThreadInput(own, front, true).as_bool();
        let _ = SetForegroundWindow(window);
        if attached {
            let _ = AttachThreadInput(own, front, false);
        }
        GetForegroundWindow() == window
    };
    if !change() {
        // Windows refuses it from a process that didn't send the last input.
        input::nudge();
        change();
    }
}

impl Session {
    fn screenshot(&mut self, grants: &Grants, request: &Value) -> Outcome<Value> {
        let id = match (request["app"].as_str(), &self.target) {
            (Some(id), _) => id.to_owned(),
            (None, Some(target)) => apps::of(target.window)
                .map(|app| app.id)
                .ok_or("The window is closed. Name the application to look at.")?,
            (None, None) => return Err("Name the application to look at.".into()),
        };
        if grants.of(&id) == Access::None {
            return Err("The user has not approved this application.".into());
        }
        let (window, titles) = self.window(&id, request)?;
        if unsafe { IsHungAppWindow(window) }.as_bool() {
            return Err("The application does not respond. Wait and try again.".into());
        }
        if unsafe { IsIconic(window) }.as_bool() {
            let seat = Seat::take(&id, None)?;
            let _ = unsafe { ShowWindow(window, SW_SHOWNOACTIVATE) };
            lower(window, HWND_BOTTOM);
            seat.keep()?;
            lower(window, HWND_BOTTOM);
            // It draws again only once shown.
            pause(500)?;
            self.raised.push(window);
        }
        let keep = display::kept(&request["keep"]);
        let away = |to: &display::Display| {
            display::of(window).is_some_and(|display| display.area != to.area)
        };
        if let Some(display) = keep.filter(away) {
            let seat = Seat::take(&id, Some(window))?;
            display::bring(window, &display);
            seat.keep()?;
        }
        let mut area = RECT::default();
        unsafe { GetWindowRect(window, &raw mut area) }.map_err(|_| "The window is closed.")?;
        if asleep(window) {
            wake(window, &id)?;
        }
        let pixels = draw(&id, window, &area)?;
        let (mut shot, view) = screen::picture(&pixels, area)?;
        let previous = self.target.take().filter(|target| target.window == window);
        shot["changed"] = json!(
            previous
                .as_ref()
                .is_none_or(|target| target.pixels != pixels)
        );
        shot["title"] = json!(title(window));
        shot["windows"] = json!(titles);
        self.target = Some(Target {
            window,
            view,
            field: previous.and_then(|target| target.field),
            pixels,
        });
        Ok(shot)
    }

    /// The window to work in: the one named, else the same as before or the dialog it opened, else the first.
    fn window(&self, id: &str, request: &Value) -> Outcome<(HWND, Vec<String>)> {
        let mut windows = apps::windows_of(id);
        if windows.is_empty() {
            let front = Seat::take(id, None)?;
            apps::launch(request["launch"].as_str())?;
            for _ in 0..40 {
                front.keep_until(Instant::now() + Duration::from_millis(250))?;
                windows = apps::windows_of(id);
                if !windows.is_empty() {
                    // It comes forward some time after its window exists.
                    front.keep_until(Instant::now() + Duration::from_millis(2_000))?;
                    windows = apps::windows_of(id);
                    if !front.theirs {
                        windows
                            .iter()
                            .rev()
                            .for_each(|window| lower(*window, HWND_BOTTOM));
                    }
                    break;
                }
            }
        }
        let titles = windows.iter().map(|window| title(*window)).collect();
        if let Some(wanted) = request["window"].as_str() {
            let found = windows.iter().find(|window| {
                title(**window)
                    .to_lowercase()
                    .contains(&wanted.to_lowercase())
            });
            return found.map(|window| (*window, titles)).ok_or_else(|| {
                format!("No window of this application has \"{wanted}\" in its title.")
            });
        }
        let same = self.target.as_ref().map(|target| target.window);
        let dialog = same.and_then(|same| {
            windows.iter().find(|window| {
                unsafe { GetWindow(**window, GW_OWNER) }.is_ok_and(|owner| owner == same)
            })
        });
        dialog
            .or_else(|| windows.iter().find(|window| Some(**window) == same))
            .or_else(|| windows.first())
            .map(|window| (*window, titles))
            .ok_or_else(|| "No window of this application appeared. Wait and try again.".into())
    }
}

/// Chromium, in browsers and Electron applications, stops drawing a window that others cover entirely, and takes away
/// the part of it that gets the input.
fn asleep(window: HWND) -> bool {
    unsafe extern "system" fn drawn(child: HWND, found: LPARAM) -> BOOL {
        if page(child) && unsafe { IsWindowVisible(child) }.as_bool() {
            unsafe { *(found.0 as *mut bool) = true };
            return BOOL::from(false);
        }
        BOOL::from(true)
    }
    if !chromium(window) {
        return false;
    }
    let mut found = false;
    let _ = unsafe { EnumChildWindows(Some(window), Some(drawn), LPARAM(&raw mut found as isize)) };
    !found
}

/// Only coming in front makes it draw again, so it does for an instant, invisible.
fn wake(window: HWND, id: &str) -> Outcome<()> {
    let seat = Seat::take(id, Some(window))?;
    if seat.theirs || seat.front.is_invalid() {
        return Ok(());
    }
    bring(window);
    for _ in 0..25 {
        if !asleep(window) {
            break;
        }
        std::thread::sleep(Duration::from_millis(4));
    }
    seat.restore();
    seat.keep()
}

fn title(window: HWND) -> String {
    let mut buffer = [0u16; 256];
    let length = unsafe { GetWindowTextW(window, &mut buffer) };
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}

fn class(window: HWND) -> String {
    let mut buffer = [0u16; 128];
    let length = unsafe { GetClassNameW(window, &mut buffer) };
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}

/// The application's menus and tooltips over `window`, front to back: they are windows of their own, without a title.
fn popups(id: &str, window: HWND) -> Vec<(HWND, RECT)> {
    apps::windows()
        .into_iter()
        .take_while(|(other, _)| *other != window)
        .filter(|(other, _)| title(*other).is_empty() && class(*other) != "Shell_TrayWnd")
        .filter(|(other, _)| apps::of(*other).is_some_and(|app| app.id == id))
        .collect()
}

/// What a window and the menus over it show, even under other windows, 32 bits a pixel.
fn draw(id: &str, window: HWND, area: &RECT) -> Outcome<Vec<u8>> {
    let (w, h) = (area.right - area.left, area.bottom - area.top);
    if w <= 0 || h <= 0 {
        return Err("The window has no size.".into());
    }
    let mut layers = popups(id, window);
    layers.push((window, *area));
    unsafe {
        let display = GetDC(None);
        let canvas = Canvas::new(display, w, h);
        let drawn = canvas.as_ref().map_err(Clone::clone).and_then(|canvas| {
            // Back to front.
            for (layer, _) in layers.iter().rev() {
                let mut place = RECT::default();
                let _ = GetWindowRect(*layer, &raw mut place);
                let (lw, lh) = (place.right - place.left, place.bottom - place.top);
                if lw <= 0 || lh <= 0 {
                    continue;
                }
                let part = Canvas::new(display, lw, lh)?;
                if !PrintWindow(*layer, part.dc, RENDER_FULL_CONTENT).as_bool() {
                    if *layer == window {
                        return Err(
                            "The application did not let its window be captured.".to_owned()
                        );
                    }
                    continue;
                }
                let _ = BitBlt(
                    canvas.dc,
                    place.left - area.left,
                    place.top - area.top,
                    lw,
                    lh,
                    Some(part.dc),
                    0,
                    0,
                    SRCCOPY,
                );
            }
            let _ = GdiFlush();
            Ok(std::slice::from_raw_parts(canvas.bits, (w * h * 4) as usize).to_vec())
        });
        drop(canvas);
        ReleaseDC(None, display);
        drawn
    }
}

/// A bitmap in memory whose pixels can be read.
struct Canvas {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *const u8,
}

impl Canvas {
    fn new(display: HDC, w: i32, h: i32) -> Outcome<Self> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                // Negative: rows from the top.
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                ..Default::default()
            },
            ..Default::default()
        };
        unsafe {
            let dc = CreateCompatibleDC(Some(display));
            let mut bits = std::ptr::null_mut();
            match CreateDIBSection(
                Some(dc),
                &raw const info,
                DIB_RGB_COLORS,
                &raw mut bits,
                None,
                0,
            ) {
                Ok(bitmap) => Ok(Self {
                    dc,
                    bitmap,
                    previous: SelectObject(dc, bitmap.into()),
                    bits: bits.cast(),
                }),
                Err(error) => {
                    let _ = DeleteDC(dc);
                    Err(format!("cannot capture the window: {error}"))
                }
            }
        }
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.dc);
        }
    }
}

/// A control under a point, with what it can do.
struct Control {
    element: IUIAutomationElement,
    area: RECT,
    invoke: bool,
    select: bool,
    toggle: bool,
    expand: bool,
    value: bool,
    scroll: bool,
}

/// The enabled controls of `window` that hold the point, the innermost first. Windows' own search by point reads the
/// screen, where another application can be in front.
fn controls(window: HWND, (x, y): (i32, i32)) -> windows::core::Result<Vec<Control>> {
    unsafe {
        let automation: IUIAutomation2 =
            CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        automation.SetConnectionTimeout(3_000)?;
        automation.SetTransactionTimeout(4_000)?;
        // Read at once with the tree: asking each control apart takes seconds in a web page.
        let cache = automation.CreateCacheRequest()?;
        for property in [
            UIA_BoundingRectanglePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_IsInvokePatternAvailablePropertyId,
            UIA_IsSelectionItemPatternAvailablePropertyId,
            UIA_IsTogglePatternAvailablePropertyId,
            UIA_IsExpandCollapsePatternAvailablePropertyId,
            UIA_IsValuePatternAvailablePropertyId,
            UIA_IsScrollPatternAvailablePropertyId,
        ] {
            cache.AddProperty(property)?;
        }
        let all = automation.CreateTrueCondition()?;
        let found = automation.ElementFromHandle(window)?.FindAllBuildCache(
            TreeScope_Subtree,
            &all,
            &cache,
        )?;
        let mut held = Vec::new();
        for index in 0..found.Length()? {
            let element = found.GetElement(index)?;
            let area = element.CachedBoundingRectangle()?;
            let holds =
                (area.left..area.right).contains(&x) && (area.top..area.bottom).contains(&y);
            if !holds || !element.CachedIsEnabled()?.as_bool() {
                continue;
            }
            let can = |property| {
                element
                    .GetCachedPropertyValue(property)
                    .is_ok_and(|value| bool::try_from(&value).unwrap_or(false))
            };
            held.push(Control {
                invoke: can(UIA_IsInvokePatternAvailablePropertyId),
                select: can(UIA_IsSelectionItemPatternAvailablePropertyId),
                toggle: can(UIA_IsTogglePatternAvailablePropertyId),
                expand: can(UIA_IsExpandCollapsePatternAvailablePropertyId),
                value: can(UIA_IsValuePatternAvailablePropertyId),
                scroll: can(UIA_IsScrollPatternAvailablePropertyId),
                element,
                area,
            });
        }
        // Of two the same size, the later one is inside or over the other.
        held.reverse();
        held.sort_by_key(|control| {
            i64::from(control.area.right - control.area.left)
                * i64::from(control.area.bottom - control.area.top)
        });
        Ok(held)
    }
}

/// Whether the control took it. One that opened a dialog only answers once that is closed.
fn took(result: windows::core::Result<()>) -> bool {
    result.map_or_else(|error| error.code().0 == TIMED_OUT, |()| true)
}

impl Control {
    fn invoke(&self) -> bool {
        self.invoke
            && unsafe {
                self.element
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    .is_ok_and(|pattern| took(pattern.Invoke()))
            }
    }

    fn select(&self) -> bool {
        self.select
            && unsafe {
                self.element
                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    )
                    .is_ok_and(|pattern| took(pattern.Select()))
            }
    }

    fn toggle(&self) -> bool {
        self.toggle
            && unsafe {
                self.element
                    .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                    .is_ok_and(|pattern| took(pattern.Toggle()))
            }
    }

    fn expand(&self) -> bool {
        self.expand
            && unsafe {
                self.element
                    .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                        UIA_ExpandCollapsePatternId,
                    )
                    .is_ok_and(|pattern| {
                        let open = pattern.CurrentExpandCollapseState()
                            == Ok(ExpandCollapseState_Expanded);
                        took(if open {
                            pattern.Collapse()
                        } else {
                            pattern.Expand()
                        })
                    })
            }
    }

    fn password(&self) -> bool {
        // One that doesn't say is taken for one.
        unsafe { self.element.CurrentIsPassword() }.map_or(true, |password| password.as_bool())
    }
}

/// The application's window at a point: a menu open over it, else the window itself.
fn at(id: &str, window: HWND, (x, y): (i32, i32)) -> HWND {
    popups(id, window)
        .into_iter()
        .find(|(_, area)| {
            (area.left..area.right).contains(&x) && (area.top..area.bottom).contains(&y)
        })
        .map_or(window, |(popup, _)| popup)
}

fn local(window: HWND, (x, y): (i32, i32)) -> POINT {
    let mut point = POINT { x, y };
    let _ = unsafe { ScreenToClient(window, &raw mut point) };
    point
}

/// The innermost child window at a point, which reads the mouse and keyboard there.
fn innermost(window: HWND, place: (i32, i32)) -> HWND {
    let mut current = window;
    loop {
        let child = unsafe {
            ChildWindowFromPointEx(
                current,
                local(current, place),
                CWP_SKIPINVISIBLE | CWP_SKIPDISABLED,
            )
        };
        if child.is_invalid() || child == current {
            return current;
        }
        current = child;
    }
}

fn post(window: HWND, message: u32, wparam: usize, lparam: isize) -> Outcome<()> {
    unsafe { PostMessageW(Some(window), message, WPARAM(wparam), LPARAM(lparam)) }
        .map_err(|_| "The application did not take the input.".into())
}

fn packed(point: POINT) -> isize {
    ((point.y & 0xFFFF) << 16 | (point.x & 0xFFFF)) as isize
}

/// The window of a browser or an Electron application.
fn chromium(window: HWND) -> bool {
    class(window).starts_with("Chrome_WidgetWin_")
}

/// A page drawn by Chromium, in a browser or an Electron application: it takes posted input as it is.
fn page(window: HWND) -> bool {
    class(window) == "Chrome_RenderWidgetHostHWND"
}

/// Windows that insert the characters posted to them.
fn takes_text(window: HWND) -> bool {
    let class = class(window).to_lowercase();
    page(window) || class.contains("edit") || class.contains("scintilla")
}

const LEFT_HELD: usize = 1;
const RIGHT_HELD: usize = 2;

impl Target {
    fn click(&mut self, id: &str, place: (i32, i32), kind: &str) -> Outcome<()> {
        let root = at(id, self.window, place);
        let inner = innermost(root, place);
        let found = controls(root, place).unwrap_or_default();
        self.field = found
            .iter()
            .find(|control| control.value)
            .map(|control| (control.element.clone(), inner));
        if kind != "right_click" && !page(inner) {
            // Under a double click a list item opens, under a click it is only selected.
            let pressed = found.iter().any(|control| {
                if kind == "double_click" {
                    control.invoke()
                } else if control.value && !control.expand && takes_text(inner) {
                    // A text field: the posted click also puts the caret there.
                    false
                } else {
                    control.select() || control.toggle() || control.invoke() || control.expand()
                }
            });
            if pressed {
                return Ok(());
            }
        }
        let spot = packed(local(inner, place));
        post(inner, WM_MOUSEMOVE, 0, spot)?;
        if kind == "right_click" {
            post(inner, WM_RBUTTONDOWN, RIGHT_HELD, spot)?;
            return post(inner, WM_RBUTTONUP, 0, spot);
        }
        post(inner, WM_LBUTTONDOWN, LEFT_HELD, spot)?;
        post(inner, WM_LBUTTONUP, 0, spot)?;
        if kind == "double_click" {
            post(inner, WM_LBUTTONDBLCLK, LEFT_HELD, spot)?;
            post(inner, WM_LBUTTONUP, 0, spot)?;
        }
        if self.field.is_none() && takes_text(inner) {
            self.field = found
                .first()
                .map(|control| (control.element.clone(), inner));
        }
        Ok(())
    }

    fn drag(&self, id: &str, from: (i32, i32), to: (i32, i32)) -> Outcome<()> {
        let inner = innermost(at(id, self.window, from), from);
        post(inner, WM_MOUSEMOVE, 0, packed(local(inner, from)))?;
        post(inner, WM_LBUTTONDOWN, LEFT_HELD, packed(local(inner, from)))?;
        let steps = 20;
        let moved = (1..=steps).try_for_each(|step| {
            pause(12)?;
            let place = (
                from.0 + (to.0 - from.0) * step / steps,
                from.1 + (to.1 - from.1) * step / steps,
            );
            post(inner, WM_MOUSEMOVE, LEFT_HELD, packed(local(inner, place)))
        });
        // The button always comes back up, over the start when the drag was stopped.
        let end = if moved.is_ok() { to } else { from };
        post(inner, WM_LBUTTONUP, 0, packed(local(inner, end)))?;
        moved
    }

    fn scroll(&self, id: &str, place: (i32, i32), direction: &str, ticks: i32) -> Outcome<()> {
        let root = at(id, self.window, place);
        let inner = innermost(root, place);
        let (down, across) = match direction {
            "up" => (-1, false),
            "down" => (1, false),
            "left" => (-1, true),
            "right" => (1, true),
            other => {
                return Err(format!(
                    "unknown direction {other}: use up, down, left or right"
                ));
            }
        };
        if !page(inner) {
            let amount = if down > 0 {
                ScrollAmount_SmallIncrement
            } else {
                ScrollAmount_SmallDecrement
            };
            let (horizontal, vertical) = if across {
                (amount, ScrollAmount_NoAmount)
            } else {
                (ScrollAmount_NoAmount, amount)
            };
            let scrolled = controls(root, place)
                .unwrap_or_default()
                .iter()
                .filter(|control| control.scroll)
                .any(|control| unsafe {
                    control
                        .element
                        .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
                        .is_ok_and(|pattern| {
                            // A wheel click is three lines.
                            (0..ticks * 3).all(|_| pattern.Scroll(horizontal, vertical).is_ok())
                        })
                });
            if scrolled {
                return Ok(());
            }
        }
        // The wheel's point is the screen's, unlike the buttons'.
        let spot = packed(POINT {
            x: place.0,
            y: place.1,
        });
        let (message, step) = if across {
            (WM_MOUSEHWHEEL, 120 * down)
        } else {
            (WM_MOUSEWHEEL, -120 * down)
        };
        for _ in 0..ticks {
            post(inner, message, ((step as u32) << 16) as usize, spot)?;
            pause(15)?;
        }
        Ok(())
    }

    /// The field clicked last, never one for a password.
    fn field(&self) -> Outcome<(Control, HWND)> {
        let (element, window) = self
            .field
            .clone()
            .ok_or("Click the text field first, or use set_text with its coordinate.")?;
        let control = Control {
            element,
            area: RECT::default(),
            invoke: false,
            select: false,
            toggle: false,
            expand: false,
            value: true,
            scroll: false,
        };
        if control.password() {
            return Err("This is a password field. Ask the user to fill it in.".into());
        }
        Ok((control, window))
    }

    /// Runs `keys` where Chromium reads them: it drops the ones it gets while its window isn't the active one. It becomes
    /// that for the time they take, hidden by the seat's veil, and the seat then puts the user's window back.
    fn active(&self, seat: &Seat, keys: impl FnOnce() -> Outcome<()>) -> Outcome<()> {
        if !chromium(self.window) || seat.front == self.window {
            return keys();
        }
        bring(self.window);
        std::thread::sleep(Duration::from_millis(40));
        let done = keys();
        // They are read after they are posted.
        std::thread::sleep(Duration::from_millis(60));
        if seat.theirs {
            // The application's other window, which the seat leaves alone.
            bring(seat.front);
        }
        done
    }

    fn type_text(&self, seat: &Seat, text: &str) -> Outcome<()> {
        let (control, window) = self.field()?;
        if takes_text(window) {
            return self.active(seat, || {
                for unit in text.replace("\r\n", "\n").encode_utf16() {
                    running()?;
                    if unit == u16::from(b'\n') {
                        // Some editors only read the key.
                        tap(self.keyboard(window), VK_RETURN)?;
                        continue;
                    }
                    post(window, WM_CHAR, usize::from(unit), 1)?;
                }
                Ok(())
            });
        }
        let current = value(&control.element)
            .and_then(|pattern| unsafe { pattern.CurrentValue() }.ok())
            .map(|value| value.to_string())
            .unwrap_or_default();
        set(&control.element, &format!("{current}{text}"))
    }

    fn set_text(&mut self, id: &str, place: (i32, i32), text: &str) -> Outcome<()> {
        let root = at(id, self.window, place);
        let found = controls(root, place)
            .map_err(|_| "The application does not describe its controls.")?
            .into_iter()
            .find(|control| control.value)
            .ok_or("There is no text field there.")?;
        self.field = Some((found.element, innermost(root, place)));
        let (control, _) = self.field()?;
        set(&control.element, text)
    }

    fn press(&self, seat: &Seat, text: &str, repeat: u64) -> Outcome<()> {
        let combination = keys::combination(text)?;
        let [key] = combination.as_slice() else {
            return Err("Only single keys work in the background: a combination needs the real keyboard. Use a button or menu instead, or ask for the mouse.".into());
        };
        let window = match &self.field {
            Some((_, window)) if unsafe { IsWindow(Some(*window)) }.as_bool() => *window,
            _ => self.window,
        };
        self.active(seat, || {
            for _ in 0..repeat {
                running()?;
                tap(self.keyboard(window), key.0)?;
                pause(10)?;
            }
            Ok(())
        })
    }

    /// The window that reads the keys, apart from characters: a browser's own, not the part that holds the page.
    fn keyboard(&self, field: HWND) -> HWND {
        if chromium(self.window) {
            self.window
        } else {
            field
        }
    }
}

/// Presses a key in a window, which turns it into a character itself.
fn tap(window: HWND, key: VIRTUAL_KEY) -> Outcome<()> {
    let code = usize::from(key.0);
    let scan = unsafe { MapVirtualKeyW(u32::from(key.0), MAPVK_VK_TO_VSC) };
    post(window, WM_KEYDOWN, code, (scan << 16 | 1) as isize)?;
    post(
        window,
        WM_KEYUP,
        code,
        (scan << 16 | 0xC000_0001) as i32 as isize,
    )
}

fn value(element: &IUIAutomationElement) -> Option<IUIAutomationValuePattern> {
    let pattern = unsafe { element.GetCurrentPattern(UIA_ValuePatternId) }.ok()?;
    pattern.cast().ok()
}

fn set(element: &IUIAutomationElement, text: &str) -> Outcome<()> {
    let pattern = value(element).ok_or("This field cannot be filled in the background.")?;
    if unsafe { pattern.CurrentIsReadOnly() }.is_ok_and(|only| only.as_bool()) {
        return Err("This field is read-only.".into());
    }
    if took(unsafe { pattern.SetValue(&BSTR::from(text)) }) {
        return Ok(());
    }
    Err("The application did not take the text.".into())
}
