//! Key names, as in `ctrl+s`, `Return` or `alt+Tab`.

use windows::Win32::UI::Input::KeyboardAndMouse::*;

use crate::requests::Outcome;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Key(pub VIRTUAL_KEY);

impl Key {
    pub fn down(self) -> INPUT {
        self.event(KEYBD_EVENT_FLAGS(0))
    }

    pub fn up(self) -> INPUT {
        self.event(KEYEVENTF_KEYUP)
    }

    pub fn tap(self) -> [INPUT; 2] {
        [self.down(), self.up()]
    }

    fn event(self, flags: KEYBD_EVENT_FLAGS) -> INPUT {
        const EXTENDED: [VIRTUAL_KEY; 14] = [
            VK_LEFT,
            VK_RIGHT,
            VK_UP,
            VK_DOWN,
            VK_HOME,
            VK_END,
            VK_PRIOR,
            VK_NEXT,
            VK_INSERT,
            VK_DELETE,
            VK_LWIN,
            VK_RWIN,
            VK_APPS,
            VK_SNAPSHOT,
        ];
        let flags = if EXTENDED.contains(&self.0) {
            flags | KEYEVENTF_EXTENDEDKEY
        } else {
            flags
        };
        let scan = unsafe { MapVirtualKeyW(u32::from(self.0.0), MAPVK_VK_TO_VSC) } as u16;
        keyboard(KEYBDINPUT {
            wVk: self.0,
            wScan: scan,
            dwFlags: flags,
            time: 0,
            dwExtraInfo: 0,
        })
    }
}

fn keyboard(ki: KEYBDINPUT) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki },
    }
}

/// One UTF-16 unit typed as text, whatever the keyboard layout.
pub fn unicode(unit: u16) -> [INPUT; 2] {
    [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP].map(|flags| {
        keyboard(KEYBDINPUT {
            wVk: VIRTUAL_KEY(0),
            wScan: unit,
            dwFlags: flags,
            time: 0,
            dwExtraInfo: 0,
        })
    })
}

/// The keys of `ctrl+shift+s`, in the order to press them.
pub fn combination(text: &str) -> Outcome<Vec<Key>> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(Vec::new());
    }
    // `ctrl++` presses the plus key.
    let (names, plus) = match text
        .strip_suffix("++")
        .or_else(|| (text == "+").then_some(""))
    {
        Some(rest) => (rest, true),
        None => (text, false),
    };
    let mut keys = Vec::new();
    for name in names
        .split('+')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .chain(plus.then_some("+"))
    {
        for key in named(name)? {
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
    }
    Ok(keys)
}

fn named(name: &str) -> Outcome<Vec<Key>> {
    let lower = name.to_lowercase();
    let code = match lower.as_str() {
        "ctrl" | "control" => VK_CONTROL,
        "shift" => VK_SHIFT,
        "alt" | "option" => VK_MENU,
        "super" | "win" | "windows" | "meta" | "cmd" | "command" => VK_LWIN,
        "return" | "enter" => VK_RETURN,
        "esc" | "escape" => VK_ESCAPE,
        "tab" => VK_TAB,
        "space" => VK_SPACE,
        "backspace" => VK_BACK,
        "delete" | "del" => VK_DELETE,
        "insert" => VK_INSERT,
        "home" => VK_HOME,
        "end" => VK_END,
        "page_up" | "pageup" | "prior" => VK_PRIOR,
        "page_down" | "pagedown" | "next" => VK_NEXT,
        "up" | "arrowup" => VK_UP,
        "down" | "arrowdown" => VK_DOWN,
        "left" | "arrowleft" => VK_LEFT,
        "right" | "arrowright" => VK_RIGHT,
        "menu" | "contextmenu" => VK_APPS,
        "print" | "printscreen" => VK_SNAPSHOT,
        "capslock" | "caps_lock" => VK_CAPITAL,
        _ => {
            if let Some(number) = lower
                .strip_prefix('f')
                .and_then(|n| n.parse::<u16>().ok())
                .filter(|n| (1..=24).contains(n))
            {
                return Ok(vec![Key(VIRTUAL_KEY(VK_F1.0 + number - 1))]);
            }
            let mut characters = lower.chars();
            let (Some(character), None) = (characters.next(), characters.next()) else {
                return Err(format!("unknown key {name}"));
            };
            return typed(character);
        }
    };
    Ok(vec![Key(code)])
}

/// The keys that write a character on the user's keyboard layout.
fn typed(character: char) -> Outcome<Vec<Key>> {
    let mut unit = [0; 2];
    let scan = match character.encode_utf16(&mut unit) {
        [unit] => unsafe { VkKeyScanW(*unit) },
        _ => -1,
    };
    if scan == -1 {
        return Err(format!(
            "no key writes {character} on this keyboard: use type"
        ));
    }
    let shift = (scan >> 8) as u8;
    let held = [(1, VK_SHIFT), (2, VK_CONTROL), (4, VK_MENU)];
    let mut keys: Vec<Key> = held
        .into_iter()
        .filter(|(bit, _)| shift & bit != 0)
        .map(|(_, key)| Key(key))
        .collect();
    keys.push(Key(VIRTUAL_KEY((scan & 0xFF) as u16)));
    Ok(keys)
}

/// Whether Windows itself answers this shortcut, whatever application is in front.
pub fn system(keys: &[Key]) -> bool {
    let has = |key: VIRTUAL_KEY| keys.contains(&Key(key));
    has(VK_LWIN)
        || has(VK_SNAPSHOT)
        || (has(VK_MENU) && (has(VK_TAB) || has(VK_ESCAPE)))
        || (has(VK_CONTROL) && has(VK_ESCAPE))
}
