//! Read just the library collection. Do not import playback history or playlists.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Song {
    id: String,
    title: String,
    artist: String,
    album: String,
    duration_ms: Option<u64>,
    isrcs: Vec<String>,
}

#[derive(Deserialize)]
struct SpotifyLibrary {
    tracks: Vec<Saved>,
}

#[derive(Deserialize)]
struct Saved {
    uri: String,
    track: String,
    artist: String,
    album: Option<String>,
    #[serde(alias = "durationMs")]
    duration_ms: Option<u64>,
    isrc: Option<String>,
}

pub fn spotify(data: &[u8]) -> Result<Vec<Song>, &'static str> {
    let library: SpotifyLibrary =
        serde_json::from_slice(data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(data))
            .map_err(|_| "spotify")?;
    let mut seen = HashSet::new();
    let mut songs = Vec::new();
    for item in library.tracks {
        if item.uri.starts_with("spotify:episode:") || item.uri.starts_with("spotify:local:") {
            continue;
        }
        if !item
            .uri
            .strip_prefix("spotify:track:")
            .is_some_and(|id| !id.is_empty())
            || item.track.trim().is_empty()
        {
            return Err("spotify");
        }
        if seen.insert(item.uri.clone()) {
            songs.push(Song {
                id: item.uri,
                title: item.track,
                artist: item.artist,
                album: item.album.unwrap_or_default(),
                duration_ms: item.duration_ms,
                isrcs: item.isrc.into_iter().collect(),
            });
        }
    }
    Ok(songs)
}

#[derive(Deserialize)]
struct MusicLibrary {
    #[serde(rename = "Tracks")]
    tracks: BTreeMap<String, MusicTrack>,
    // A playlist export has a Tracks dictionary too. Never use one to infer
    // absences in the whole library.
    #[serde(rename = "Playlists", default)]
    playlists: Vec<MusicList>,
}

#[derive(Deserialize)]
struct MusicList {
    #[serde(rename = "Master", default)]
    master: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MusicTrack {
    name: Option<String>,
    artist: Option<String>,
    #[serde(rename = "Album Artist")]
    album_artist: Option<String>,
    album: Option<String>,
    #[serde(rename = "Persistent ID")]
    persistent_id: Option<String>,
    #[serde(rename = "Total Time")]
    total_time: Option<u64>,
    #[serde(rename = "ISRC")]
    isrc: Option<String>,
    #[serde(default)]
    podcast: bool,
    #[serde(default)]
    movie: bool,
    #[serde(rename = "Has Video", default)]
    video: bool,
    #[serde(rename = "TV Show", default)]
    tv: bool,
    #[serde(default)]
    audiobook: bool,
}

pub fn apple(data: &[u8]) -> Result<Vec<Song>, &'static str> {
    let library: MusicLibrary = plist::from_bytes(data).map_err(|_| "apple")?;
    if !library.playlists.iter().any(|list| list.master) {
        return Err("playlist");
    }
    let mut songs = Vec::new();
    for (key, item) in library.tracks {
        if item.movie || item.podcast || item.video || item.tv || item.audiobook {
            continue;
        }
        songs.push(Song {
            id: item.persistent_id.unwrap_or(key),
            title: item.name.filter(|s| !s.trim().is_empty()).ok_or("apple")?,
            artist: item.artist.or(item.album_artist).unwrap_or_default(),
            album: item.album.unwrap_or_default(),
            duration_ms: item.total_time,
            isrcs: item.isrc.into_iter().collect(),
        });
    }
    Ok(songs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spotify_account_data_only() {
        let songs = spotify(br#"{"tracks":[{"uri":"spotify:track:sample","artist":"Band","track":"Song","album":"A"},{"uri":"spotify:track:sample","artist":"Band","track":"Song","album":"A"}],"albums":[]}"#).unwrap();
        assert_eq!(songs.len(), 1);
        assert_eq!(songs[0].duration_ms, None);
        assert!(spotify(br#"{"playlists":[]}"#).is_err());
        assert!(spotify(br#"{"tracks":[{"artist":"A"}]}"#).is_err());
    }

    #[test]
    fn xml_reads_songs_not_playlist_items_or_movies() {
        let data = r#"<?xml version="1.0" encoding="UTF-8"?>
          <plist version="1.0"><dict><key>Tracks</key><dict>
          <key>101</key><dict><key>Name</key><string>Mar &amp; sol</string>
          <key>Artist</key><string>Test</string><key>Total Time</key><integer>243000</integer></dict>
          <key>102</key><dict><key>Movie</key><true/></dict></dict>
          <key>Playlists</key><array><dict><key>Master</key><true/></dict></array></dict></plist>"#;
        let songs = apple(data.as_bytes()).unwrap();
        assert_eq!(songs.len(), 1);
        assert_eq!(songs[0].title, "Mar & sol");
        assert_eq!(songs[0].duration_ms, Some(243000));
        assert!(matches!(
            apple(data.replace("Master", "Other").as_bytes()),
            Err("playlist")
        ));
    }
}
