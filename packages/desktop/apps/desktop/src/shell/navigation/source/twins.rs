//! CloseCode (see FORK.md): one project per folder in the sidebar. A folder that became a Git repository, or got a
//! remote, has a second project on the server, and its sessions may name either.

use std::hash::BuildHasher;

use opencode_kit::model::Project;
use opencode_kit::path;
use rustc_hash::{FxBuildHasher, FxHashMap};

use crate::projects::cmp_projects;

/// The project shown for `project`'s folder: the one `unique_projects` and Settings pick.
pub(super) fn shown_for_folder<'a>(projects: &'a [Project], project: &'a Project) -> &'a Project {
    let dir = path::trim(&project.directory);
    projects
        .iter()
        .filter(|p| p.id != "global" && path::same(path::trim(&p.directory), dir))
        .min_by(|a, b| cmp_projects(a, b))
        .unwrap_or(project)
}

/// Changes with the project shown for a folder that has several, which activity alone can swap.
pub(super) fn twins_stamp(projects: &[Project]) -> u64 {
    let mut shown: FxHashMap<String, (&Project, bool)> = FxHashMap::default();
    for p in projects.iter().filter(|p| p.id != "global") {
        shown
            .entry(opencode_servers::home::same_directory_key(&p.directory))
            .and_modify(|(best, twins)| {
                *twins = true;
                if cmp_projects(p, best).is_lt() {
                    *best = p;
                }
            })
            .or_insert((p, false));
    }
    shown.values().filter(|(_, twins)| *twins).fold(0, |sum, (p, _)| sum.wrapping_add(FxBuildHasher.hash_one(&p.id)))
}