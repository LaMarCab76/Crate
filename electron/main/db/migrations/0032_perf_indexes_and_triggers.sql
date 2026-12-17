-- Performance indexes, redundant index cleanup, FTS5 update-column scoping,
-- and incremental statistics/metrics triggers.

-- =============================================================================
-- 1. Missing indexes for hot queries and FK cascades
-- =============================================================================
CREATE INDEX IF NOT EXISTS idx_tracks_folder
    ON tracks(folder_id);

CREATE INDEX IF NOT EXISTS idx_tracks_date_added
    ON tracks(date_added DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_library_scan_events_occurred
    ON library_scan_events(occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_duplicate_candidates_high
    ON duplicate_candidates(track_high_id);

-- =============================================================================
-- 2. Drop indexes strictly redundant with UNIQUE / PRIMARY KEY auto-indexes
-- =============================================================================
-- albums: UNIQUE (normalized_name, album_artist, year) covers (normalized_name)
DROP INDEX IF EXISTS idx_albums_normalized;
-- artists: normalized_name TEXT NOT NULL UNIQUE
DROP INDEX IF EXISTS idx_artists_normalized;
-- genres: normalized_name TEXT NOT NULL UNIQUE
DROP INDEX IF EXISTS idx_genres_normalized;
-- playlist_tracks: UNIQUE (playlist_id, position) covers both prefixes
DROP INDEX IF EXISTS idx_playlist_tracks_playlist;
DROP INDEX IF EXISTS idx_playlist_tracks_position;
-- queue: position INTEGER NOT NULL UNIQUE
DROP INDEX IF EXISTS idx_queue_position;
-- song_features: track_id INTEGER NOT NULL UNIQUE
DROP INDEX IF EXISTS idx_song_features_track;
-- device_libraries: PRIMARY KEY (device_id, folder_id) covers (device_id)
DROP INDEX IF EXISTS idx_device_libraries_device;

-- =============================================================================
-- 3. Scope all 5 FTS5 update triggers to indexed text columns only, and use
--    proper external-content FTS5 'delete' commands on delete/update.
-- =============================================================================
DROP TRIGGER IF EXISTS tracks_fts_delete;
CREATE TRIGGER tracks_fts_delete AFTER DELETE ON tracks BEGIN
    INSERT INTO tracks_fts(tracks_fts, rowid, id, title, artist, album, album_artist, genre, composer)
    VALUES ('delete', OLD.id, OLD.id, OLD.title, OLD.artist, OLD.album, OLD.album_artist, OLD.genre, OLD.composer);
END;

DROP TRIGGER IF EXISTS tracks_fts_update;
CREATE TRIGGER tracks_fts_update
AFTER UPDATE OF title, artist, album, album_artist, genre, composer ON tracks
WHEN OLD.title IS NOT NEW.title
  OR OLD.artist IS NOT NEW.artist
  OR OLD.album IS NOT NEW.album
  OR OLD.album_artist IS NOT NEW.album_artist
  OR OLD.genre IS NOT NEW.genre
  OR OLD.composer IS NOT NEW.composer
BEGIN
    INSERT INTO tracks_fts(tracks_fts, rowid, id, title, artist, album, album_artist, genre, composer)
    VALUES ('delete', OLD.id, OLD.id, OLD.title, OLD.artist, OLD.album, OLD.album_artist, OLD.genre, OLD.composer);
    INSERT INTO tracks_fts(rowid, id, title, artist, album, album_artist, genre, composer)
    VALUES (NEW.id, NEW.id, NEW.title, NEW.artist, NEW.album, NEW.album_artist, NEW.genre, NEW.composer);
END;

DROP TRIGGER IF EXISTS albums_fts_delete;
CREATE TRIGGER albums_fts_delete AFTER DELETE ON albums BEGIN
    INSERT INTO albums_fts(albums_fts, rowid, id, title, normalized_name, album_artist)
    VALUES ('delete', OLD.id, OLD.id, OLD.title, OLD.normalized_name, OLD.album_artist);
END;

DROP TRIGGER IF EXISTS albums_fts_update;
CREATE TRIGGER albums_fts_update
AFTER UPDATE OF title, normalized_name, album_artist ON albums
WHEN OLD.title IS NOT NEW.title
  OR OLD.normalized_name IS NOT NEW.normalized_name
  OR OLD.album_artist IS NOT NEW.album_artist
BEGIN
    INSERT INTO albums_fts(albums_fts, rowid, id, title, normalized_name, album_artist)
    VALUES ('delete', OLD.id, OLD.id, OLD.title, OLD.normalized_name, OLD.album_artist);
    INSERT INTO albums_fts(rowid, id, title, normalized_name, album_artist)
    VALUES (NEW.id, NEW.id, NEW.title, NEW.normalized_name, NEW.album_artist);
END;

DROP TRIGGER IF EXISTS artists_fts_delete;
CREATE TRIGGER artists_fts_delete AFTER DELETE ON artists BEGIN
    INSERT INTO artists_fts(artists_fts, rowid, id, name, normalized_name)
    VALUES ('delete', OLD.id, OLD.id, OLD.name, OLD.normalized_name);
END;

DROP TRIGGER IF EXISTS artists_fts_update;
CREATE TRIGGER artists_fts_update
AFTER UPDATE OF name, normalized_name ON artists
WHEN OLD.name IS NOT NEW.name
  OR OLD.normalized_name IS NOT NEW.normalized_name
BEGIN
    INSERT INTO artists_fts(artists_fts, rowid, id, name, normalized_name)
    VALUES ('delete', OLD.id, OLD.id, OLD.name, OLD.normalized_name);
    INSERT INTO artists_fts(rowid, id, name, normalized_name)
    VALUES (NEW.id, NEW.id, NEW.name, NEW.normalized_name);
END;

DROP TRIGGER IF EXISTS genres_fts_delete;
CREATE TRIGGER genres_fts_delete AFTER DELETE ON genres BEGIN
    INSERT INTO genres_fts(genres_fts, rowid, id, name, normalized_name)
    VALUES ('delete', OLD.id, OLD.id, OLD.name, OLD.normalized_name);
END;

DROP TRIGGER IF EXISTS genres_fts_update;
CREATE TRIGGER genres_fts_update
AFTER UPDATE OF name, normalized_name ON genres
WHEN OLD.name IS NOT NEW.name
  OR OLD.normalized_name IS NOT NEW.normalized_name
BEGIN
    INSERT INTO genres_fts(genres_fts, rowid, id, name, normalized_name)
    VALUES ('delete', OLD.id, OLD.id, OLD.name, OLD.normalized_name);
    INSERT INTO genres_fts(rowid, id, name, normalized_name)
    VALUES (NEW.id, NEW.id, NEW.name, NEW.normalized_name);
END;

DROP TRIGGER IF EXISTS playlists_fts_delete;
CREATE TRIGGER playlists_fts_delete AFTER DELETE ON playlists BEGIN
    INSERT INTO playlists_fts(playlists_fts, rowid, id, name, description)
    VALUES ('delete', OLD.id, OLD.id, OLD.name, COALESCE(OLD.description, ''));
END;

DROP TRIGGER IF EXISTS playlists_fts_update;
CREATE TRIGGER playlists_fts_update
AFTER UPDATE OF name, description ON playlists
WHEN OLD.name IS NOT NEW.name
  OR COALESCE(OLD.description, '') IS NOT COALESCE(NEW.description, '')
BEGIN
    INSERT INTO playlists_fts(playlists_fts, rowid, id, name, description)
    VALUES ('delete', OLD.id, OLD.id, OLD.name, COALESCE(OLD.description, ''));
    INSERT INTO playlists_fts(rowid, id, name, description)
    VALUES (NEW.id, NEW.id, NEW.name, COALESCE(NEW.description, ''));
END;

-- Repair any pre-existing FTS5 drift left by legacy DELETE-based triggers.
INSERT INTO tracks_fts(tracks_fts) VALUES('rebuild');
INSERT INTO albums_fts(albums_fts) VALUES('rebuild');
INSERT INTO artists_fts(artists_fts) VALUES('rebuild');
INSERT INTO genres_fts(genres_fts) VALUES('rebuild');
INSERT INTO playlists_fts(playlists_fts) VALUES('rebuild');

-- =============================================================================
-- 4. Incremental folder stats triggers + one-time reconciliation
-- =============================================================================
DROP TRIGGER IF EXISTS update_folder_stats_on_insert;
CREATE TRIGGER update_folder_stats_on_insert
AFTER INSERT ON tracks
FOR EACH ROW
BEGIN
    UPDATE folders
    SET track_count  = MAX(0, track_count + 1),
        date_updated = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = NEW.folder_id;
END;

DROP TRIGGER IF EXISTS update_folder_stats_on_delete;
CREATE TRIGGER update_folder_stats_on_delete
AFTER DELETE ON tracks
FOR EACH ROW
BEGIN
    UPDATE folders
    SET track_count  = MAX(0, track_count - 1),
        date_updated = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = OLD.folder_id;
END;

DROP TRIGGER IF EXISTS update_folder_stats_on_update;
CREATE TRIGGER update_folder_stats_on_update
AFTER UPDATE OF folder_id ON tracks
FOR EACH ROW
WHEN OLD.folder_id IS NOT NEW.folder_id
BEGIN
    UPDATE folders
    SET track_count  = MAX(0, track_count - 1),
        date_updated = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = OLD.folder_id;

    UPDATE folders
    SET track_count  = MAX(0, track_count + 1),
        date_updated = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = NEW.folder_id;
END;

UPDATE folders
SET track_count = (SELECT COUNT(*) FROM tracks WHERE tracks.folder_id = folders.id);

-- =============================================================================
-- 5. Incremental album stats triggers + one-time reconciliation
--    (orphan cleanup triggers from 0003/0023 remain unchanged)
-- =============================================================================
DROP TRIGGER IF EXISTS update_album_stats_on_insert;
CREATE TRIGGER update_album_stats_on_insert
AFTER INSERT ON tracks
FOR EACH ROW
WHEN NEW.album_id IS NOT NULL
BEGIN
    UPDATE albums
    SET track_count    = MAX(0, track_count + 1),
        total_duration = MAX(0, total_duration + COALESCE(NEW.duration, 0))
    WHERE id = NEW.album_id;
END;

DROP TRIGGER IF EXISTS update_album_stats_on_delete;
CREATE TRIGGER update_album_stats_on_delete
AFTER DELETE ON tracks
FOR EACH ROW
WHEN OLD.album_id IS NOT NULL
BEGIN
    UPDATE albums
    SET track_count    = MAX(0, track_count - 1),
        total_duration = CASE
            WHEN track_count <= 1 THEN 0
            ELSE MAX(0, total_duration - COALESCE(OLD.duration, 0))
        END
    WHERE id = OLD.album_id;
END;

DROP TRIGGER IF EXISTS update_album_stats_on_update;
CREATE TRIGGER update_album_stats_on_update
AFTER UPDATE OF album_id, duration ON tracks
FOR EACH ROW
WHEN OLD.album_id IS NOT NEW.album_id OR OLD.duration IS NOT NEW.duration
BEGIN
    UPDATE albums
    SET track_count    = MAX(0, track_count - 1),
        total_duration = CASE
            WHEN track_count <= 1 THEN 0
            ELSE MAX(0, total_duration - COALESCE(OLD.duration, 0))
        END
    WHERE id = OLD.album_id
      AND OLD.album_id IS NOT NULL
      AND OLD.album_id IS NOT NEW.album_id;

    UPDATE albums
    SET track_count    = MAX(0, track_count + 1),
        total_duration = MAX(0, total_duration + COALESCE(NEW.duration, 0))
    WHERE id = NEW.album_id
      AND NEW.album_id IS NOT NULL
      AND OLD.album_id IS NOT NEW.album_id;

    UPDATE albums
    SET total_duration = MAX(0, total_duration - COALESCE(OLD.duration, 0) + COALESCE(NEW.duration, 0))
    WHERE id = NEW.album_id
      AND NEW.album_id IS NOT NULL
      AND OLD.album_id = NEW.album_id;
END;

UPDATE albums
SET track_count    = (SELECT COUNT(*) FROM tracks WHERE tracks.album_id = albums.id),
    total_duration = (SELECT COALESCE(SUM(duration), 0) FROM tracks WHERE tracks.album_id = albums.id);

-- =============================================================================
-- 6. Incremental artist stats triggers + one-time reconciliation
--    (orphan cleanup triggers from 0003/0023 remain unchanged)
-- =============================================================================
DROP TRIGGER IF EXISTS update_artist_stats_on_insert;
CREATE TRIGGER update_artist_stats_on_insert
AFTER INSERT ON tracks
FOR EACH ROW
WHEN NEW.artist_id IS NOT NULL
BEGIN
    UPDATE artists
    SET track_count = MAX(0, track_count + 1),
        album_count = album_count + CASE
            WHEN NEW.album_id IS NOT NULL
             AND NOT EXISTS (
                 SELECT 1 FROM tracks
                 WHERE artist_id = NEW.artist_id
                   AND album_id = NEW.album_id
                   AND id <> NEW.id
             )
            THEN 1 ELSE 0
        END
    WHERE id = NEW.artist_id;
END;

DROP TRIGGER IF EXISTS update_artist_stats_on_delete;
CREATE TRIGGER update_artist_stats_on_delete
AFTER DELETE ON tracks
FOR EACH ROW
WHEN OLD.artist_id IS NOT NULL
BEGIN
    UPDATE artists
    SET track_count = MAX(0, track_count - 1),
        album_count = CASE
            WHEN track_count <= 1 THEN 0
            WHEN OLD.album_id IS NOT NULL
             AND NOT EXISTS (
                 SELECT 1 FROM tracks
                 WHERE artist_id = OLD.artist_id
                   AND album_id = OLD.album_id
             )
            THEN MAX(0, album_count - 1)
            ELSE album_count
        END
    WHERE id = OLD.artist_id;
END;

DROP TRIGGER IF EXISTS update_artist_stats_on_update;
CREATE TRIGGER update_artist_stats_on_update
AFTER UPDATE OF artist_id, album_id ON tracks
FOR EACH ROW
WHEN OLD.artist_id IS NOT NEW.artist_id OR OLD.album_id IS NOT NEW.album_id
BEGIN
    UPDATE artists
    SET track_count = MAX(0, track_count - 1),
        album_count = CASE
            WHEN track_count <= 1 THEN 0
            WHEN OLD.album_id IS NOT NULL
             AND NOT EXISTS (
                 SELECT 1 FROM tracks
                 WHERE artist_id = OLD.artist_id
                   AND album_id = OLD.album_id
             )
            THEN MAX(0, album_count - 1)
            ELSE album_count
        END
    WHERE id = OLD.artist_id
      AND OLD.artist_id IS NOT NULL
      AND OLD.artist_id IS NOT NEW.artist_id;

    UPDATE artists
    SET track_count = MAX(0, track_count + 1),
        album_count = album_count + CASE
            WHEN NEW.album_id IS NOT NULL
             AND NOT EXISTS (
                 SELECT 1 FROM tracks
                 WHERE artist_id = NEW.artist_id
                   AND album_id = NEW.album_id
                   AND id <> NEW.id
             )
            THEN 1 ELSE 0
        END
    WHERE id = NEW.artist_id
      AND NEW.artist_id IS NOT NULL
      AND OLD.artist_id IS NOT NEW.artist_id;

    UPDATE artists
    SET album_count = MAX(
        0,
        album_count
        - CASE
            WHEN OLD.album_id IS NOT NULL
             AND NOT EXISTS (
                 SELECT 1 FROM tracks
                 WHERE artist_id = NEW.artist_id
                   AND album_id = OLD.album_id
             )
            THEN 1 ELSE 0
          END
        + CASE
            WHEN NEW.album_id IS NOT NULL
             AND NOT EXISTS (
                 SELECT 1 FROM tracks
                 WHERE artist_id = NEW.artist_id
                   AND album_id = NEW.album_id
                   AND id <> NEW.id
             )
            THEN 1 ELSE 0
          END
    )
    WHERE id = NEW.artist_id
      AND NEW.artist_id IS NOT NULL
      AND OLD.artist_id = NEW.artist_id;
END;

UPDATE artists
SET track_count = (SELECT COUNT(*) FROM tracks WHERE tracks.artist_id = artists.id),
    album_count = (SELECT COUNT(DISTINCT album_id) FROM tracks WHERE tracks.artist_id = artists.id AND album_id IS NOT NULL);

-- =============================================================================
-- 7. Incremental genre stats triggers + one-time reconciliation
--    (orphan cleanup triggers from 0003/0023 remain unchanged)
-- =============================================================================
DROP TRIGGER IF EXISTS update_genre_stats_on_insert;
CREATE TRIGGER update_genre_stats_on_insert
AFTER INSERT ON tracks
FOR EACH ROW
WHEN NEW.genre_id IS NOT NULL
BEGIN
    UPDATE genres
    SET track_count = MAX(0, track_count + 1)
    WHERE id = NEW.genre_id;
END;

DROP TRIGGER IF EXISTS update_genre_stats_on_delete;
CREATE TRIGGER update_genre_stats_on_delete
AFTER DELETE ON tracks
FOR EACH ROW
WHEN OLD.genre_id IS NOT NULL
BEGIN
    UPDATE genres
    SET track_count = MAX(0, track_count - 1)
    WHERE id = OLD.genre_id;
END;

DROP TRIGGER IF EXISTS update_genre_stats_on_update;
CREATE TRIGGER update_genre_stats_on_update
AFTER UPDATE OF genre_id ON tracks
FOR EACH ROW
WHEN OLD.genre_id IS NOT NEW.genre_id
BEGIN
    UPDATE genres
    SET track_count = MAX(0, track_count - 1)
    WHERE id = OLD.genre_id AND OLD.genre_id IS NOT NULL;

    UPDATE genres
    SET track_count = MAX(0, track_count + 1)
    WHERE id = NEW.genre_id AND NEW.genre_id IS NOT NULL;
END;

UPDATE genres
SET track_count = (SELECT COUNT(*) FROM tracks WHERE tracks.genre_id = genres.id);

-- =============================================================================
-- 8. Incremental playlist metrics triggers + one-time reconciliation
-- =============================================================================
DROP TRIGGER IF EXISTS update_playlist_metrics_on_insert;
CREATE TRIGGER update_playlist_metrics_on_insert
AFTER INSERT ON playlist_tracks
FOR EACH ROW
BEGIN
    UPDATE playlists
    SET track_count    = MAX(0, track_count + 1),
        total_duration = MAX(0, total_duration + COALESCE((SELECT duration FROM tracks WHERE id = NEW.track_id), 0)),
        modified_date  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = NEW.playlist_id;
END;

-- During ON DELETE CASCADE from tracks (or folders -> tracks), the tracks row
-- is already removed before AFTER DELETE ON playlist_tracks fires. Subtract the
-- track's duration here while OLD.duration and playlist_tracks rows still exist;
-- the cascaded AFTER DELETE ON playlist_tracks then sees NULL duration (0) and
-- decrements track_count and updates modified_date.
DROP TRIGGER IF EXISTS update_playlist_metrics_on_track_delete;
CREATE TRIGGER update_playlist_metrics_on_track_delete
BEFORE DELETE ON tracks
FOR EACH ROW
BEGIN
    UPDATE playlists
    SET total_duration = MAX(
        0,
        total_duration - COALESCE(OLD.duration, 0) * (
            SELECT COUNT(*) FROM playlist_tracks pt
            WHERE pt.playlist_id = playlists.id AND pt.track_id = OLD.id
        )
    )
    WHERE id IN (SELECT playlist_id FROM playlist_tracks WHERE track_id = OLD.id);
END;

DROP TRIGGER IF EXISTS update_playlist_metrics_on_delete;
CREATE TRIGGER update_playlist_metrics_on_delete
AFTER DELETE ON playlist_tracks
FOR EACH ROW
BEGIN
    UPDATE playlists
    SET track_count    = MAX(0, track_count - 1),
        total_duration = CASE
            WHEN track_count <= 1 THEN 0
            ELSE MAX(0, total_duration - COALESCE((SELECT duration FROM tracks WHERE id = OLD.track_id), 0))
        END,
        modified_date  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = OLD.playlist_id;
END;

DROP TRIGGER IF EXISTS update_playlist_metrics_on_update;
CREATE TRIGGER update_playlist_metrics_on_update
AFTER UPDATE OF playlist_id, track_id ON playlist_tracks
FOR EACH ROW
WHEN OLD.playlist_id IS NOT NEW.playlist_id OR OLD.track_id IS NOT NEW.track_id
BEGIN
    UPDATE playlists
    SET track_count    = MAX(0, track_count - 1),
        total_duration = CASE
            WHEN track_count <= 1 THEN 0
            ELSE MAX(0, total_duration - COALESCE((SELECT duration FROM tracks WHERE id = OLD.track_id), 0))
        END,
        modified_date  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = OLD.playlist_id
      AND OLD.playlist_id IS NOT NEW.playlist_id;

    UPDATE playlists
    SET track_count    = MAX(0, track_count + 1),
        total_duration = MAX(0, total_duration + COALESCE((SELECT duration FROM tracks WHERE id = NEW.track_id), 0)),
        modified_date  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = NEW.playlist_id
      AND OLD.playlist_id IS NOT NEW.playlist_id;

    UPDATE playlists
    SET total_duration = MAX(
            0,
            total_duration
            - COALESCE((SELECT duration FROM tracks WHERE id = OLD.track_id), 0)
            + COALESCE((SELECT duration FROM tracks WHERE id = NEW.track_id), 0)
        ),
        modified_date  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = NEW.playlist_id
      AND OLD.playlist_id = NEW.playlist_id;
END;

DROP TRIGGER IF EXISTS update_playlist_metrics_on_track_duration;
CREATE TRIGGER update_playlist_metrics_on_track_duration
AFTER UPDATE OF duration ON tracks
FOR EACH ROW
WHEN OLD.duration IS NOT NEW.duration
BEGIN
    UPDATE playlists
    SET total_duration = MAX(
        0,
        total_duration + (COALESCE(NEW.duration, 0) - COALESCE(OLD.duration, 0)) * (
            SELECT COUNT(*) FROM playlist_tracks pt
            WHERE pt.playlist_id = playlists.id AND pt.track_id = NEW.id
        )
    )
    WHERE id IN (SELECT playlist_id FROM playlist_tracks WHERE track_id = NEW.id);
END;

UPDATE playlists
SET track_count = (
        SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = playlists.id
    ),
    total_duration = COALESCE((
        SELECT SUM(t.duration)
        FROM playlist_tracks pt
        JOIN tracks t ON t.id = pt.track_id
        WHERE pt.playlist_id = playlists.id
    ), 0);
