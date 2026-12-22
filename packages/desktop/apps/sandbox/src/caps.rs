//! Capability SIDs: random `S-1-5-21-a-b-c-d` SIDs that belong to no account, one per writable root,
//! kept in `<state>/cap_sid.json` so a root keeps its SID and its ACE is added only once.

use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use windows_sys::Win32::Security::Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom};

pub struct Store {
    file: PathBuf,
    roots: Map<String, Value>,
}

impl Store {
    pub fn load(state: &Path) -> Result<Self, String> {
        let file = state.join("cap_sid.json");
        let roots = std::fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|value| value.get("roots").and_then(Value::as_object).cloned())
            .unwrap_or_default();
        Ok(Self { file, roots })
    }

    /// The root's SID, made when the root is new. Windows paths compare without case.
    pub fn for_root(&mut self, root: &Path) -> Result<String, String> {
        let key = root.to_string_lossy().to_lowercase();
        if let Some(sid) = self.roots.get(&key).and_then(Value::as_str) {
            return Ok(sid.to_owned());
        }
        let sid = random_sid()?;
        self.roots.insert(key, Value::String(sid.clone()));
        Ok(sid)
    }

    pub fn save(&self) -> Result<(), String> {
        let text = serde_json::json!({ "roots": self.roots }).to_string();
        std::fs::write(&self.file, text).map_err(|e| format!("cannot write {}: {e}", self.file.display()))
    }
}

fn random_sid() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    // SAFETY: `bytes` is a live buffer of the length passed, and a null algorithm handle is what
    // BCRYPT_USE_SYSTEM_PREFERRED_RNG asks for.
    let status = unsafe {
        BCryptGenRandom(std::ptr::null_mut(), bytes.as_mut_ptr(), bytes.len() as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
    };
    if status != 0 {
        return Err(format!("no random bytes (NTSTATUS {status:#x})"));
    }
    let part = |i: usize| u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]);
    Ok(format!("S-1-5-21-{}-{}-{}-{}", part(0), part(4), part(8), part(12)))
}
