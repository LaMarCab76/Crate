//! Adapted from Spotify AM Sync f057e9c, crates/core/src/matching/title.rs (MIT).
//! Titles and artists as the matcher compares them.
//!
//! A title splits into the song's name and its version labels: «Africa -
//! Remastered 2011» on Spotify and «Africa (2011 Remaster)» on Apple Music
//! are the same song in the same version; «Africa (Live)» is the same song
//! in another. The labels are recognized in Spanish and English. Guests
//! («feat. …»), soundtrack notes («From "Frozen"») and «Bonus Track» say
//! nothing about the recording and are dropped. Anything else in brackets or
//! after a dash is kept apart, so «Hold On (Change Your Mind)» and «Hold On»
//! share their name but not their whole title.

use unicode_normalization::UnicodeNormalization;
use unicode_normalization::char::is_combining_mark;

/// Lowercase, without accents or punctuation, with `&`, `+`, «y» and «n» as
/// «and» and «Pt.»/«Parte» as «part», one space between words. Letters of
/// any script are kept: 恋するフォーチュンクッキー stays itself.
pub fn normalize(text: &str) -> String {
    let folded: String = text
        .nfkd()
        .filter(|c| !is_combining_mark(*c))
        .flat_map(char::to_lowercase)
        .collect();
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let flush = |word: &mut String, words: &mut Vec<String>| {
        if !word.is_empty() {
            words.push(std::mem::take(word));
        }
    };
    for c in folded.chars() {
        match c {
            // «Don't» and «Dont» are the same word.
            '\'' | '’' | '‘' | '`' | '´' | 'ʼ' => {}
            '&' | '+' => {
                flush(&mut word, &mut words);
                words.push("and".into());
            }
            c if c.is_alphanumeric() => word.push(c),
            _ => flush(&mut word, &mut words),
        }
    }
    flush(&mut word, &mut words);
    words
        .into_iter()
        .map(|word| match word.as_str() {
            "y" | "n" => "and".to_owned(),
            "pt" | "parte" => "part".to_owned(),
            _ => word,
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// What a version label says about the recording.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Kind {
    Live,
    Remaster,
    Acoustic,
    Remix,
    /// Mixed into a DJ set.
    Mixed,
    RadioEdit,
    Single,
    AlbumVersion,
    Instrumental,
    Demo,
    SpedUp,
    Slowed,
    /// Recorded again by the artist («Taylor's Version»).
    Rerecorded,
    Extended,
    Edit,
    Mono,
    Stereo,
    Acapella,
    Karaoke,
    Orchestral,
    Piano,
    /// Sung in another language («Versión en español»).
    Language,
}

/// One version label: its kind and, when the label says, which one (the
/// remaster's year, the remixer, where it was played live, the language).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Tag {
    pub kind: Kind,
    pub detail: Option<String>,
}

/// A title taken apart.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Title {
    /// The song's name as written, without labels or guests: what a search
    /// looks for.
    pub search: String,
    /// The same, normalized: what tells two songs apart.
    pub base: String,
    /// Other bracketed or dashed parts, normalized, in order.
    pub extras: Vec<String>,
    /// The version labels, one per kind, by kind.
    pub tags: Vec<Tag>,
    /// The labels as written («Remastered 2011»), for the reasons.
    pub labels: Vec<String>,
}

/// Where the bracket that closes at the end of `text` opens.
fn opening(text: &str, open: char, close: char) -> Option<usize> {
    let mut depth = 0usize;
    for (index, c) in text.char_indices().rev() {
        if c == close {
            depth += 1;
        } else if c == open {
            depth = depth.checked_sub(1)?;
            if depth == 0 {
                return Some(index);
            }
        }
    }
    None
}

/// The text before and after the last spaced dash: «Song - Live».
fn last_dash(text: &str) -> Option<(&str, &str)> {
    [" - ", " – ", " — "]
        .iter()
        .filter_map(|dash| text.rfind(dash).map(|at| (at, dash.len())))
        .max_by_key(|(at, _)| *at)
        .map(|(at, length)| (&text[..at], &text[at + length..]))
}

/// The text before the first of `markers` (matched without case), if any
/// comes after something.
fn cut_at<'a>(text: &'a str, markers: &[&str]) -> &'a str {
    let lower = text.to_ascii_lowercase();
    markers
        .iter()
        .filter_map(|marker| lower.find(marker))
        .filter(|at| *at > 0)
        .min()
        .map_or(text, |at| &text[..at])
}

/// What a bracketed or dashed part is.
enum Part {
    /// Says nothing about the recording.
    Neutral,
    /// «Pt. 2»: part of the name.
    Name(String),
    Tags(Vec<Tag>),
    Extra(String),
}

const GUEST_WORDS: &[&str] = &["feat", "ft", "featuring", "with", "con", "prod", "produced"];
/// Words that, alone, make a part neutral: «Bonus Track», «Clean», «Original Mix».
const NEUTRAL_WORDS: &[&str] = &[
    "bonus",
    "track",
    "hidden",
    "clean",
    "explicit",
    "version",
    "original",
    "mix",
    "deluxe",
    "edition",
    "expanded",
    "anniversary",
    "super",
];
const NEUTRAL_MARKERS: &[&str] = &[
    "bonus",
    "hidden",
    "clean",
    "explicit",
    "original",
    "deluxe",
    "expanded",
    "anniversary",
];
const LANGUAGES: &[(&str, &str)] = &[
    ("spanish", "es"),
    ("espanol", "es"),
    ("castellano", "es"),
    ("english", "en"),
    ("ingles", "en"),
    ("portuguese", "pt"),
    ("portugues", "pt"),
    ("japanese", "ja"),
    ("japones", "ja"),
    ("korean", "ko"),
    ("coreano", "ko"),
    ("french", "fr"),
    ("frances", "fr"),
    ("italian", "it"),
    ("italiano", "it"),
    ("german", "de"),
    ("aleman", "de"),
    ("chinese", "zh"),
    ("chino", "zh"),
];

fn part(raw: &str) -> Part {
    let text = normalize(raw);
    let words: Vec<&str> = text.split(' ').filter(|word| !word.is_empty()).collect();
    let Some(first) = words.first() else {
        return Part::Neutral;
    };
    if GUEST_WORDS.contains(first) {
        return Part::Neutral;
    }
    let has = |phrase: &str| format!(" {text} ").contains(&format!(" {phrase} "));
    if text.starts_with("from ")
        || text.starts_with("de la pelicula")
        || text.starts_with("del film")
        || text.starts_with("tema de")
        || has("soundtrack")
        || has("motion picture")
        || has("banda sonora")
    {
        return Part::Neutral;
    }
    if words.iter().all(|word| NEUTRAL_WORDS.contains(word))
        && words.iter().any(|word| NEUTRAL_MARKERS.contains(word))
    {
        return Part::Neutral;
    }
    if let ["part" | "vol" | "volume", number] = words.as_slice() {
        return Part::Name(format!("part {number}"));
    }
    let tags = tags(&text, &words);
    if tags.is_empty() {
        Part::Extra(text)
    } else {
        Part::Tags(tags)
    }
}

/// The version labels in a normalized part.
fn tags(text: &str, words: &[&str]) -> Vec<Tag> {
    let has = |phrase: &str| format!(" {text} ").contains(&format!(" {phrase} "));
    let starts = |prefix: &str| words.iter().any(|word| word.starts_with(prefix));
    let year = words.iter().find(|word| {
        word.len() == 4
            && (word.starts_with("19") || word.starts_with("20"))
            && word.bytes().all(|b| b.is_ascii_digit())
    });
    let after = |markers: &[&str]| {
        markers.iter().find_map(|marker| {
            let at = format!(" {text} ").find(&format!(" {marker} "))?;
            let rest = text.get(at + marker.len()..)?.trim();
            (!rest.is_empty()).then(|| rest.to_owned())
        })
    };
    let mut found: Vec<Tag> = Vec::new();
    let mut add = |kind: Kind, detail: Option<String>| {
        if !found.iter().any(|tag| tag.kind == kind) {
            found.push(Tag { kind, detail });
        }
    };
    if has("live")
        || has("en vivo")
        || has("ao vivo")
        || has("en directo")
        || has("en concierto")
        || has("in concert")
        || has("unplugged")
    {
        add(
            Kind::Live,
            after(&[
                "live at",
                "live from",
                "live in",
                "en vivo en",
                "en vivo desde",
                "en vivo de",
                "ao vivo em",
                "en directo en",
                "en directo desde",
            ]),
        );
    }
    if starts("remaster") {
        add(Kind::Remaster, year.map(|year| (*year).to_owned()));
    }
    if has("acoustic") || starts("acustic") || has("acoustique") || has("unplugged") {
        add(Kind::Acoustic, None);
    }
    let radio = has("radio edit")
        || has("radio version")
        || has("radio mix")
        || has("version radio")
        || has("radio cut");
    if radio {
        add(Kind::RadioEdit, None);
    }
    let single = has("single version")
        || has("single edit")
        || has("single mix")
        || has("version single")
        || text == "single";
    if single {
        add(Kind::Single, None);
    }
    let album = has("album version")
        || has("lp version")
        || has("version album")
        || has("version del album")
        || has("album mix");
    if album {
        add(Kind::AlbumVersion, None);
    }
    let extended = starts("extended") || starts("extendid");
    if extended {
        add(Kind::Extended, None);
    }
    // A remix: «David Guetta Remix», «Remix», «Club Mix»; not the mixes
    // above, nor «Original Mix».
    if let Some(at) = words
        .iter()
        .position(|word| matches!(*word, "remix" | "rmx" | "remixed" | "mix"))
    {
        let plain_mix =
            words[at] == "mix" && (radio || single || album || extended || has("original mix"));
        if !plain_mix {
            let by: Vec<&str> = words[..at]
                .iter()
                .copied()
                .filter(|word| !matches!(*word, "the" | "official" | "and"))
                .collect();
            let by = by.join(" ");
            add(
                Kind::Remix,
                (!by.is_empty())
                    .then_some(by)
                    .or_else(|| after(&["remix by", "remixed by", "remix de"])),
            );
        }
    }
    if has("mixed") {
        add(Kind::Mixed, None);
    }
    if has("instrumental") {
        add(Kind::Instrumental, None);
    }
    if has("demo") {
        add(Kind::Demo, None);
    }
    if has("sped up") || has("speed up") || has("spedup") || has("nightcore") {
        add(Kind::SpedUp, None);
    }
    if starts("slowed") || has("reverb") {
        add(Kind::Slowed, None);
    }
    if has("taylors version")
        || has("re recorded")
        || has("rerecorded")
        || has("re record")
        || starts("regrabad")
    {
        add(Kind::Rerecorded, None);
    }
    if has("edit") && !radio && !single {
        add(Kind::Edit, None);
    }
    if has("mono") {
        add(Kind::Mono, None);
    }
    if has("stereo") {
        add(Kind::Stereo, None);
    }
    if has("acapella") || has("acappella") || has("a cappella") || has("a capella") {
        add(Kind::Acapella, None);
    }
    if has("karaoke") {
        add(Kind::Karaoke, None);
    }
    if has("orchestral") || has("orquestal") || has("symphonic") || starts("sinfonic") {
        add(Kind::Orchestral, None);
    }
    if has("piano version") || has("version piano") || has("piano solo") || text == "piano" {
        add(Kind::Piano, None);
    }
    if (has("version") || matches!(words.first(), Some(&"en") | Some(&"in")))
        && let Some((_, code)) = LANGUAGES.iter().find(|(word, _)| words.contains(word))
    {
        add(Kind::Language, Some((*code).to_owned()));
    }
    found
}

/// Takes a title apart. Only the end is looked at, so «(I Can't Get No)
/// Satisfaction» keeps its brackets in the name.
pub fn parse(title: &str) -> Title {
    let mut rest = title.trim();
    let mut parts: Vec<&str> = Vec::new();
    for _ in 0..8 {
        let trimmed = rest.trim_end();
        let bracket = match trimmed.chars().last() {
            Some(')') => Some(('(', ')')),
            Some(']') => Some(('[', ']')),
            Some('}') => Some(('{', '}')),
            _ => None,
        };
        if let Some((open, close)) = bracket {
            let Some(start) = opening(trimmed, open, close) else {
                break;
            };
            let before = trimmed[..start].trim_end();
            if before.is_empty() {
                break;
            }
            parts.push(trimmed[start + open.len_utf8()..trimmed.len() - close.len_utf8()].trim());
            // «Song - (Live)»: the dash goes with the bracket.
            rest = before
                .strip_suffix(['-', '–', '—'])
                .map_or(before, str::trim_end);
            continue;
        }
        match last_dash(trimmed) {
            Some((before, after)) if !before.trim().is_empty() && !after.trim().is_empty() => {
                parts.push(after.trim());
                rest = before.trim_end();
            }
            _ => break,
        }
    }
    let name = cut_at(rest, &[" feat. ", " feat ", " ft. ", " ft ", " featuring "]).trim();
    let whole = title;
    let mut title = Title {
        search: name.to_owned(),
        base: normalize(name),
        ..Title::default()
    };
    // From the end inwards: put them back in reading order.
    for raw in parts.into_iter().rev() {
        match part(raw) {
            Part::Neutral => {}
            Part::Name(words) => {
                title.base = format!("{} {words}", title.base).trim().to_owned();
            }
            Part::Extra(text) => title.extras.push(text),
            Part::Tags(tags) => {
                title.labels.push(raw.to_owned());
                for tag in tags {
                    if !title.tags.iter().any(|known| known.kind == tag.kind) {
                        title.tags.push(tag);
                    }
                }
            }
        }
    }
    title.tags.sort_by_key(|tag| tag.kind);
    if title.base.is_empty() {
        // Nothing but brackets: compare the whole thing.
        title.base = normalize(whole);
        title.search = whole.trim().to_owned();
    }
    title
}

/// Whether two titles are the same version: the same kinds of labels, and
/// the same details where both say one (a remaster «2011» against one
/// without a year counts as the same).
pub fn same_version(a: &[Tag], b: &[Tag]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(a, b)| {
            a.kind == b.kind
                && match (&a.detail, &b.detail) {
                    (Some(a), Some(b)) => a == b,
                    _ => true,
                }
        })
}

const SEPARATORS: &[&str] = &[
    ", ",
    " & ",
    " and ",
    " y ",
    " x ",
    " × ",
    " feat. ",
    " feat ",
    " ft. ",
    " ft ",
    " featuring ",
    " with ",
    " + ",
    " / ",
    "; ",
    " vs. ",
    " vs ",
];

/// The artists in a list as the services give it («Calvin Harris & Dua
/// Lipa» on Apple Music, two names on Spotify), one name each, as written.
pub fn split_artists(artists: &[String]) -> Vec<String> {
    let mut names = Vec::new();
    for entry in artists {
        let mut rest = entry.as_str();
        loop {
            let lower = rest.to_ascii_lowercase();
            let next = SEPARATORS
                .iter()
                .filter_map(|separator| lower.find(separator).map(|at| (at, separator.len())))
                .min();
            match next {
                Some((at, length)) => {
                    names.push(rest[..at].trim().to_owned());
                    rest = &rest[at + length..];
                }
                None => {
                    names.push(rest.trim().to_owned());
                    break;
                }
            }
        }
    }
    names.retain(|name| !name.is_empty());
    names
}

/// The artists, normalized, without a leading «the», each once.
pub fn artist_names(artists: &[String]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for name in split_artists(artists) {
        let name = normalize(&name);
        let name = name.strip_prefix("the ").map(str::to_owned).unwrap_or(name);
        if !name.is_empty() && !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

/// A normalized name without the guests written into it, unbracketed, at
/// its end: Spotify's «Stateside + Zara Larsson» is Apple's «Stateside (with
/// Zara Larsson)» (11/12/2026). Only an artist credited on the song itself,
/// after the main one, is cut, so «Me & You» stays itself.
pub fn without_guests(base: &str, artists: &[String]) -> String {
    let guests: Vec<String> = artist_names(artists).into_iter().skip(1).collect();
    let mut name = base.to_owned();
    'cut: loop {
        for guest in &guests {
            for written in [guest.clone(), format!("the {guest}")] {
                for joint in ["and", "with", "x", "con"] {
                    if let Some(rest) = name
                        .strip_suffix(&format!(" {joint} {written}"))
                        .filter(|rest| !rest.is_empty())
                    {
                        name = rest.to_owned();
                        continue 'cut;
                    }
                }
            }
        }
        return name;
    }
}

/// The main artist, as written: what a search looks for.
#[cfg(test)]
pub fn main_artist(artists: &[String]) -> String {
    split_artists(artists)
        .into_iter()
        .next()
        .unwrap_or_default()
}

/// Whether the main artist of one is among the artists of the other.
#[cfg(test)]
pub fn same_artist(a: &[String], b: &[String]) -> bool {
    let (a, b) = (artist_names(a), artist_names(b));
    a.first().is_some_and(|main| b.contains(main)) || b.first().is_some_and(|main| a.contains(main))
}

/// Whether both have exactly the same artists, in any order.
#[cfg(test)]
pub fn same_artists(a: &[String], b: &[String]) -> bool {
    let (mut a, mut b) = (artist_names(a), artist_names(b));
    a.sort();
    b.sort();
    a == b
}

fn distance(a: &[char], b: &[char]) -> usize {
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut current = vec![i + 1; b.len() + 1];
        for (j, cb) in b.iter().enumerate() {
            current[j + 1] = (previous[j] + usize::from(ca != cb))
                .min(previous[j + 1] + 1)
                .min(current[j] + 1);
        }
        previous = current;
    }
    previous[b.len()]
}

/// Whether two normalized names are alike without being equal: one is the
/// other with more words after it, or they differ in a fifth of their
/// letters at most.
pub fn similar(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() || a == b {
        return false;
    }
    let extends = |long: &str, short: &str| {
        long.strip_prefix(short)
            .is_some_and(|rest| rest.starts_with(' '))
    };
    if extends(a, b) || extends(b, a) {
        return true;
    }
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let longest = a.len().max(b.len());
    longest >= 5 && distance(&a, &b) * 5 <= longest
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(title: &str) -> Vec<Kind> {
        parse(title).tags.iter().map(|tag| tag.kind).collect()
    }

    #[test]
    fn normalizing_drops_accents_case_and_punctuation() {
        assert_eq!(normalize("Canción Animal"), "cancion animal");
        assert_eq!(normalize("Don't Stop Me Now!"), "dont stop me now");
        assert_eq!(normalize("Don’t Stop Me Now"), "dont stop me now");
        assert_eq!(normalize("Romeo & Julieta"), normalize("Romeo y Julieta"));
        assert_eq!(normalize("Rock 'n' Roll"), "rock and roll");
        assert_eq!(
            normalize("Bohemian Rhapsody, Pt. 2"),
            "bohemian rhapsody part 2"
        );
        assert_eq!(
            normalize("恋するフォーチュンクッキー"),
            normalize("恋するフォーチュンクッキー")
        );
        assert!(!normalize("恋するフォーチュンクッキー").is_empty());
        assert_eq!(normalize("ＡＢＣ"), "abc");
    }

    #[test]
    fn spotify_and_apple_write_the_same_version_differently() {
        let spotify = parse("Africa - Remastered 2011");
        let apple = parse("Africa (2011 Remaster)");
        assert_eq!(spotify.base, "africa");
        assert_eq!(apple.base, "africa");
        assert!(same_version(&spotify.tags, &apple.tags));
        assert_eq!(spotify.tags[0].detail.as_deref(), Some("2011"));
        assert!(same_version(
            &parse("Hello - Live").tags,
            &parse("Hello (Live)").tags
        ));
        assert!(same_version(
            &parse("Hello - Radio Edit").tags,
            &parse("Hello [Radio Edit]").tags
        ));
    }

    #[test]
    fn versions_are_recognized_in_spanish_and_english() {
        assert_eq!(kinds("Persiana Americana - En Vivo"), [Kind::Live]);
        assert_eq!(
            kinds("Persiana Americana (Remasterizado 2007)"),
            [Kind::Remaster]
        );
        assert_eq!(kinds("Zombie (Acoustic Version)"), [Kind::Acoustic]);
        assert_eq!(kinds("Zombie - Versión Acústica"), [Kind::Acoustic]);
        assert_eq!(kinds("Titanium (David Guetta Remix)"), [Kind::Remix]);
        assert_eq!(
            parse("Titanium (David Guetta Remix)").tags[0]
                .detail
                .as_deref(),
            Some("david guetta")
        );
        assert_eq!(kinds("Song - Radio Edit"), [Kind::RadioEdit]);
        assert_eq!(kinds("Song - Radio Mix"), [Kind::RadioEdit]);
        assert_eq!(kinds("Song - Single Version"), [Kind::Single]);
        assert_eq!(kinds("Song - Album Version"), [Kind::AlbumVersion]);
        assert_eq!(kinds("Song (Instrumental)"), [Kind::Instrumental]);
        assert_eq!(kinds("Song - Demo"), [Kind::Demo]);
        assert_eq!(kinds("Song (Sped Up)"), [Kind::SpedUp]);
        assert_eq!(kinds("Song (Slowed + Reverb)"), [Kind::Slowed]);
        assert_eq!(kinds("Love Story (Taylor's Version)"), [Kind::Rerecorded]);
        assert_eq!(kinds("Song - Extended Mix"), [Kind::Extended]);
        assert_eq!(kinds("Despacito (Versión en Inglés)"), [Kind::Language]);
        assert_eq!(
            kinds("Song - Live at Wembley / Remastered 2011"),
            [Kind::Live, Kind::Remaster]
        );
        assert_eq!(kinds("Song (MTV Unplugged)"), [Kind::Live, Kind::Acoustic]);
        assert_eq!(
            kinds("Song - 2009 Mono Remaster"),
            [Kind::Remaster, Kind::Mono]
        );
    }

    #[test]
    fn guests_soundtracks_and_bonus_tracks_are_not_versions() {
        let title = parse("Shallow (feat. Bradley Cooper) - From \"A Star Is Born\" Soundtrack");
        assert_eq!(title.base, "shallow");
        assert!(title.tags.is_empty());
        assert!(title.extras.is_empty());
        assert_eq!(parse("Let It Go (From \"Frozen\")").base, "let it go");
        assert_eq!(parse("Song - Bonus Track").base, "song");
        assert!(parse("Song - Original Mix").tags.is_empty());
        assert!(parse("Song (Clean)").tags.is_empty());
        assert_eq!(parse("Despacito feat. Daddy Yankee").base, "despacito");
        assert_eq!(parse("Peaches (with Daniel Caesar)").base, "peaches");
        assert_eq!(parse("Song (con Wos)").base, "song");
    }

    #[test]
    fn other_parts_are_kept_apart() {
        let title = parse("Hold On (Change Your Mind)");
        assert_eq!(title.base, "hold on");
        assert_eq!(title.extras, ["change your mind"]);
        assert_eq!(parse("Hold On - Change Your Mind").extras, title.extras);
        assert_eq!(
            parse("(I Can't Get No) Satisfaction").base,
            "i cant get no satisfaction"
        );
        assert_eq!(
            parse("Bohemian Rhapsody (Pt. 2)").base,
            "bohemian rhapsody part 2"
        );
        assert_ne!(parse("Song (Part 1)").base, parse("Song (Part 2)").base);
        assert_eq!(parse("(Live)").base, "live");
        assert_eq!(parse("Song - (Live)").tags.len(), 1);
    }

    #[test]
    fn only_guests_of_the_song_are_cut_from_its_name() {
        let artists = |names: &[&str]| {
            names
                .iter()
                .map(|name| (*name).to_owned())
                .collect::<Vec<_>>()
        };
        let stateside = parse("Stateside + Zara Larsson").base;
        assert_eq!(
            without_guests(&stateside, &artists(&["PinkPantheress", "Zara Larsson"])),
            "stateside"
        );
        // Apple puts the guest in the artist.
        assert_eq!(
            without_guests(&stateside, &artists(&["PinkPantheress & Zara Larsson"])),
            "stateside"
        );
        assert_eq!(
            without_guests("song with a x the b", &artists(&["Main", "A", "The B"])),
            "song"
        );
        // Not credited on the song, or the main artist: kept.
        assert_eq!(
            without_guests(&stateside, &artists(&["PinkPantheress"])),
            "stateside and zara larsson"
        );
        assert_eq!(
            without_guests("me and you", &artists(&["You", "Someone"])),
            "me and you"
        );
        assert_eq!(
            without_guests("zara larsson", &artists(&["X", "Zara Larsson"])),
            "zara larsson"
        );
    }

    #[test]
    fn versions_compare_by_kind_and_detail() {
        let tags = |title: &str| parse(title).tags;
        assert!(same_version(&tags("Song"), &tags("Song (feat. X)")));
        assert!(!same_version(&tags("Song"), &tags("Song - Remastered")));
        assert!(same_version(
            &tags("Song - Remastered"),
            &tags("Song (2011 Remaster)")
        ));
        assert!(!same_version(
            &tags("Song - Remastered 2009"),
            &tags("Song (2011 Remaster)")
        ));
        assert!(!same_version(
            &tags("Song (A Remix)"),
            &tags("Song (B Remix)")
        ));
        assert!(same_version(&tags("Song (Remix)"), &tags("Song (B Remix)")));
        assert!(!same_version(
            &tags("Song - Live"),
            &tags("Song - Live Acoustic")
        ));
        assert!(!same_version(
            &tags("Song - Live at Wembley"),
            &tags("Song (Live at Madison Square Garden)")
        ));
    }

    #[test]
    fn artists_split_the_same_way_on_both_services() {
        let spotify = ["Calvin Harris".to_owned(), "Dua Lipa".to_owned()];
        let apple = ["Calvin Harris & Dua Lipa".to_owned()];
        assert_eq!(artist_names(&spotify), artist_names(&apple));
        assert!(same_artist(&spotify, &apple));
        assert!(same_artists(&spotify, &apple));
        assert_eq!(main_artist(&apple), "Calvin Harris");
        assert!(same_artist(
            &["Simon & Garfunkel".to_owned()],
            &["Simon & Garfunkel".to_owned()]
        ));
        assert!(same_artist(
            &["The Beatles".to_owned()],
            &["Beatles".to_owned()]
        ));
        assert!(same_artist(
            &["Major Lazer".to_owned(), "DJ Snake".to_owned()],
            &["Major Lazer feat. DJ Snake".to_owned()]
        ));
        // The guest first on one side still counts.
        assert!(same_artist(
            &["Dua Lipa".to_owned(), "Calvin Harris".to_owned()],
            &apple
        ));
        assert!(!same_artists(
            &["Major Lazer".to_owned()],
            &["Major Lazer feat. DJ Snake".to_owned()]
        ));
        // A cover is another artist.
        assert!(!same_artist(&["Toto".to_owned()], &["Weezer".to_owned()]));
        assert!(same_artist(
            &["Bizarrap".to_owned(), "Shakira".to_owned()],
            &["Bizarrap & Shakira".to_owned()]
        ));
    }

    #[test]
    fn similar_names() {
        assert!(similar("hold on", "hold on change your mind"));
        assert!(similar("its my life", "it s my life"));
        assert!(!similar("hello", "goodbye"));
        assert!(!similar("song", "song"));
        assert!(!similar(
            "koisuru fortune cookie",
            "恋するフォーチュンクッキー"
        ));
    }
}
