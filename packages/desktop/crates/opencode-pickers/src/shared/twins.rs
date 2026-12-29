//! CloseCode (see FORK.md): the models a provider lists under several ids, for [`crate::Pickers::row_of`].

use rustc_hash::FxHashMap;

use super::ParsedModels;
use crate::order::same_name_key;

impl ParsedModels {
    pub(super) fn rebuild_twins(&mut self) {
        let mut names: FxHashMap<(&str, &str, &str), Vec<u32>> = FxHashMap::default();
        for (idx, m) in self.models.iter().enumerate().filter(|(_, m)| !m.is_speed()) {
            if let Ok(idx) = u32::try_from(idx) {
                names.entry(same_name_key(m)).or_default().push(idx);
            }
        }
        self.twins = names
            .into_values()
            .filter(|ids| ids.len() > 1)
            .flat_map(|ids| {
                let ids: std::sync::Arc<[u32]> = ids.into();
                ids.iter().map(|&i| (self.models[i as usize].key.clone(), ids.clone())).collect::<Vec<_>>()
            })
            .collect();
    }
}
