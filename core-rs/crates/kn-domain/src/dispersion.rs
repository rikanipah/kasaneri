//! 祖先路径前缀树同源子树层次打散器（O(N log N) 大顶堆拆分最长连续段，双端统一算法）。
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

#[derive(Clone)]
struct Branch {
    first_order: usize,
    indices: Vec<usize>,
    groups: Vec<u32>,
}

impl PartialEq for Branch {
    fn eq(&self, other: &Self) -> bool {
        self.indices.len() == other.indices.len() && self.first_order == other.first_order
    }
}
impl Eq for Branch {}

/// 最小堆排序：按 (len ASC, first_order ASC) 弹出最短分支。
impl Ord for Branch {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .indices
            .len()
            .cmp(&self.indices.len())
            .then_with(|| other.first_order.cmp(&self.first_order))
    }
}
impl PartialOrd for Branch {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
struct Run {
    orig_start: usize,
    len: usize,
}

/// 大顶堆排序：按 (len DESC, orig_start ASC) 弹出最长且最靠左的连续段。
impl Ord for Run {
    fn cmp(&self, other: &Self) -> Ordering {
        self.len
            .cmp(&other.len)
            .then_with(|| other.orig_start.cmp(&self.orig_start))
    }
}
impl PartialOrd for Run {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

struct TrieNode {
    children: HashMap<String, usize>,
    child_order: Vec<usize>,
    leaves: Vec<(usize, u32)>,
}

fn find_longest_run(groups: &[u32]) -> (usize, usize) {
    let mut best_start = 0usize;
    let mut best_len = 1usize;
    let mut run_start = 0usize;
    for i in 1..=groups.len() {
        if i < groups.len() && groups[i] == groups[run_start] {
            continue;
        }
        let run_len = i - run_start;
        if run_len > best_len {
            best_len = run_len;
            best_start = run_start;
        }
        run_start = i;
    }
    (best_start, best_len)
}

fn merge_pair(shorter: Branch, mut longer: Branch, seen_small: &mut [bool]) -> Branch {
    let s_len = shorter.indices.len();
    let l_len = longer.indices.len();
    let next_order = shorter.first_order.min(longer.first_order);

    if s_len == 0 {
        return Branch {
            first_order: next_order,
            indices: longer.indices,
            groups: longer.groups,
        };
    }
    if l_len == 0 {
        return Branch {
            first_order: next_order,
            indices: shorter.indices,
            groups: shorter.groups,
        };
    }
    if s_len == 1 && l_len == 1 {
        longer.indices.push(shorter.indices[0]);
        longer.groups.push(shorter.groups[0]);
        return Branch {
            first_order: next_order,
            indices: longer.indices,
            groups: longer.groups,
        };
    }

    let mut overlap = false;
    for &g in &shorter.groups {
        if let Some(slot) = seen_small.get_mut(g as usize) {
            *slot = true;
        }
    }
    for &g in &longer.groups {
        if seen_small.get(g as usize).copied().unwrap_or(false) {
            overlap = true;
            break;
        }
    }
    for &g in &shorter.groups {
        if let Some(slot) = seen_small.get_mut(g as usize) {
            *slot = false;
        }
    }

    if !overlap {
        let mut run_heap = BinaryHeap::new();
        let mut run_start = 0usize;
        for i in 1..=l_len {
            if i < l_len && longer.groups[i] == longer.groups[run_start] {
                continue;
            }
            let len = i - run_start;
            if len > 1 {
                run_heap.push(Run {
                    orig_start: run_start,
                    len,
                });
            }
            run_start = i;
        }

        let mut inserts: Vec<Option<(usize, u32)>> = vec![None; l_len];
        let mut idx = 0usize;
        while idx < s_len {
            let Some(r) = run_heap.pop() else {
                break;
            };
            let left_len = r.len.div_ceil(2);
            let right_len = r.len - left_len;
            let split_pos = r.orig_start + left_len;
            inserts[split_pos] = Some((shorter.indices[idx], shorter.groups[idx]));
            idx += 1;
            if left_len > 1 {
                run_heap.push(Run {
                    orig_start: r.orig_start,
                    len: left_len,
                });
            }
            if right_len > 1 {
                run_heap.push(Run {
                    orig_start: split_pos,
                    len: right_len,
                });
            }
        }

        let mut m_indices = Vec::with_capacity(l_len + s_len);
        let mut m_groups = Vec::with_capacity(l_len + s_len);
        for (i, ins) in inserts.iter().enumerate() {
            if let Some((ins_idx, ins_grp)) = *ins {
                m_indices.push(ins_idx);
                m_groups.push(ins_grp);
            }
            m_indices.push(longer.indices[i]);
            m_groups.push(longer.groups[i]);
        }

        if idx == s_len {
            return Branch {
                first_order: next_order,
                indices: m_indices,
                groups: m_groups,
            };
        }

        let mut has_run_gt1 = false;
        while idx < s_len {
            let item = shorter.indices[idx];
            let g = shorter.groups[idx];
            let at = if !has_run_gt1 {
                m_indices.len().min(idx * 2 + 1)
            } else {
                let (best_start, best_len) = find_longest_run(&m_groups);
                if best_len > 1 {
                    best_start + best_len.div_ceil(2)
                } else {
                    has_run_gt1 = false;
                    m_indices.len().min(idx * 2 + 1)
                }
            };
            m_indices.insert(at, item);
            m_groups.insert(at, g);
            if !has_run_gt1 {
                let left_same = at > 0 && m_groups[at - 1] == g;
                let right_same = at + 1 < m_groups.len() && m_groups[at + 1] == g;
                if left_same || right_same {
                    has_run_gt1 = true;
                }
            }
            idx += 1;
        }
        return Branch {
            first_order: next_order,
            indices: m_indices,
            groups: m_groups,
        };
    }

    // 重叠分支回退：在紧凑 u32 切片上扫描最长段并插入。
    longer.indices.reserve(s_len);
    longer.groups.reserve(s_len);
    for idx in 0..s_len {
        let (best_start, best_len) = find_longest_run(&longer.groups);
        let at = if best_len > 1 {
            best_start + best_len.div_ceil(2)
        } else {
            longer.indices.len().min(idx * 2 + 1)
        };
        longer.indices.insert(at, shorter.indices[idx]);
        longer.groups.insert(at, shorter.groups[idx]);
    }
    Branch {
        first_order: next_order,
        indices: longer.indices,
        groups: longer.groups,
    }
}

fn merge_siblings(mut branches: Vec<Branch>, seen_small: &mut [bool]) -> Branch {
    if branches.is_empty() {
        return Branch {
            first_order: usize::MAX,
            indices: Vec::new(),
            groups: Vec::new(),
        };
    }
    if branches.len() == 1 {
        return branches.swap_remove(0);
    }
    if branches.iter().all(|b| b.indices.len() == 1) {
        branches.sort_by_key(|b| b.first_order);
        let first_order = branches[0].first_order;
        let mut indices = Vec::with_capacity(branches.len());
        let mut groups = Vec::with_capacity(branches.len());
        for b in branches {
            indices.push(b.indices[0]);
            groups.push(b.groups[0]);
        }
        return Branch {
            first_order,
            indices,
            groups,
        };
    }
    let mut heap = BinaryHeap::from(branches);
    while heap.len() > 1 {
        let Some(a) = heap.pop() else {
            break;
        };
        let Some(b) = heap.pop() else {
            heap.push(a);
            break;
        };
        let (shorter, longer) = if a.indices.len() <= b.indices.len() {
            (a, b)
        } else {
            (b, a)
        };
        heap.push(merge_pair(shorter, longer, seen_small));
    }
    heap.pop().unwrap_or(Branch {
        first_order: usize::MAX,
        indices: Vec::new(),
        groups: Vec::new(),
    })
}

fn insert_trie_path(nodes: &mut Vec<TrieNode>, segments: &[String]) -> usize {
    let mut cur = 0usize;
    for seg in segments {
        if let Some(&next_idx) = nodes[cur].children.get(seg) {
            cur = next_idx;
        } else {
            let next_idx = nodes.len();
            nodes.push(TrieNode {
                children: HashMap::new(),
                child_order: Vec::new(),
                leaves: Vec::new(),
            });
            nodes[cur].children.insert(seg.clone(), next_idx);
            nodes[cur].child_order.push(next_idx);
            cur = next_idx;
        }
    }
    cur
}

fn build_trie(paths: &[Vec<String>]) -> (Vec<TrieNode>, usize) {
    let mut nodes = vec![TrieNode {
        children: HashMap::new(),
        child_order: Vec::new(),
        leaves: Vec::new(),
    }];
    let mut group_codes: HashMap<String, u32> = HashMap::new();

    for (index, path) in paths.iter().enumerate() {
        let cur = if path.len() >= 2 {
            insert_trie_path(&mut nodes, &path[..path.len() - 1])
        } else {
            0
        };
        let group_key = if path.len() >= 2 {
            path[path.len() - 2].clone()
        } else if let Some(first) = path.first() {
            first.clone()
        } else {
            index.to_string()
        };
        let next_code = group_codes.len() as u32;
        let code = *group_codes.entry(group_key).or_insert(next_code);
        nodes[cur].leaves.push((index, code));
    }
    (nodes, group_codes.len())
}

fn run_trie_dispersion(mut nodes: Vec<TrieNode>, group_count: usize, n: usize) -> Vec<usize> {
    let mut seen_small = vec![false; group_count];
    let mut merged: Vec<Option<Branch>> = vec![None; nodes.len()];
    // nodes 按广度/前缀插入序，父节点下标始终小于子节点下标，倒序即合法后序。
    for node_idx in (0..nodes.len()).rev() {
        let child_ids = std::mem::take(&mut nodes[node_idx].child_order);
        let leaves = std::mem::take(&mut nodes[node_idx].leaves);
        let mut branches = Vec::with_capacity(child_ids.len() + leaves.len());
        for cid in child_ids {
            if let Some(branch) = merged[cid].take() {
                if !branch.indices.is_empty() {
                    branches.push(branch);
                }
            }
        }
        for (idx, grp) in leaves {
            branches.push(Branch {
                first_order: idx,
                indices: vec![idx],
                groups: vec![grp],
            });
        }
        merged[node_idx] = Some(merge_siblings(branches, &mut seen_small));
    }
    merged[0]
        .take()
        .map(|b| b.indices)
        .unwrap_or_else(|| (0..n).collect())
}

/// 按祖先路径前缀树打散输入项，返回重排后的原下标序列（0..paths.len()）。
/// 每条路径格式与桌面 `disperseByAncestorPath` 一致：`[root, ..., parent, self_id]`。
pub fn disperse_by_ancestor_path(paths: &[Vec<String>]) -> Vec<usize> {
    let n = paths.len();
    if n <= 2 {
        return (0..n).collect();
    }
    let (nodes, group_count) = build_trie(paths);
    run_trie_dispersion(nodes, group_count, n)
}

/// 紧凑牌组查表打散：传入去重后的祖先路径表（不含叶卡 ID）与每张卡的牌组表下标，
/// 与 `disperse_by_ancestor_path` 语义完全等价，显著降低跨桥 JSON 体积与构建开销。
pub fn disperse_by_deck_table(deck_paths: &[Vec<String>], card_decks: &[usize]) -> Vec<usize> {
    let n = card_decks.len();
    if n <= 2 {
        return (0..n).collect();
    }
    let mut nodes = vec![TrieNode {
        children: HashMap::new(),
        child_order: Vec::new(),
        leaves: Vec::new(),
    }];
    let mut group_codes: HashMap<String, u32> = HashMap::new();
    let mut deck_node = Vec::with_capacity(deck_paths.len());
    let mut deck_group: Vec<Option<u32>> = Vec::with_capacity(deck_paths.len());
    for path in deck_paths {
        let cur = insert_trie_path(&mut nodes, path);
        deck_node.push(cur);
        if let Some(last) = path.last() {
            let next_code = group_codes.len() as u32;
            let code = *group_codes.entry(last.clone()).or_insert(next_code);
            deck_group.push(Some(code));
        } else {
            deck_group.push(None);
        }
    }
    let mut group_count = group_codes.len();
    for (index, &deck_idx) in card_decks.iter().enumerate() {
        let target = deck_node.get(deck_idx).copied().unwrap_or(0);
        let code = match deck_group.get(deck_idx).copied().flatten() {
            Some(c) => c,
            None => {
                let c = group_count as u32;
                group_count += 1;
                c
            }
        };
        nodes[target].leaves.push((index, code));
    }
    run_trie_dispersion(nodes, group_count, n)
}
