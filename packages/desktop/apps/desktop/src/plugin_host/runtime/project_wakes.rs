//! CloseCode (see FORK.md): what a project starts by itself is asked about when the project opens, by
//! the bundled `sandbox` plugin. Asleep, it hears no route change, so each project shown wakes it once.

use std::cell::RefCell;
use std::collections::HashSet;

use opencode_kernel::Slot;

use crate::{App, Route};

const PLUGIN: &str = "sandbox";

/// The projects this window already woke the plugin for: `(server, directory)`.
pub(crate) static SHOWN: Slot<RefCell<HashSet<(String, String)>>> = Slot::new();

/// Wakes the plugin, in idle time, for a project shown for the first time.
pub(crate) fn project_shown(app: &App) {
    if app.settings_open() || !matches!(*app.route, Route::Session { .. } | Route::Draft(_)) {
        return;
    }
    let plugins = rune::Tracked::untracked(&app.plugins);
    let asleep = plugins.dormant.asleep.contains_key(PLUGIN);
    // Neither yet: it is still to start, and reads the route when it does.
    if !asleep && !plugins.running().any(|(_, p)| p.manifest.id == PLUGIN) {
        return;
    }
    let route = crate::plugin_host::services::app::current_route_info(app);
    let (Some(server), Some(directory)) = (route.server, route.directory) else { return };
    let new = app.kernel.slots.untracked(&SHOWN).borrow_mut().insert((server, directory));
    if new && asleep {
        super::dormant::want(app, PLUGIN);
    }
}
