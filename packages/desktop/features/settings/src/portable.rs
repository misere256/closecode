//! CloseCode (see FORK.md): the preferences Settings › Transfer takes to another computer.

use serde_json::{Map, Value};

use crate::Settings;

/// Left out: what the agent may do without asking, which only the user turns on, and what is about this computer.
const LOCAL: [&str; 7] = ["permissions", "renderer", "textRenderer", "developer", "disableLocalServer", "backgroundNoticeShown", "chatgptPlanWelcomeSeen"];

impl Settings {
    /// The preferences that make sense on another computer, as they are saved.
    pub fn portable(&self) -> Map<String, Value> {
        let Value::Object(mut all) = self.to_json() else { return Map::new() };
        all.retain(|key, _| !LOCAL.contains(&key.as_str()));
        // Which copy each of this computer's projects was last used in.
        if let Some(workspaces) = all.get_mut("workspaces").and_then(Value::as_object_mut) {
            workspaces.remove("lastUsed");
        }
        all
    }

    /// These preferences with `values`, from another computer's [`Settings::portable`], over them. A group keeps what
    /// `values` doesn't have, and anything that isn't a portable preference is ignored.
    pub fn with_portable(&self, values: &Map<String, Value>) -> Settings {
        let mut all = self.to_json();
        // Read from the defaults, which name every switch: one never touched here isn't in the file.
        let known = Settings { smooth_timeline: Some(true), readability: Some(true), styled_menus: Some(true), snooze_tabs: Some(true), new_code_mode_timeline: Some(true), transcript_media: Some(true), timeline_tiles: Some(true), sources: Some(true), find_previews: Some(true), ..Settings::default() }.portable();
        for (key, value) in values.iter().filter(|(key, _)| known.contains_key(*key)) {
            match (all.get_mut(key).and_then(Value::as_object_mut), value) {
                (Some(group), Value::Object(value)) => {
                    let value = value.iter().filter(|(name, _)| !(key == "workspaces" && *name == "lastUsed"));
                    group.extend(value.map(|(name, value)| (name.clone(), value.clone())));
                }
                _ => all[key.as_str()] = value.clone(),
            }
        }
        Settings::from_json(&all)
    }
}