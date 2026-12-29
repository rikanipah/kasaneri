//! 树打散算法随机树差分测试：核验大顶堆快径与朴素参考及紧凑查表入口 100% 等价。
use kn_domain::dispersion::{disperse_by_ancestor_path, disperse_by_deck_table};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

#[derive(Clone, Eq, PartialEq)]
struct NaiveBranch {
    first_order: usize,
    indices: Vec<usize>,
    groups: Vec<u32>,
}

impl Ord for NaiveBranch {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .indices
            .len()
            .cmp(&self.indices.len())
            .then_with(|| other.first_order.cmp(&self.first_order))
    }
}
impl PartialOrd for NaiveBranch {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn find_longest_run(groups: &[u32]) -> (usize, usize) {
    let (mut best_start, mut best_len, mut run_start) = (0, 1, 0);
    for i in 1..=groups.len() {
        if i < groups.len() && groups[i] == groups[run_start] {
            continue;
        }
        if i - run_start > best_len {
            best_len = i - run_start;
            best_start = run_start;
        }
        run_start = i;
    }
    (best_start, best_len)
}

fn naive_merge_pair(shorter: NaiveBranch, longer: NaiveBranch) -> NaiveBranch {
    let (mut indices, mut groups) = (longer.indices, longer.groups);
    for (k, (&item, &g)) in shorter.indices.iter().zip(&shorter.groups).enumerate() {
        let (best_start, best_len) = find_longest_run(&groups);
        let at = if best_len > 1 {
            best_start + best_len.div_ceil(2)
        } else {
            indices.len().min(k * 2 + 1)
        };
        indices.insert(at, item);
        groups.insert(at, g);
    }
    NaiveBranch {
        first_order: shorter.first_order.min(longer.first_order),
        indices,
        groups,
    }
}

fn naive_disperse(paths: &[Vec<String>]) -> Vec<usize> {
    let n = paths.len();
    if n <= 2 {
        return (0..n).collect();
    }
    let mut children: Vec<HashMap<String, usize>> = vec![HashMap::new()];
    let mut order: Vec<Vec<usize>> = vec![Vec::new()];
    let mut leaves: Vec<Vec<(usize, u32)>> = vec![Vec::new()];
    let mut group_codes: HashMap<String, u32> = HashMap::new();
    for (idx, path) in paths.iter().enumerate() {
        let mut cur = 0usize;
        if path.len() >= 2 {
            for seg in &path[..path.len() - 1] {
                if let Some(&next) = children[cur].get(seg) {
                    cur = next;
                } else {
                    let next = children.len();
                    children.push(HashMap::new());
                    order.push(Vec::new());
                    leaves.push(Vec::new());
                    children[cur].insert(seg.clone(), next);
                    order[cur].push(next);
                    cur = next;
                }
            }
        }
        let key = if path.len() >= 2 {
            path[path.len() - 2].clone()
        } else {
            path.first().cloned().unwrap_or_else(|| idx.to_string())
        };
        let next_code = group_codes.len() as u32;
        let code = *group_codes.entry(key).or_insert(next_code);
        leaves[cur].push((idx, code));
    }
    let mut merged: Vec<Option<NaiveBranch>> = vec![None; children.len()];
    for node_idx in (0..children.len()).rev() {
        let mut branches: Vec<NaiveBranch> = order[node_idx]
            .iter()
            .filter_map(|&cid| merged[cid].take().filter(|b| !b.indices.is_empty()))
            .collect();
        for &(idx, grp) in &leaves[node_idx] {
            branches.push(NaiveBranch {
                first_order: idx,
                indices: vec![idx],
                groups: vec![grp],
            });
        }
        let out = if branches.len() <= 1 {
            branches.pop()
        } else if branches.iter().all(|b| b.indices.len() == 1) {
            branches.sort_by_key(|b| b.first_order);
            Some(NaiveBranch {
                first_order: branches[0].first_order,
                indices: branches.iter().map(|b| b.indices[0]).collect(),
                groups: branches.iter().map(|b| b.groups[0]).collect(),
            })
        } else {
            let mut heap = BinaryHeap::from(branches);
            while heap.len() > 1 {
                if let (Some(a), Some(b)) = (heap.pop(), heap.pop()) {
                    let (s, l) = if a.indices.len() <= b.indices.len() {
                        (a, b)
                    } else {
                        (b, a)
                    };
                    heap.push(naive_merge_pair(s, l));
                }
            }
            heap.pop()
        };
        merged[node_idx] = out;
    }
    merged[0].take().map(|b| b.indices).unwrap_or_default()
}

#[test]
fn fast_heap_dispersion_matches_naive_and_deck_table() {
    let mut seed = 0x9E37_79B9_7F4A_7C15_u64;
    let mut next_rand = || -> usize {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((seed >> 33) & 0x7fff_ffff) as usize
    };
    for case in 0..100 {
        let count = 3 + (next_rand() % 80);
        let mut paths = Vec::with_capacity(count);
        let mut deck_paths: Vec<Vec<String>> = Vec::new();
        let mut deck_index: HashMap<Vec<String>, usize> = HashMap::new();
        let mut card_decks = Vec::with_capacity(count);
        for i in 0..count {
            let depth = 1 + (next_rand() % 4);
            let mut prefix = Vec::with_capacity(depth);
            for d in 0..depth {
                prefix.push(format!("n{d}_{}", next_rand() % (2 + (case % 5))));
            }
            let d_idx = *deck_index.entry(prefix.clone()).or_insert_with(|| {
                let idx = deck_paths.len();
                deck_paths.push(prefix.clone());
                idx
            });
            card_decks.push(d_idx);
            prefix.push(format!("card_{i}"));
            paths.push(prefix);
        }
        let fast = disperse_by_ancestor_path(&paths);
        assert_eq!(fast, naive_disperse(&paths), "mismatch on case {case}");
        assert_eq!(
            fast,
            disperse_by_deck_table(&deck_paths, &card_decks),
            "deck_table mismatch on case {case}"
        );
    }
}
