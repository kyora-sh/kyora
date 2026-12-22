use std::collections::{HashMap, HashSet};

const BLOCK: u64 = 512;

/// raw bytes per shard when the count is picked by size
pub const SHARD_BYTES: u64 = 256 * 1024 * 1024;
pub const AUTO_SHARDS: usize = 8;
pub const MAX_SHARDS: usize = 16;

/// one per 256 MiB of files, 1 to 8
pub fn auto_shards(bytes: u64) -> usize {
    bytes.div_ceil(SHARD_BYTES).clamp(1, AUTO_SHARDS as u64) as usize
}

/// a listed entry: `size` is a regular file's, 0 for anything else
#[derive(Clone, Copy, Debug)]
pub struct Item<'a> {
    pub path: &'a str,
    pub dir: bool,
    pub size: u64,
}

impl Item<'_> {
    /// what it adds to a tar: a header, and its data in whole blocks
    pub fn weight(&self) -> u64 {
        BLOCK + self.size.next_multiple_of(BLOCK)
    }
}

/// positions in the listing, in its order, and their tar bytes before compression
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct Shard {
    pub entries: Vec<usize>,
    pub bytes: u64,
}

/// Splits a sorted listing into at most `count` archives of about the same size, biggest first.
/// An entry worth a fair share gets an archive of its own; the rest is cut into contiguous runs.
/// Each archive repeats the listed directories above its entries, so they unpack in any order.
pub fn plan(items: &[Item<'_>], count: usize) -> Vec<Shard> {
    let sum = |entries: &[usize]| entries.iter().map(|&i| items[i].weight()).sum::<u64>();
    let all: Vec<usize> = (0..items.len()).collect();
    let mut bytes = sum(&all);
    if count <= 1 || items.len() <= 1 {
        return vec![Shard {
            entries: all,
            bytes,
        }];
    }

    let mut alone = Vec::new();
    let mut rest = all;
    let mut slots = count.min(items.len());
    while slots > 1 && !rest.is_empty() {
        let share = bytes as f64 / slots as f64;
        let mut big: Vec<usize> = rest
            .iter()
            .copied()
            .filter(|&i| items[i].weight() as f64 >= share)
            .collect();
        if big.is_empty() {
            break;
        }
        if big.len() >= slots && big.len() < rest.len() {
            big.sort_by(|&a, &b| {
                (items[b].weight().cmp(&items[a].weight()))
                    .then_with(|| compare(items[a].path, items[b].path))
            });
            big.truncate(slots - 1);
        }
        let taken: HashSet<usize> = big.iter().copied().collect();
        rest.retain(|i| !taken.contains(i));
        bytes -= sum(&big);
        slots -= big.len();
        alone.extend(big);
    }

    let mut runs = vec![Vec::new(); slots.max(1)];
    let mut before = 0;
    for entry in rest {
        let weight = items[entry].weight();
        let middle = before as f64 + weight as f64 / 2.0;
        let index = (middle * runs.len() as f64 / bytes.max(1) as f64) as usize;
        let last = runs.len() - 1;
        runs[index.min(last)].push(entry);
        before += weight;
    }

    let dirs: HashMap<&str, usize> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| item.dir)
        .map(|(index, item)| (item.path, index))
        .collect();
    let mut shards: Vec<Shard> = alone
        .into_iter()
        .map(|entry| vec![entry])
        .chain(runs.into_iter().filter(|run| !run.is_empty()))
        .map(|run| {
            let entries = with_parents(run, items, &dirs);
            let bytes = sum(&entries);
            Shard { entries, bytes }
        })
        .collect();
    shards.sort_by(|a, b| {
        (b.bytes.cmp(&a.bytes))
            .then_with(|| compare(items[a.entries[0]].path, items[b.entries[0]].path))
    });
    shards
}

fn with_parents(
    mut run: Vec<usize>,
    items: &[Item<'_>],
    dirs: &HashMap<&str, usize>,
) -> Vec<usize> {
    let has: HashSet<usize> = run.iter().copied().collect();
    let mut seen = HashSet::new();
    let mut parents: Vec<usize> = Vec::new();
    for &entry in &run {
        let mut path = items[entry].path;
        while let Some((parent, _)) = path.rsplit_once('/').filter(|(p, _)| !p.is_empty()) {
            if !seen.insert(parent) {
                break;
            }
            parents.extend(dirs.get(parent).filter(|dir| !has.contains(dir)));
            path = parent;
        }
    }
    if !parents.is_empty() {
        run.extend(parents);
        run.sort_unstable();
    }
    run
}

/// the order of JavaScript strings, which the listings are sorted by
fn compare(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1024 * 1024;

    fn file(path: &str, size: u64) -> Item<'_> {
        Item {
            path,
            dir: false,
            size,
        }
    }
    fn dir(path: &str) -> Item<'_> {
        Item {
            path,
            dir: true,
            size: 0,
        }
    }

    #[test]
    fn shards_by_size() {
        for (bytes, count) in [
            (0, 1),
            (256 * MIB, 1),
            (256 * MIB + 1, 2),
            (1025 * MIB, 5),
            (1 << 50, 8),
        ] {
            assert_eq!(auto_shards(bytes), count);
        }
    }

    #[test]
    fn one_shard_keeps_the_listing() {
        let items = [dir("a"), file("a/b", 1), file("c", 513)];
        let whole = Shard {
            entries: vec![0, 1, 2],
            bytes: 512 + 1024 + 1536,
        };
        assert_eq!(plan(&items, 1), [whole]);
        assert_eq!(plan(&[], 4)[0].entries, Vec::<usize>::new());
    }

    #[test]
    fn a_big_file_goes_alone_and_the_rest_in_runs() {
        let items = [
            file("a", MIB),
            file("b", MIB),
            file("big", 100 * MIB),
            file("c", MIB),
            file("d", MIB),
        ];
        let shards = plan(&items, 3);
        let entries: Vec<_> = shards.iter().map(|s| s.entries.clone()).collect();
        assert_eq!(entries, [vec![2], vec![0, 1], vec![3, 4]]);
    }

    #[test]
    fn all_big_entries_fill_every_slot() {
        let items = [
            file("a", MIB),
            file("b", MIB),
            file("c", MIB),
            file("d", MIB),
        ];
        assert_eq!(plan(&items, 4).len(), 4);
        assert_eq!(plan(&items, 16).len(), 4);
        let mut seen: Vec<_> = plan(&items, 3)
            .into_iter()
            .flat_map(|s| s.entries)
            .collect();
        seen.sort_unstable();
        assert_eq!(seen, [0, 1, 2, 3]);
    }

    #[test]
    fn each_shard_carries_the_directories_above_its_entries() {
        let items = [
            dir("d"),
            dir("d/e"),
            file("d/e/a", MIB),
            file("d/e/b", MIB),
            file("x/unlisted", MIB),
        ];
        let shards = plan(&items, 3);
        assert_eq!(shards.len(), 3);
        for shard in shards {
            let paths: Vec<_> = shard.entries.iter().map(|&i| items[i].path).collect();
            assert!(
                [
                    vec!["d", "d/e", "d/e/a"],
                    vec!["d", "d/e", "d/e/b"],
                    vec!["x/unlisted"]
                ]
                .contains(&paths),
                "{paths:?}"
            );
        }
    }
}
