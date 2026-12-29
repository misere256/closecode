//! CloseCode (see FORK.md): which models every list of the app offers, and the one row that stands for a model its
//! provider lists under several ids, such as an alias (`opus`) and the exact version it follows (`claude-opus-5-6`).
//! The composer, Settings › Models, Manage models, Settings › Roles and the plugins all read it here.

use super::{Model, Pickers, order};

impl Pickers {
    /// The model under each of its ids, itself included.
    fn twins<'a>(&'a self, m: &'a Model) -> impl Iterator<Item = &'a Model> {
        let models = &self.catalog.models;
        let others = models.twin_indices(&m.key).iter().filter_map(|&i| models.get(i as usize));
        std::iter::once(m).chain(others.filter(|t| t.key != m.key))
    }

    /// Whether the model is listed: as Manage models set it, else as Desktop lists it by default
    /// (`models.tsx:128-140`). Its ids answer together, so one switched off on its own before they shared a row
    /// doesn't leave the model half shown.
    pub fn visible(&self, m: &Model) -> bool {
        self.twins(m).any(|t| self.prefs.visibility(&t.key).unwrap_or(!t.hidden()))
    }

    /// Whether a default-collapsed model (`!visible(m)`) may still be discovered by an explicit
    /// picker search: only active catalog models not explicitly hidden in Manage models.
    pub(crate) fn discoverable_in_search(&self, m: &Model) -> bool {
        !m.is_speed() && !self.visible(m) && self.twins(m).all(|t| self.prefs.visibility(&t.key).is_none())
    }

    /// The model that stands for `m` in a list whose choice is now `current` (a `provider:id` key, or ""): the one the
    /// composer keeps.
    pub fn row_of<'a>(&'a self, m: &'a Model, current: &str) -> &'a Model {
        let models = &self.catalog.models;
        let ids = models.twin_indices(&m.key).iter().filter_map(|&i| models.get(i as usize));
        order::dedup_aliases(ids, current, &self.prefs).into_iter().next().unwrap_or(m)
    }

    /// Whether a list with nothing chosen yet has a row for `m` itself.
    pub fn listed(&self, m: &Model) -> bool {
        !m.is_speed() && self.visible(m) && self.row_of(m, "").key == m.key
    }

    /// Shows or hides models, each under all of its ids.
    pub fn set_shown<'a>(&mut self, keys: impl IntoIterator<Item = &'a str>, shown: bool) {
        let mut all: Vec<String> = Vec::new();
        for key in keys {
            match self.catalog.models.find_key(key) {
                Some(m) => all.extend(self.twins(m).map(|t| t.key.to_string())),
                None => all.push(key.to_owned()),
            }
        }
        self.prefs.set_visibility(all.iter().map(String::as_str), shown);
    }
}
