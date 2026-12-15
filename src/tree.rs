//! Lazy navigation cache. Only an explicitly expanded directory is enumerated.
use crate::{filesystem, model::NativePath};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    time::{Duration, Instant},
};

pub const CHILD_LIMIT: usize = 1000;
pub const NODE_LIMIT: usize = 5000;

/// Return the identity key used by the directory tree without changing other path values.
pub fn tree_key(mut path: NativePath) -> NativePath {
    #[cfg(windows)]
    let is_separator = |unit: u16| unit == b'\\' as u16 || unit == b'/' as u16;
    #[cfg(not(windows))]
    let is_separator = |unit: u16| unit == b'/' as u16;
    if !path.0.last().is_some_and(|unit| is_separator(*unit)) {
        return path;
    }
    let native = path.to_path();
    if native.file_name().is_none() {
        return path;
    }
    #[cfg(windows)]
    if is_unc_share_root(&native) {
        return path;
    }
    while path.0.last().is_some_and(|unit| is_separator(*unit)) {
        path.0.pop();
    }
    path
}

#[cfg(windows)]
fn is_unc_share_root(path: &std::path::Path) -> bool {
    use std::path::{Component, Prefix};

    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return false;
    };
    if !matches!(prefix.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..)) {
        return false;
    }
    match components.next() {
        None => true,
        Some(Component::RootDir) => components.next().is_none(),
        _ => false,
    }
}

fn normalize_paths(paths: Vec<NativePath>) -> Vec<NativePath> {
    let mut seen = BTreeSet::new();
    paths
        .into_iter()
        .map(tree_key)
        .filter(|path| seen.insert(path.clone()))
        .collect()
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Listing {
    pub folders: Vec<NativePath>,
    pub warning: Option<String>,
}
pub fn list(path: &NativePath, hidden: bool) -> Result<Listing, String> {
    let started = Instant::now();
    let mut result = Listing::default();
    let mut wire_bytes = 0usize;
    let mut seen = BTreeSet::new();
    for item in fs::read_dir(path.to_path()).map_err(|e| e.to_string())? {
        if started.elapsed() > Duration::from_secs(3) {
            result.warning = Some(
                "조회 시간 한도 · 일부 폴더만 표시합니다. 폴더를 열어 전체 목록을 확인하세요."
                    .into(),
            );
            break;
        }
        let entry = item
            .map_err(|e| e.to_string())
            .and_then(|e| filesystem::directory_entry(&e));
        match entry {
            Ok(e) if e.is_dir && (hidden || !e.hidden) => {
                let path = tree_key(e.path);
                if !seen.insert(path.clone()) {
                    continue;
                }
                if result.folders.len() == CHILD_LIMIT {
                    result.warning = Some(
                        "하위 폴더 1,000개까지만 표시합니다. 폴더를 열어 전체 목록을 확인하세요."
                            .into(),
                    );
                    break;
                }
                wire_bytes += path.0.len() * 6 + 128;
                if wire_bytes > 500_000 {
                    result.warning =
                        Some("경로 표시 한도 · 폴더를 열어 전체 목록을 확인하세요.".into());
                    break;
                }
                result.folders.push(path);
            }
            Err(_) => result.warning = Some("읽지 못한 항목이 있습니다. 다시 시도하세요.".into()),
            _ => {}
        }
    }
    result
        .folders
        .sort_by_cached_key(|p| (p.name().to_lowercase(), p.clone()));
    Ok(result)
}
#[derive(Clone, Debug, Default)]
pub struct Branch {
    pub expanded: bool,
    pub followed: bool,
    pub loaded: bool,
    pub children: Vec<NativePath>,
    pub message: Option<String>,
}
#[derive(Clone, Debug)]
pub struct Row {
    pub path: NativePath,
    pub depth: usize,
    pub message: Option<String>,
}
#[derive(Clone, Debug, Default)]
pub struct Tree {
    pub roots: Vec<NativePath>,
    pub nodes: BTreeMap<NativePath, Branch>,
    pub open: bool,
    pub pending: Option<(u64, NativePath)>,
    serial: u64,
}
impl Tree {
    pub fn new(roots: Vec<NativePath>) -> Self {
        let roots = normalize_paths(roots);
        let nodes = roots
            .iter()
            .cloned()
            .map(|p| (p, Branch::default()))
            .collect();
        Self {
            roots,
            nodes,
            open: true,
            ..Self::default()
        }
    }
    pub fn update_roots(&mut self, roots: Vec<NativePath>) {
        let roots = normalize_paths(roots);
        self.nodes.retain(|path, _| {
            roots
                .iter()
                .any(|root| path == root || path.to_path().starts_with(root.to_path()))
        });
        for root in &roots {
            self.nodes.entry(root.clone()).or_default();
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|(_, path)| !self.nodes.contains_key(path))
        {
            self.pending = None;
        }
        self.roots = roots;
    }

    /// Make the known current path visible without enumerating sibling subtrees.
    /// Returns the next single directory to read and whether the path is ready/blocked.
    pub fn follow_step(
        &mut self,
        target: &NativePath,
        expand_target: bool,
    ) -> (Option<NativePath>, bool) {
        self.reveal_step(target, expand_target, false)
    }

    pub fn retain_followed_ancestors(&mut self, target: &NativePath) {
        let native = target.to_path();
        for (path, branch) in &mut self.nodes {
            if branch.followed && (path == target || !native.starts_with(path.to_path())) {
                branch.expanded = false;
                branch.followed = false;
            }
        }
    }

    pub fn follow_current_step(&mut self, target: &NativePath) -> (Option<NativePath>, bool) {
        self.reveal_step(target, false, true)
    }

    fn reveal_step(
        &mut self,
        target: &NativePath,
        expand_target: bool,
        follow: bool,
    ) -> (Option<NativePath>, bool) {
        let target = tree_key(target.clone());
        let mut chain: Vec<_> = target
            .to_path()
            .ancestors()
            .map(NativePath::new)
            .map(tree_key)
            .collect();
        chain.reverse();
        if chain.is_empty() || chain.len() > 129 {
            return (None, true);
        }
        let root = chain[0].clone();
        if !self.roots.contains(&root) {
            if self.roots.len() >= 32 {
                return (None, true);
            }
            self.roots.push(root);
        }
        for (i, path) in chain.iter().enumerate() {
            if !self.nodes.contains_key(path) && self.nodes.len() >= NODE_LIMIT {
                return (None, true);
            }
            self.nodes.entry(path.clone()).or_default();
            if i > 0 {
                let parent = self.nodes.get_mut(&chain[i - 1]).unwrap();
                if !parent.children.contains(path) {
                    parent.children.push(path.clone());
                    parent.children.sort();
                }
            }
        }
        let count = chain.len() - usize::from(!expand_target);
        for path in &chain[..count] {
            let n = self.nodes.get_mut(path).unwrap();
            if !follow || !n.expanded {
                n.followed = follow;
            }
            n.expanded = true;
        }
        for path in &chain[..count] {
            let n = self.nodes.get(path).unwrap();
            if !n.loaded {
                if n.message.is_some() {
                    return (None, true);
                }
                if self.pending.is_some() {
                    return (None, false);
                }
                return (Some(path.clone()), false);
            }
        }
        (None, true)
    }
    pub fn reset(&mut self) {
        self.pending = None;
        self.serial += 1;
        self.nodes = self
            .roots
            .iter()
            .cloned()
            .map(|p| (p, Branch::default()))
            .collect();
    }
    fn prune(&mut self, path: &NativePath) {
        let mut todo = self
            .nodes
            .get_mut(path)
            .map(|n| std::mem::take(&mut n.children))
            .unwrap_or_default();
        while let Some(p) = todo.pop() {
            if let Some(node) = self.nodes.remove(&p) {
                todo.extend(node.children);
            }
            if self.pending.as_ref().is_some_and(|(_, path)| *path == p) {
                self.pending = None;
            }
        }
    }
    pub fn collapse(&mut self, path: &NativePath) {
        let path = tree_key(path.clone());
        self.prune(&path);
        if self.pending.as_ref().is_some_and(|(_, p)| p == &path) {
            self.pending = None;
        }
        if let Some(node) = self.nodes.get_mut(&path) {
            *node = Branch::default();
        }
    }
    pub fn begin(&mut self, path: &NativePath) -> Option<u64> {
        self.begin_read(path, false)
    }

    pub fn begin_reveal(&mut self, path: &NativePath) -> Option<u64> {
        self.begin_read(path, true)
    }

    fn begin_read(&mut self, path: &NativePath, reveal: bool) -> Option<u64> {
        let path = tree_key(path.clone());
        if !self.nodes.contains_key(&path) {
            return None;
        }
        if let Some((_, old)) = self.pending.take() {
            if let Some(node) = self.nodes.get_mut(&old) {
                node.message = Some("읽기를 중단했습니다. 다시 시도하세요.".into());
            }
        }
        if !reveal {
            self.prune(&path);
            for ancestor in path.to_path().ancestors().skip(1) {
                let ancestor = tree_key(NativePath::new(ancestor));
                if let Some(branch) = self.nodes.get_mut(&ancestor) {
                    branch.followed = false;
                }
            }
        }
        self.serial += 1;
        let node = self.nodes.get_mut(&path).unwrap();
        if !reveal {
            node.followed = false;
        }
        node.expanded = true;
        node.loaded = false;
        node.message = None;
        self.pending = Some((self.serial, path));
        Some(self.serial)
    }
    pub fn finish(&mut self, id: u64, result: Result<Listing, String>) -> bool {
        let Some((expected, path)) = self.pending.as_ref() else {
            return false;
        };
        if *expected != id {
            return false;
        }
        let path = path.clone();
        self.pending = None;
        let mut listing = match result {
            Ok(l) => l,
            Err(e) => {
                self.nodes.get_mut(&path).unwrap().message = Some(format!("열 수 없습니다: {e}"));
                return true;
            }
        };
        listing.folders = normalize_paths(listing.folders);
        let remaining = NODE_LIMIT.saturating_sub(self.nodes.len());
        let mut added = 0;
        listing.folders.retain(|path| {
            if self.nodes.contains_key(path) {
                return true;
            }
            added += 1;
            added <= remaining
        });
        if added > remaining {
            listing.warning =
                Some("트리 표시 한도 · 다른 가지를 접거나 폴더를 직접 여세요.".into());
        }
        for p in &listing.folders {
            self.nodes.entry(p.clone()).or_default();
        }
        let node = self.nodes.get_mut(&path).unwrap();
        if !node.children.is_empty() {
            let revealed = std::mem::take(&mut node.children);
            let listed: BTreeSet<_> = listing.folders.iter().cloned().collect();
            listing
                .folders
                .extend(revealed.into_iter().filter(|path| !listed.contains(path)));
            listing
                .folders
                .sort_by_cached_key(|p| (p.name().to_lowercase(), p.clone()));
        }
        node.loaded = true;
        node.children = listing.folders;
        node.message = listing.warning;
        true
    }
    pub fn rows(&self) -> Vec<Row> {
        let mut rows = vec![];
        if !self.open {
            return rows;
        }
        let mut todo: Vec<_> = self.roots.iter().rev().cloned().map(|p| (p, 0)).collect();
        while let Some((path, depth)) = todo.pop() {
            rows.push(Row {
                path: path.clone(),
                depth,
                message: None,
            });
            let Some(node) = self.nodes.get(&path) else {
                continue;
            };
            if !node.expanded {
                continue;
            }
            let pending = self.pending.as_ref().is_some_and(|(_, p)| *p == path);
            let message = if pending {
                Some("읽는 중…".into())
            } else {
                node.message.clone().or_else(|| {
                    (node.loaded && node.children.is_empty()).then(|| "하위 폴더 없음".into())
                })
            };
            if let Some(message) = message {
                rows.push(Row {
                    path: path.clone(),
                    depth: depth + 1,
                    message: Some(message),
                });
            }
            if depth < 128 {
                todo.extend(node.children.iter().rev().cloned().map(|p| (p, depth + 1)));
            }
        }
        rows
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn following_another_branch_keeps_manual_expansion_and_cached_descendants() {
        let root = NativePath::new(if cfg!(windows) { r"C:\" } else { "/" });
        let left = NativePath::new(root.to_path().join("left"));
        let right = NativePath::new(root.to_path().join("right"));
        let left_child = NativePath::new(left.to_path().join("child"));
        let right_child = NativePath::new(right.to_path().join("child"));
        let mut tree = Tree::new(vec![root.clone()]);
        let root_read = tree.begin(&root).unwrap();
        tree.finish(
            root_read,
            Ok(Listing {
                folders: vec![left.clone(), right.clone()],
                warning: None,
            }),
        );

        assert_eq!(
            tree.follow_current_step(&left_child),
            (Some(left.clone()), false)
        );
        let left_read = tree.begin_reveal(&left).unwrap();
        assert!(tree.rows().iter().any(|row| row.path == left_child));
        tree.finish(
            left_read,
            Ok(Listing {
                folders: vec![left_child.clone()],
                warning: None,
            }),
        );
        assert!(tree.nodes[&left].followed);

        tree.retain_followed_ancestors(&right_child);
        assert!(tree.nodes[&root].expanded);
        assert!(!tree.nodes[&left].expanded);
        assert!(tree.nodes[&left].loaded);
        assert!(!tree.rows().iter().any(|row| row.path == left_child));
        assert_eq!(
            tree.follow_current_step(&right_child),
            (Some(right.clone()), false)
        );

        tree.retain_followed_ancestors(&left_child);
        assert_eq!(tree.follow_current_step(&left_child), (None, true));
        assert!(tree.rows().iter().any(|row| row.path == left_child));
        let _ = tree.begin(&left_child).unwrap();
        tree.retain_followed_ancestors(&right_child);
        assert!(tree.nodes[&left].expanded);
        assert!(!tree.nodes[&left].followed);
    }

    #[test]
    fn collapse_cancels_descendants_and_rejects_stale_replies() {
        let root = NativePath::new("root");
        let child = NativePath::new("root/child");
        let mut t = Tree::new(vec![root.clone()]);
        let id = t.begin(&root).unwrap();
        assert!(t.finish(
            id,
            Ok(Listing {
                folders: vec![child.clone()],
                warning: None
            })
        ));
        let stale = t.begin(&child).unwrap();
        t.collapse(&root);
        assert!(!t.finish(stale, Ok(Listing::default())));
        assert_eq!(t.nodes.len(), 1);
        let new = t.begin(&root).unwrap();
        assert!(!t.finish(id, Ok(Listing::default())));
        assert!(t.finish(new, Err("offline".into())));
        assert!(
            t.rows()
                .iter()
                .any(|r| r.message.as_ref().is_some_and(|s| s.contains("offline")))
        );
    }
    #[test]
    fn folders_only_and_bounded_listing_never_reads_descendants() {
        // Keep the parent path short enough to reach the item limit before the response size limit.
        #[cfg(target_os = "macos")]
        let d = tempfile::tempdir_in("/tmp").unwrap();
        #[cfg(not(target_os = "macos"))]
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("file.txt"), b"file").unwrap();
        fs::create_dir(d.path().join("nested")).unwrap();
        fs::create_dir(d.path().join("nested/deep")).unwrap();
        let l = list(&NativePath::new(d.path()), true).unwrap();
        assert_eq!(l.folders, vec![NativePath::new(d.path().join("nested"))]);
        for i in 0..CHILD_LIMIT {
            fs::create_dir(d.path().join(format!("dir{i}"))).unwrap();
        }
        let l = list(&NativePath::new(d.path()), true).unwrap();
        assert_eq!(l.folders.len(), CHILD_LIMIT);
        assert!(l.warning.is_some_and(|warning| warning.contains("1,000개")));
        let root = NativePath::new(d.path());
        let mut t = Tree::new(vec![root.clone()]);
        let id = t.begin(&root).unwrap();
        t.finish(
            id,
            Ok(Listing {
                folders: (0..NODE_LIMIT + 1)
                    .map(|i| NativePath::new(format!("item{i}")))
                    .collect(),
                warning: None,
            }),
        );
        assert_eq!(t.nodes.len(), NODE_LIMIT);
        t.reset();
        assert_eq!(t.nodes.len(), 1);
    }

    #[test]
    fn following_a_listed_directory_with_a_trailing_separator_reuses_its_node() {
        let root = NativePath::default();
        let folder = NativePath::new("listed");
        let target = NativePath::new(format!("listed{}", std::path::MAIN_SEPARATOR));
        let mut tree = Tree::new(vec![root.clone()]);
        let id = tree.begin(&root).unwrap();
        assert!(tree.finish(
            id,
            Ok(Listing {
                folders: vec![folder.clone()],
                warning: None,
            }),
        ));

        let (next, done) = tree.follow_step(&target, false);
        assert!(done);
        assert_eq!(next, None);
        assert_eq!(tree.nodes.len(), 2);
        assert!(tree.nodes.contains_key(&folder));
        assert_eq!(
            tree.nodes.get(&root).unwrap().children,
            vec![folder.clone()]
        );
        assert_eq!(
            tree.rows()
                .iter()
                .filter(|row| row.path == folder && row.message.is_none())
                .count(),
            1
        );
        assert!(tree.begin(&target).is_some());
    }

    #[test]
    fn listing_aliases_are_deduplicated_before_the_node_limit() {
        let root = NativePath::new("root");
        let first = NativePath::new("root/first");
        let first_alias = NativePath::new("root/first/");
        let second = NativePath::new("root/second");
        let second_alias = NativePath::new("root/second/");
        let mut tree = Tree::new(vec![root.clone()]);
        for index in 0..(NODE_LIMIT - 3) {
            tree.nodes
                .insert(NativePath::new(format!("dummy-{index}")), Branch::default());
        }
        assert_eq!(tree.nodes.len(), NODE_LIMIT - 2);
        let id = tree.begin(&root).unwrap();
        assert!(tree.finish(
            id,
            Ok(Listing {
                folders: vec![first.clone(), first_alias, second.clone(), second_alias],
                warning: None,
            })
        ));
        assert_eq!(tree.nodes.len(), NODE_LIMIT);
        assert_eq!(
            tree.nodes.get(&root).unwrap().children,
            vec![first.clone(), second.clone()]
        );
        assert_eq!(
            tree.rows()
                .iter()
                .filter(|row| row.message.is_none())
                .map(|row| row.path.clone())
                .collect::<Vec<_>>(),
            vec![root, first, second]
        );
    }

    #[cfg(windows)]
    #[test]
    fn tree_key_preserves_drive_and_share_roots() {
        for raw in [
            r"C:\",
            r"\\server\share\",
            r"\\?\C:\",
            r"\\?\UNC\server\share\",
        ] {
            let path = NativePath::new(raw);
            assert_eq!(tree_key(path.clone()), path);
        }
        let child = NativePath::new(r"\\server\share\folder\");
        assert_eq!(tree_key(child), NativePath::new(r"\\server\share\folder"));
    }
}
