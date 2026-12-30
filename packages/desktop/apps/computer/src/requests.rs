//! The requests of the server: one JSON object a line, answered in order.

use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Receiver;
use std::time::Duration;

use serde_json::{Value, json};
use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError};
use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};
use windows::Win32::System::Threading::{CreateMutexW, WaitForSingleObject};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
use windows::core::w;

use crate::apps::{self, Access, Grants};
use crate::display::{self, Display};
use crate::{background, input, notice, screen};

/// Set once the user pressed Escape: nothing more is sent to the computer.
pub static STOPPED: AtomicBool = AtomicBool::new(false);

pub type Outcome<T> = Result<T, String>;

pub fn serve() {
    // Coordinates are physical pixels on every screen.
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    if std::env::args().nth(1).as_deref() == Some("--apps") {
        let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        write(&json!({ "open": apps::open(), "installed": apps::installed() }));
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--displays") {
        write(&display::list());
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--background") {
        let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        let lines = lines();
        write(&json!({ "event": "ready" }));
        let mut session = background::Session::default();
        answer(lines, |request| background::handle(request, &mut session));
        drop(session);
        return;
    }
    // Two agents moving one mouse would click in each other's windows. Windows releases the mutex with the process.
    let lock = unsafe { CreateMutexW(None, false, w!("Local\\CloseCodeComputer")) };
    if lock.is_err() || unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        write(&json!({ "event": "busy" }));
        std::process::exit(3);
    }
    // The app gives its window its size back once this is released, which Windows does however the process ends.
    if let Ok(shown) = unsafe { CreateMutexW(None, false, w!("Local\\CloseCodeComputerShown")) } {
        unsafe { WaitForSingleObject(shown, 500) };
    }
    let lines = lines();
    std::thread::spawn(move || {
        let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        notice::shrink();
        write(&json!({ "event": "ready" }));
        let mut view = None;
        answer(lines, |request| handle(request, &mut view));
        std::process::exit(0);
    });
    // The keyboard hook and what shows the user that the agent has the mouse live on this thread, which must keep taking messages.
    notice::run();
}

/// Read apart from the actions, so that the server closing this ends a long one halfway, its button and keys released.
fn lines() -> Receiver<String> {
    let (sender, lines) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if sender.send(line).is_err() {
                break;
            }
        }
        STOPPED.store(true, Ordering::SeqCst);
    });
    lines
}

fn answer(lines: Receiver<String>, mut handle: impl FnMut(&Value) -> Outcome<Value>) {
    for line in lines {
        let Ok(request) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        write(&match handle(&request) {
            Ok(ok) => json!({ "id": request["id"], "ok": ok }),
            Err(error) => json!({ "id": request["id"], "error": error }),
        });
    }
}

pub fn write(value: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}").and_then(|()| out.flush());
}

pub fn running() -> Outcome<()> {
    if STOPPED.load(Ordering::SeqCst) {
        Err("The user pressed Escape to stop computer use.".into())
    } else {
        Ok(())
    }
}

fn handle(request: &Value, view: &mut Option<screen::View>) -> Outcome<Value> {
    running()?;
    let grants = Grants::read(&request["grants"]);
    let op = request["op"].as_str().unwrap_or_default();
    match op {
        "wait" => {
            pause(request["ms"].as_u64().unwrap_or(1000).min(30_000))?;
            return Ok(json!({}));
        }
        _ => {}
    }
    screen::unlocked()?;
    let keep = display::kept(&request["keep"]);
    let keep = keep.as_ref();
    keep.into_iter().for_each(notice::follow);
    match op {
        "screenshot" => {
            let (shot, next) = screen::capture(&grants, request["display"].as_u64(), keep)?;
            *view = Some(next);
            return Ok(shot);
        }
        "zoom" => {
            let view = seen(view, keep)?;
            let corner = |n: usize| {
                request["region"][n]
                    .as_f64()
                    .ok_or("region needs [x0, y0, x1, y1]")
            };
            return screen::zoom(
                &grants,
                view,
                [corner(0)?, corner(1)?, corner(2)?, corner(3)?],
            );
        }
        "open_app" => {
            let id = request["app"].as_str().ok_or("open_app needs an app")?;
            if grants.of(id) == Access::None {
                return Err("The user has not approved this application.".into());
            }
            return apps::bring_forward(id, request["launch"].as_str(), keep);
        }
        _ => {}
    }
    input::yield_to_user()?;
    let place = |x: &str, y: &str| -> Outcome<(i32, i32)> {
        let read = |name: &str| {
            request[name]
                .as_f64()
                .ok_or_else(|| format!("{op} needs {name}"))
        };
        seen(view, keep)?.to_screen(read(x)?, read(y)?)
    };
    let point = || {
        let at = place("x", "y")?;
        notice::clear(&[at], keep).map(|()| at)
    };
    let modifiers = request["modifiers"].as_str().unwrap_or_default();
    if let ("type" | "key", Some(display)) = (op, keep) {
        let front = display::of(unsafe { GetForegroundWindow() });
        if front.is_some_and(|front| front.area != display.area) {
            return Err(ELSEWHERE.into());
        }
    }
    match op {
        "mouse_move" => input::move_to(&grants, point()?)?,
        "left_click" | "right_click" | "middle_click" | "double_click" | "triple_click" => {
            input::click(&grants, point()?, op, modifiers)?;
        }
        "left_click_drag" => {
            let (from, to) = (place("start_x", "start_y")?, place("x", "y")?);
            notice::clear(&[from, to], keep)?;
            input::drag(&grants, from, to)?;
        }
        "scroll" => {
            let ticks = request["amount"].as_i64().unwrap_or(3).clamp(1, 50) as i32;
            input::scroll(
                &grants,
                point()?,
                request["direction"].as_str().unwrap_or("down"),
                ticks,
            )?;
        }
        "type" => input::type_text(&grants, request["text"].as_str().ok_or("type needs text")?)?,
        "key" => {
            let repeat = request["repeat"].as_u64().unwrap_or(1).clamp(1, 100);
            input::press(
                &grants,
                request["text"].as_str().ok_or("key needs text")?,
                repeat,
            )?;
        }
        other => return Err(format!("unknown action {other}")),
    }
    Ok(json!({}))
}

fn seen<'a>(view: &'a Option<screen::View>, keep: Option<&Display>) -> Outcome<&'a screen::View> {
    let view = view
        .as_ref()
        .ok_or("Take a screenshot first: coordinates are read in the latest one.")?;
    if keep.is_some_and(|display| !view.shows(display)) {
        return Err(ELSEWHERE.into());
    }
    Ok(view)
}

/// The user moved CloseCode or a window, or chose another screen, since the last screenshot.
pub const ELSEWHERE: &str = "This is no longer on the screen the user keeps you on. Take a new screenshot, which brings the application there.";

/// Sleeps unless the user stops the agent.
pub fn pause(ms: u64) -> Outcome<()> {
    let mut left = ms;
    while left > 0 {
        running()?;
        let step = left.min(50);
        std::thread::sleep(Duration::from_millis(step));
        left -= step;
    }
    running()
}
