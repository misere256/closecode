//! Mouse and keyboard, each action checked against what the user allowed right before it is sent.

use std::sync::atomic::{AtomicU32, Ordering};

use windows::Win32::Foundation::POINT;
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GetAncestor, GetForegroundWindow, GetSystemMetrics, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SetCursorPos, WindowFromPoint,
};

use crate::apps::{self, Access, App, Grants};
use crate::requests::{Outcome, pause, running};
use crate::{keys, notice};

/// When this process last sent input, to tell the user's own from it.
static SENT: AtomicU32 = AtomicU32::new(0);
/// How long the user's mouse and keyboard must be still before the agent goes on.
const QUIET_MS: u32 = 1_000;
/// A pause between two words, in which the window in front can change for an instant.
const LULL_MS: u32 = 350;

/// Waits while the user is using the mouse or keyboard, so the two never fight over them.
pub fn yield_to_user() -> Outcome<()> {
    for _ in 0..150 {
        let mut last = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        let read = unsafe { GetLastInputInfo(&raw mut last) }.as_bool();
        let own = last.dwTime.wrapping_sub(SENT.load(Ordering::SeqCst)) as i32 <= 30;
        if !read || own || unsafe { GetTickCount() }.wrapping_sub(last.dwTime) >= QUIET_MS {
            return running();
        }
        pause(100)?;
    }
    Err("The user is using the mouse or keyboard. Wait for them to finish, or ask them.".into())
}

/// Waits a moment for a pause in the user's typing: a key pressed while another window is in front is lost to them.
pub fn lull() -> Outcome<()> {
    for _ in 0..60 {
        let mut last = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        let read = unsafe { GetLastInputInfo(&raw mut last) }.as_bool();
        if !read || unsafe { GetTickCount() }.wrapping_sub(last.dwTime) >= LULL_MS {
            break;
        }
        pause(50)?;
    }
    running()
}

fn send(inputs: &[INPUT]) -> Outcome<()> {
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    SENT.store(unsafe { GetTickCount() }, Ordering::SeqCst);
    if sent as usize == inputs.len() {
        Ok(())
    } else {
        Err("Windows blocked the input.".into())
    }
}

fn need(grants: &Grants, app: Option<App>, access: Access, doing: &str) -> Outcome<()> {
    let app = app.ok_or("Windows did not say which application this is.")?;
    let granted = grants.of(&app.id);
    if granted == Access::None {
        return Err(format!(
            "{} is {doing}, and the user has not approved it. Request access, or use open_app to bring an approved application in front.",
            app.name
        ));
    }
    if app.elevated {
        return Err(format!(
            "{} runs as administrator, so Windows ignores input from here. Ask the user to do this step.",
            app.name
        ));
    }
    if granted >= access {
        return Ok(());
    }
    Err(format!(
        "{} is view-only: read it in screenshots, and use the browser, shell or file tools or ask the user for anything else.",
        app.name
    ))
}

fn under(grants: &Grants, (x, y): (i32, i32), access: Access) -> Outcome<()> {
    let window = unsafe { GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT) };
    need(grants, apps::of(window), access, "under the pointer")
}

fn front(grants: &Grants, access: Access) -> Outcome<()> {
    need(
        grants,
        apps::of(unsafe { GetForegroundWindow() }),
        access,
        "in front",
    )
}

fn mouse(flags: MOUSE_EVENT_FLAGS, (dx, dy): (i32, i32), data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data as u32,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn place((x, y): (i32, i32)) -> Outcome<()> {
    let metric = |index| unsafe { GetSystemMetrics(index) };
    let across = |value: i32, start: i32, size: i32| {
        ((f64::from(value - start) + 0.5) * 65536.0 / f64::from(size.max(1))).floor() as i32
    };
    let to = (
        across(x, metric(SM_XVIRTUALSCREEN), metric(SM_CXVIRTUALSCREEN)),
        across(y, metric(SM_YVIRTUALSCREEN), metric(SM_CYVIRTUALSCREEN)),
    );
    send(&[mouse(
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        to,
        0,
    )])?;
    // The scaled position can be a pixel off.
    unsafe { SetCursorPos(x, y) }.map_err(|_| "Windows did not move the pointer.".to_owned())
}

pub fn move_to(grants: &Grants, at: (i32, i32)) -> Outcome<()> {
    under(grants, at, Access::View)?;
    place(at)
}

pub fn click(grants: &Grants, at: (i32, i32), kind: &str, modifiers: &str) -> Outcome<()> {
    let held = keys::combination(modifiers)?;
    under(grants, at, Access::Full)?;
    place(at)?;
    pause(40)?;
    // Moving there can have opened something else under the pointer.
    under(grants, at, Access::Full)?;
    notice::tap();
    let (down, up, times) = match kind {
        "right_click" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, 1),
        "middle_click" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, 1),
        "double_click" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 2),
        "triple_click" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 3),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 1),
    };
    let mut inputs: Vec<INPUT> = held.iter().map(|key| key.down()).collect();
    inputs.extend((0..times).flat_map(|_| [mouse(down, (0, 0), 0), mouse(up, (0, 0), 0)]));
    inputs.extend(held.iter().rev().map(|key| key.up()));
    send(&inputs)
}

pub fn drag(grants: &Grants, from: (i32, i32), to: (i32, i32)) -> Outcome<()> {
    under(grants, from, Access::Full)?;
    under(grants, to, Access::Full)?;
    place(from)?;
    pause(60)?;
    under(grants, from, Access::Full)?;
    send(&[mouse(MOUSEEVENTF_LEFTDOWN, (0, 0), 0)])?;
    let steps = 20;
    let moved = (1..=steps).try_for_each(|step| {
        pause(12)?;
        place((
            from.0 + (to.0 - from.0) * step / steps,
            from.1 + (to.1 - from.1) * step / steps,
        ))
    });
    // The button always comes back up, over the start when the drag failed or was stopped.
    if moved.is_err() {
        let _ = place(from);
    }
    let released = pause(60).and(moved);
    send(&[mouse(MOUSEEVENTF_LEFTUP, (0, 0), 0)])?;
    released
}

pub fn scroll(grants: &Grants, at: (i32, i32), direction: &str, ticks: i32) -> Outcome<()> {
    let (flag, step) = match direction {
        "up" => (MOUSEEVENTF_WHEEL, 120),
        "down" => (MOUSEEVENTF_WHEEL, -120),
        "right" => (MOUSEEVENTF_HWHEEL, 120),
        "left" => (MOUSEEVENTF_HWHEEL, -120),
        other => {
            return Err(format!(
                "unknown direction {other}: use up, down, left or right"
            ));
        }
    };
    under(grants, at, Access::Full)?;
    place(at)?;
    for _ in 0..ticks {
        under(grants, at, Access::Full)?;
        send(&[mouse(flag, (0, 0), step)])?;
        pause(15)?;
    }
    Ok(())
}

pub fn type_text(grants: &Grants, text: &str) -> Outcome<()> {
    let units: Vec<char> = text.replace("\r\n", "\n").chars().collect();
    for part in units.chunks(20) {
        // Another window can take the keyboard in the middle of a long text.
        front(grants, Access::Full)?;
        for character in part {
            let inputs: Vec<INPUT> = match character {
                '\n' => keys::Key(VK_RETURN).tap().to_vec(),
                '\t' => keys::Key(VK_TAB).tap().to_vec(),
                other => other
                    .encode_utf16(&mut [0; 2])
                    .iter()
                    .flat_map(|unit| keys::unicode(*unit))
                    .collect(),
            };
            send(&inputs)?;
        }
        pause(20)?;
    }
    Ok(())
}

pub fn press(grants: &Grants, text: &str, repeat: u64) -> Outcome<()> {
    let combination = keys::combination(text)?;
    if combination.is_empty() {
        return Err("key needs a key, such as Enter or ctrl+s".into());
    }
    for _ in 0..repeat {
        front(grants, Access::Full)?;
        if keys::system(&combination) && !grants.shell() {
            return Err("This shortcut acts on Windows, not on one application. Request access to Windows Explorer to use it.".into());
        }
        let mut inputs: Vec<INPUT> = combination.iter().map(|key| key.down()).collect();
        inputs.extend(combination.iter().rev().map(|key| key.up()));
        send(&inputs)?;
        pause(30)?;
    }
    Ok(())
}

/// A key no program uses: Windows then lets this process choose the window in front.
pub fn nudge() {
    let _ = send(&keys::Key(VIRTUAL_KEY(0xE8)).tap());
}
