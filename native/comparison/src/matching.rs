//! Compare indexed library snapshots without searching an external catalog.
//! A source may contain several copies. Every input index belongs to one row.
use crate::title;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Source {
    Local,
    Spotify,
    Apple,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Track {
    source: Source,
    title: String,
    artist: String,
    album: String,
    duration_ms: Option<u64>,
    isrcs: Vec<String>,
    explicit: Option<bool>,
}

#[derive(Deserialize)]
pub struct Request {
    tracks: Vec<Track>,
    // Indices are scoped to this request. The host revalidates persistent keys.
    decisions: Vec<(usize, usize, bool)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
enum Reason {
    Isrc,
    Metadata,
    Version,
    DifferentIsrc,
    Explicit,
    Duration,
    MissingDuration,
    Credits,
    AlternateTitle,
    Ambiguous,
    Conflict,
}

impl Reason {
    fn automatic(self) -> bool {
        self <= Reason::Metadata
    }
}

#[derive(Serialize, Debug)]
pub struct Group {
    members: Vec<usize>,
    method: Option<Reason>,
    review: Option<(usize, usize, Reason)>,
    manual: Vec<(usize, usize, bool)>,
}

struct Item {
    track: Track,
    artist: String,
    title: title::Title,
    album: String,
}

impl Item {
    fn new(track: Track) -> Self {
        let artists = std::slice::from_ref(&track.artist);
        let mut title = title::parse(&track.title);
        title.base = title::without_guests(&title.base, artists);
        let artist = title::artist_names(artists)
            .into_iter()
            .next()
            .unwrap_or_default();
        let album = title::normalize(&track.album);
        Self {
            track,
            artist,
            title,
            album,
        }
    }

    fn named(&self) -> bool {
        !matches!(
            self.artist.as_str(),
            "" | "unknown" | "unknown artist" | "artista desconocido" | "sin artista"
        ) && !self.title.base.is_empty()
    }

    fn reason(&self, other: &Item) -> Option<Reason> {
        use Reason::*;
        let (a, b) = (&self.track, &other.track);
        let common = a.isrcs.iter().any(|i| b.isrcs.contains(i));
        let same_title = self.title.base == other.title.base;
        let same_artist = self.named() && self.artist == other.artist;
        let delta = a.duration_ms.zip(b.duration_ms).map(|(l, r)| l.abs_diff(r));
        if !common && (!same_artist || !same_title) {
            // A transliteration is a candidate only within the same album.
            return (same_artist
                && !self.album.is_empty()
                && self.album == other.album
                && delta.is_some_and(|d| d <= 1000)
                && (self.title.base.is_ascii() != other.title.base.is_ascii()
                    || title::similar(&self.title.base, &other.title.base)))
            .then_some(AlternateTitle);
        }
        if !title::same_version(&self.title.tags, &other.title.tags) {
            return Some(Version);
        }
        if !common && !a.isrcs.is_empty() && !b.isrcs.is_empty() {
            return Some(DifferentIsrc);
        }
        if a.explicit.zip(b.explicit).is_some_and(|(l, r)| l != r) {
            return Some(Explicit);
        }
        if !same_artist || !same_title || self.title.extras != other.title.extras {
            return Some(Credits);
        }
        match delta {
            None => Some(MissingDuration),
            Some(d) if d > if common { 10_000 } else { 3_000 } => Some(Duration),
            _ if common => Some(Isrc),
            _ => Some(Metadata),
        }
    }
}

fn pair(a: usize, b: usize) -> (usize, usize) {
    (a.min(b), a.max(b))
}

// Collections are tiny after collapsing identical copies. Check every edge
// when joining to keep A↔B and B↔C from silently overruling an A↮C conflict.
struct Clusters {
    root: Vec<usize>,
    members: Vec<Vec<usize>>,
    copies: Vec<Vec<usize>>,
    rejected: HashSet<(usize, usize)>,
}

impl Clusters {
    fn resolve(&self, left: usize, right: usize) -> (usize, usize) {
        pair(self.root[left], self.root[right])
    }

    fn refused(&self, a: usize, b: usize) -> bool {
        self.members[a].iter().any(|&l| {
            self.members[b]
                .iter()
                .any(|&r| self.rejected.contains(&pair(l, r)))
        })
    }

    fn join(&mut self, a: usize, b: usize) {
        if a == b {
            return;
        }
        for item in std::mem::take(&mut self.members[b]) {
            self.root[item] = a;
            self.members[a].push(item);
        }
    }
}

fn copies(items: &[Item]) -> Clusters {
    let n = items.len();
    let mut clusters = Clusters {
        root: (0..n).collect(),
        members: vec![Vec::new(); n],
        copies: vec![Vec::new(); n],
        rejected: HashSet::new(),
    };
    let mut distinct = HashMap::new();
    for (idx, item) in items.iter().enumerate() {
        let t = &item.track;
        let key = (
            t.source,
            &item.artist,
            &item.title.base,
            &item.title.extras,
            &item.title.tags,
            t.duration_ms,
            &t.isrcs,
            t.explicit,
            if t.isrcs.is_empty() { &item.album } else { "" },
        );
        let first = if item.named()
            && t.duration_ms.is_some()
            && (!t.isrcs.is_empty() || !item.album.is_empty())
        {
            *distinct.entry(key).or_insert(idx)
        } else {
            idx
        };
        clusters.root[idx] = first;
        if first == idx {
            clusters.members[idx].push(idx);
        }
        clusters.copies[first].push(idx);
    }
    clusters
}

#[derive(Hash, PartialEq, Eq)]
enum Bucket<'a> {
    Isrc(&'a str),
    Song(&'a str, &'a str),
    AlbumTime(&'a str, &'a str, u64),
}

type Edge = (Reason, usize, usize);

fn candidates(items: &[Item], groups: &Clusters) -> Result<Vec<Edge>, &'static str> {
    let mut buckets: HashMap<Bucket<'_>, Vec<usize>> = HashMap::new();
    let mut edges = Vec::new();
    let mut checked = 0;
    for (i, item) in items.iter().enumerate() {
        if groups.copies[i].is_empty() {
            continue;
        }
        let mut seen = HashSet::new();
        let mut keys = item
            .track
            .isrcs
            .iter()
            .map(|id| Bucket::Isrc(id))
            .collect::<Vec<_>>();
        if item.named() {
            keys.push(Bucket::Song(&item.artist, &item.title.base));
            if let Some(ms) = item.track.duration_ms
                && !item.album.is_empty()
            {
                // Overlapping windows also cover a one-second boundary.
                let sec = ms / 1000;
                keys.push(Bucket::AlbumTime(&item.artist, &item.album, sec));
                keys.push(Bucket::AlbumTime(&item.artist, &item.album, sec + 1));
            }
        }
        for key in keys {
            let list = buckets.entry(key).or_default();
            for &j in list.iter() {
                checked += 1;
                // Bound pathological or corrupt tag sets. Never silently
                // truncate a library and report false absences.
                if checked > 4_000_000 {
                    return Err("dense");
                }
                if items[j].track.source == item.track.source || !seen.insert(j) {
                    continue;
                }
                if let Some(reason) = items[j].reason(item) {
                    edges.push((reason, j, i));
                }
            }
            list.push(i);
        }
    }
    edges.sort_unstable();
    Ok(edges)
}

pub fn compare(request: Request) -> Result<Vec<Group>, &'static str> {
    let items: Vec<_> = request.tracks.into_iter().map(Item::new).collect();
    let mut clusters = copies(&items);
    let mut choices = Vec::new();
    for (a, b, same) in request.decisions {
        if a >= items.len() || b >= items.len() || items[a].track.source == items[b].track.source {
            return Err("decision");
        }
        let (l, r) = clusters.resolve(a, b);
        if !same {
            clusters.rejected.insert((l, r));
        }
        choices.push((l, r, same));
    }
    let edges = candidates(&items, &clusters)?;
    // A strong identifier wins over a text-only candidate, but equal-strength
    // alternatives in the same source must be resolved by a person.
    let mut best = HashMap::new();
    for &(reason, a, b) in &edges {
        if !reason.automatic() {
            break;
        }
        let (l, r) = clusters.resolve(a, b);
        if l == r || clusters.refused(l, r) {
            continue;
        }
        for (from, to) in [(a, b), (b, a)] {
            let entry = best
                .entry((from, items[to].track.source))
                .or_insert((reason, 0));
            if reason == entry.0 {
                entry.1 += 1
            }
        }
    }
    let mut pending = Vec::new();
    for (mut reason, a, b) in edges {
        let (l, r) = clusters.resolve(a, b);
        if l == r || clusters.refused(l, r) {
            continue;
        }
        if reason.automatic() {
            let unique = [(a, b), (b, a)]
                .iter()
                .all(|&(x, y)| best.get(&(x, items[y].track.source)) == Some(&(reason, 1)));
            let consistent = clusters.members[l].iter().all(|&x| {
                clusters.members[r].iter().all(|&y| {
                    items[x].track.source != items[y].track.source
                        && items[x].reason(&items[y]).is_some_and(Reason::automatic)
                })
            });
            if unique && consistent {
                clusters.join(l, r);
                continue;
            }
            reason = if !unique {
                Reason::Ambiguous
            } else {
                Reason::Conflict
            };
        }
        pending.push((reason, a, b));
    }
    // Merge the two reviewed groups after reconstructing the uncontested
    // copies on each side. Explicit rejections took precedence above.
    for &(a, b, same) in &choices {
        if !same {
            continue;
        }
        let (l, r) = clusters.resolve(a, b);
        if clusters.refused(l, r) {
            return Err("contradiction");
        }
        clusters.join(l, r);
    }
    let mut out: Vec<Option<Group>> = clusters
        .members
        .iter()
        .map(|indices| {
            let &first = indices.first()?;
            let method = if indices.len() == 1 {
                None
            } else if indices[1..]
                .iter()
                .all(|&i| items[first].reason(&items[i]) == Some(Reason::Isrc))
            {
                Some(Reason::Isrc)
            } else {
                Some(Reason::Metadata)
            };
            let mut members: Vec<usize> = indices
                .iter()
                .flat_map(|&i| clusters.copies[i].iter().copied())
                .collect();
            members.sort_unstable();
            Some(Group {
                members,
                method,
                review: None,
                manual: vec![],
            })
        })
        .collect();
    for (a, b, same) in choices {
        let (l, r) = clusters.resolve(a, b);
        out[l].as_mut().unwrap().manual.push((a, b, same));
        if l != r {
            out[r].as_mut().unwrap().manual.push((a, b, same))
        }
    }
    // Keep the two sides of a simple review on a single provisional row.
    // A second candidate points to its counterpart without duplicating it.
    let mut taken = vec![false; items.len()];
    for (reason, a, b) in pending {
        let (l, r) = clusters.resolve(a, b);
        if l == r || clusters.refused(l, r) {
            continue;
        }
        let overlaps = clusters.members[l].iter().any(|&x| {
            clusters.members[r]
                .iter()
                .any(|&y| items[x].track.source == items[y].track.source)
        });
        if overlaps && reason != Reason::Conflict {
            continue;
        }
        if !taken[l] && !taken[r] && !overlaps {
            let mut other = out[r].take().unwrap();
            let row = out[l].as_mut().unwrap();
            row.members.append(&mut other.members);
            row.manual.append(&mut other.manual);
            row.review = Some((a, b, reason));
            taken[l] = true;
            taken[r] = true;
        } else {
            for index in [l, r] {
                if !taken[index] {
                    out[index].as_mut().unwrap().review = Some((a, b, reason));
                    taken[index] = true;
                }
            }
        }
    }
    Ok(out.into_iter().flatten().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use Source::*;

    fn track(source: Source, title: &str, ms: u64) -> Track {
        Track {
            source,
            title: title.into(),
            artist: "Café Norte".into(),
            album: "A".into(),
            duration_ms: Some(ms),
            isrcs: vec![],
            explicit: None,
        }
    }
    fn run(tracks: Vec<Track>, decisions: Vec<(usize, usize, bool)>) -> Vec<Group> {
        compare(Request { tracks, decisions }).unwrap()
    }
    #[test]
    fn three_sources_copies_and_credits() {
        let mut b = track(Spotify, "Sol (feat. Dos)", 201000);
        b.artist = "Cafe Norte, Dos".into();
        let rows = run(
            vec![
                track(Local, "Sol", 200000),
                track(Local, "Sol", 200000),
                b,
                track(Apple, "Sól", 203000),
            ],
            vec![],
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].members, vec![0, 1, 2, 3]);
        assert!(rows[0].review.is_none());
    }
    #[test]
    fn non_transitive_times_do_not_auto_merge() {
        let rows = run(
            vec![
                track(Local, "Sol", 200000),
                track(Spotify, "Sol", 203000),
                track(Apple, "Sol", 206000),
            ],
            vec![],
        );
        assert!(rows[0].review.is_some());
    }
    #[test]
    fn versions_both_manual_actions_and_reversal() {
        let songs = || {
            vec![
                track(Local, "Sol", 200000),
                track(Spotify, "Sol", 200000),
                track(Apple, "Sol (En vivo)", 218000),
            ]
        };
        let first = run(songs(), vec![]);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].review, Some((0, 2, Reason::Version)));
        let separate = run(songs(), vec![(0, 2, false)]);
        assert_eq!(separate.len(), 2);
        assert!(
            separate
                .iter()
                .all(|r| r.review.is_none() && r.manual.len() == 1)
        );
        let same = run(songs(), vec![(0, 2, true)]);
        assert_eq!(same.len(), 1);
        assert_eq!(same[0].manual.len(), 1);
        assert!(run(songs(), vec![])[0].review.is_some());
    }
    #[test]
    fn isrc_does_not_override_conflicts() {
        for (time, reason) in [(210000, None), (210001, Some(Reason::Duration))] {
            let mut a = track(Local, "Song", 200000);
            let mut b = track(Spotify, "Song", time);
            a.isrcs = vec!["ARAAA0000001".into()];
            b.isrcs = a.isrcs.clone();
            let result = run(vec![a, b], vec![]);
            assert_eq!(result[0].review.map(|v| v.2), reason);
        }
        let mut a = track(Local, "Song", 200000);
        let mut b = track(Apple, "Song", 200000);
        a.isrcs = vec!["ARAAA0000001".into()];
        b.isrcs = vec!["ARAAA0000002".into()];
        assert_eq!(
            run(vec![a, b], vec![])[0].review.unwrap().2,
            Reason::DifferentIsrc
        );
    }
    #[test]
    fn no_invented_duration_or_arbitrary_choice() {
        let a = track(Local, "Song", 200000);
        let mut b = track(Spotify, "Song", 200000);
        b.duration_ms = None;
        assert_eq!(
            run(vec![a, b], vec![])[0].review.unwrap().2,
            Reason::MissingDuration
        );
        let rows = run(
            vec![
                track(Local, "Song", 200000),
                track(Apple, "Song", 201000),
                track(Apple, "Song", 202000),
            ],
            vec![],
        );
        assert!(
            rows.iter()
                .all(|row| row.review.unwrap().2 == Reason::Ambiguous)
        );
        assert_eq!(rows.iter().map(|g| g.members.len()).sum::<usize>(), 3);
    }
}
