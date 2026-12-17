import { randomUUID } from 'node:crypto'
import type { Database as BetterSqliteDatabase, Statement } from 'better-sqlite3'
import type {
  DuplicateCandidateDetail,
  DuplicateCandidateStatus,
  DuplicateCandidateSummary,
  DuplicateEvidence,
  DuplicateKeepBothReason,
  DuplicateListRequest,
  DuplicateSegment,
  DuplicateSummary,
  DuplicateTrackView,
} from '@shared/types/duplicates'
import type { LibraryProvider, LibraryRole } from '@shared/types/library-locations'
import type { DuplicatePrefilterPair } from './candidatePrefilter.ts'
import type { DuplicateClassification } from './classification.ts'
import type { DuplicateTrackFacts } from './domain.ts'
import {
  decodeFingerprintFrames,
  encodeFingerprintFrames,
  fingerprintDigest,
  type AudioFingerprint,
  type FingerprintComparison,
  type FingerprintSource,
} from './fingerprint.ts'
import type { DuplicateRecommendation } from './recommendation.ts'

interface TrackFactsRow {
  id: number
  folder_id: number
  provider: LibraryProvider
  library_role: LibraryRole
  library_name: string
  path: string
  filename: string
  title: string
  artist: string
  primary_artist: string | null
  album: string
  album_artist: string | null
  year: string
  duration: number
  track_number: number | null
  disc_number: number | null
  format: string
  codec: string | null
  bitrate: number | null
  sample_rate: number | null
  bit_depth: number | null
  channels: number | null
  file_size: number | null
  date_modified: string | null
  artwork_path: string | null
  date_added: string
  compilation: number
  album_compilation: number | null
  release_type: string | null
  media_type: string | null
  musicbrainz_release_id: string | null
  musicbrainz_release_group_id: string | null
  extended_metadata: string | null
  drive_id: string | null
  item_id: string | null
  etag: string | null
}

interface AnalysisRow {
  track_id: number
  source_provider: LibraryProvider
  source_locator: string
  source_file_size: number | null
  source_modified: string | null
  source_etag: string | null
  source_signature: string
  algorithm: string
  algorithm_version: string
  status: 'pending' | 'running' | 'ready' | 'error'
  fingerprint_blob: Buffer | null
  fingerprint_digest: string | null
  frame_count: number
  frames_per_second: number
  delay_seconds: number
  duration_seconds: number
  error: string | null
  created_at: string
  updated_at: string
}

interface CandidateRow {
  id: string
  track_low_id: number
  track_high_id: number
  revision: number
  status: DuplicateCandidateStatus
  similarity: number
  alignment_offset_frames: number
  matching_frames: number
  compared_frames: number
  segments_json: string
  acoustic_relation: DuplicateCandidateDetail['acousticRelation']
  editorial_relation: DuplicateCandidateDetail['editorialRelation']
  evidence_json: string
  recommendation_reasons_json: string
  recommended_track_id: number | null
  low_fingerprint_digest: string
  high_fingerprint_digest: string
  prefilter_json: string
  created_at: string
  updated_at: string
}

interface IdentityRow {
  id: string
  track_id: number
  acoustic_digest: string
  algorithm: string
  algorithm_version: string
  created_at: string
  updated_at: string
}

export interface DuplicateIdentity {
  id: string
  trackId: number
  acousticDigest: string
  algorithm: string
  algorithmVersion: string
  createdAt: string
  updatedAt: string
}

interface ReusableAnalysisRow {
  track_id: number
  source_signature: string
  algorithm: string
  algorithm_version: string
  fingerprint_blob: Buffer
  fingerprint_digest: string
  frames_per_second: number
  delay_seconds: number
  duration_seconds: number
  updated_at: string
}

interface CandidateSummaryRow {
  id: string
  revision: number
  status: DuplicateCandidateStatus
  similarity: number
  acoustic_relation: DuplicateCandidateSummary['acousticRelation']
  editorial_relation: DuplicateCandidateSummary['editorialRelation']
  recommendation_reasons_json: string
  recommended_track_id: number
  updated_at: string
  low_id: number
  low_folder_id: number
  low_provider: LibraryProvider
  low_title: string
  low_artist: string
  low_album: string
  low_album_artist: string | null
  low_year: string
  low_duration: number
  low_track_number: number | null
  low_disc_number: number | null
  low_format: string
  low_codec: string | null
  low_bitrate: number | null
  low_sample_rate: number | null
  low_bit_depth: number | null
  low_channels: number | null
  low_file_size: number | null
  low_library_name: string
  low_path: string
  low_artwork_path: string | null
  low_compilation: number
  low_album_compilation: number | null
  low_release_type: string | null
  low_extended_metadata: string | null
  low_date_added: string
  high_id: number
  high_folder_id: number
  high_provider: LibraryProvider
  high_title: string
  high_artist: string
  high_album: string
  high_album_artist: string | null
  high_year: string
  high_duration: number
  high_track_number: number | null
  high_disc_number: number | null
  high_format: string
  high_codec: string | null
  high_bitrate: number | null
  high_sample_rate: number | null
  high_bit_depth: number | null
  high_channels: number | null
  high_file_size: number | null
  high_library_name: string
  high_path: string
  high_artwork_path: string | null
  high_compilation: number
  high_album_compilation: number | null
  high_release_type: string | null
  high_extended_metadata: string | null
  high_date_added: string
}

export interface ReusableFingerprintRecord {
  trackId: number
  sourceSignature: string
  algorithm: string
  algorithmVersion: string
  fingerprintBlob: Buffer
  fingerprintDigest: string
  framesPerSecond: number
  delaySeconds: number
  durationSeconds: number
  updatedAt: string
}

export interface DuplicateAnalysisRecord {
  trackId: number
  sourceSignature: string
  status: AnalysisRow['status']
  fingerprint: AudioFingerprint | null
  fingerprintDigest: string | null
  error: string | null
  updatedAt: string
}

export interface SaveDuplicateCandidateInput {
  pair: DuplicatePrefilterPair<DuplicateTrackFacts>
  comparison: FingerprintComparison
  classification: DuplicateClassification
  recommendation: DuplicateRecommendation
  lowFingerprintDigest: string
  highFingerprintDigest: string
  status?: DuplicateCandidateStatus
}

export interface DuplicatePairDecisionInput {
  lowIdentity: DuplicateIdentity
  highIdentity: DuplicateIdentity
  reason: DuplicateKeepBothReason
  source?: 'database' | 'portable'
  createdAt?: string
}

export interface DuplicateResolutionRunInput {
  id?: string
  candidateId: string
  action: 'keep_both' | 'trash_left' | 'trash_right'
  keptTrackId: number | null
  removedTrackId: number | null
  expectedRevision: number
  sourceSnapshot: unknown
  deviceIntents?: unknown[]
}

export interface DuplicateResolutionRunRow {
  id: string
  candidate_id: string
  action: 'keep_both' | 'trash_left' | 'trash_right'
  kept_track_id: number | null
  removed_track_id: number | null
  expected_revision: number
  source_snapshot_json: string
  device_intents_json: string
  storage_receipt_json: string | null
  state: 'planned' | 'storage_done' | 'committed' | 'failed'
  error: string | null
  created_at: string
  updated_at: string
  storage_done_at: string | null
  committed_at: string | null
}

const TRACK_FACTS_SELECT = `
  SELECT
    t.id, t.folder_id, t.provider, f.role AS library_role, f.name AS library_name,
    t.path, t.filename, t.title, t.artist, ar.name AS primary_artist,
    t.album, t.album_artist, t.year,
    t.duration, t.track_number, t.disc_number, t.format, t.codec, t.bitrate,
    t.sample_rate, t.bit_depth, t.channels, t.file_size, t.date_modified,
    t.artwork_path, t.date_added, t.compilation, t.media_type,
    t.extended_metadata, t.drive_id, t.item_id, t.etag,
    a.is_compilation AS album_compilation, a.release_type,
    a.musicbrainz_album_id AS musicbrainz_release_id,
    a.musicbrainz_release_group_id
  FROM tracks t
  JOIN folders f ON f.id = t.folder_id
  LEFT JOIN albums a ON a.id = t.album_id
  LEFT JOIN artists ar ON ar.id = t.artist_id
`

function parseObject(value: string | null): Record<string, unknown> {
  if (!value || value === '{}') return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function resolveReleaseType(extendedMetadata: string | null, albumReleaseType: string | null): string | null {
  if (extendedMetadata && extendedMetadata.includes('releaseTypes')) {
    const metadata = parseObject(extendedMetadata)
    if (Array.isArray(metadata.releaseTypes)) {
      const tagged = metadata.releaseTypes
        .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
        .map(value => value.trim())
      if (tagged.length > 0) return tagged.join(', ')
    }
  }
  return albumReleaseType
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function rowToTrackFacts(row: TrackFactsRow): DuplicateTrackFacts {
  const metadata = parseObject(row.extended_metadata)
  const taggedReleaseTypes = Array.isArray(metadata.releaseTypes)
    ? metadata.releaseTypes
      .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
      .map(value => value.trim())
    : []
  const musicBrainz = metadata.musicbrainz && typeof metadata.musicbrainz === 'object'
    ? metadata.musicbrainz as Record<string, unknown>
    : {}
  return {
    id: row.id,
    folderId: row.folder_id,
    provider: row.provider,
    libraryRole: row.library_role,
    libraryName: row.library_name,
    path: row.path,
    filename: row.filename,
    title: row.title,
    artist: row.artist,
    primaryArtist: row.primary_artist,
    album: row.album,
    albumArtist: row.album_artist,
    year: row.year,
    duration: row.duration,
    trackNumber: row.track_number,
    discNumber: row.disc_number,
    format: row.format,
    codec: row.codec,
    bitrate: row.bitrate,
    sampleRate: row.sample_rate,
    bitDepth: row.bit_depth,
    channels: row.channels,
    fileSize: row.file_size,
    dateModified: row.date_modified,
    artworkPath: row.artwork_path,
    dateAdded: row.date_added,
    compilation: row.compilation === 1,
    albumCompilation: row.album_compilation === 1,
    releaseType: taggedReleaseTypes.length > 0 ? taggedReleaseTypes.join(', ') : row.release_type,
    mediaType: row.media_type,
    musicBrainzRecordingId: firstString(metadata, [
      'musicbrainzRecordingId', 'musicbrainz_recording_id', 'musicbrainz_trackid',
    ]) ?? firstString(musicBrainz, ['recordingId', 'recording_id']),
    musicBrainzReleaseId: firstString(metadata, [
      'musicbrainzReleaseId', 'musicbrainzAlbumId',
      'musicbrainz_release_id', 'musicbrainz_albumid',
    ]) ?? firstString(musicBrainz, ['releaseId', 'release_id']) ?? row.musicbrainz_release_id,
    musicBrainzReleaseGroupId: firstString(metadata, [
      'musicbrainzReleaseGroupId', 'musicbrainz_release_group_id',
    ]) ?? firstString(musicBrainz, ['releaseGroupId', 'release_group_id'])
      ?? row.musicbrainz_release_group_id,
    driveId: row.drive_id,
    itemId: row.item_id,
    etag: row.etag,
  }
}

function trackView(track: DuplicateTrackFacts): DuplicateTrackView {
  return {
    id: track.id,
    folderId: track.folderId,
    provider: track.provider,
    title: track.title,
    artist: track.artist,
    album: track.album,
    albumArtist: track.albumArtist,
    year: track.year,
    duration: track.duration,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    format: track.format,
    codec: track.codec,
    bitrate: track.bitrate,
    sampleRate: track.sampleRate,
    bitDepth: track.bitDepth,
    channels: track.channels,
    fileSize: track.fileSize,
    libraryName: track.libraryName,
    path: track.path,
    artworkPath: track.artworkPath,
    releaseType: track.releaseType,
    isCompilation: track.compilation || track.albumCompilation,
    dateAdded: track.dateAdded,
  }
}

function jsonArray<T>(value: string): T[] {
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed as T[] : []
  } catch {
    return []
  }
}

function identity(row: IdentityRow): DuplicateIdentity {
  return {
    id: row.id,
    trackId: row.track_id,
    acousticDigest: row.acoustic_digest,
    algorithm: row.algorithm,
    algorithmVersion: row.algorithm_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function summarySideTrackView(row: CandidateSummaryRow, side: 'low' | 'high'): DuplicateTrackView {
  if (side === 'low') {
    return {
      id: row.low_id,
      folderId: row.low_folder_id,
      provider: row.low_provider,
      title: row.low_title,
      artist: row.low_artist,
      album: row.low_album,
      albumArtist: row.low_album_artist,
      year: row.low_year,
      duration: row.low_duration,
      trackNumber: row.low_track_number,
      discNumber: row.low_disc_number,
      format: row.low_format,
      codec: row.low_codec,
      bitrate: row.low_bitrate,
      sampleRate: row.low_sample_rate,
      bitDepth: row.low_bit_depth,
      channels: row.low_channels,
      fileSize: row.low_file_size,
      libraryName: row.low_library_name,
      path: row.low_path,
      artworkPath: row.low_artwork_path,
      releaseType: resolveReleaseType(row.low_extended_metadata, row.low_release_type),
      isCompilation: row.low_compilation === 1 || row.low_album_compilation === 1,
      dateAdded: row.low_date_added,
    }
  }
  return {
    id: row.high_id,
    folderId: row.high_folder_id,
    provider: row.high_provider,
    title: row.high_title,
    artist: row.high_artist,
    album: row.high_album,
    albumArtist: row.high_album_artist,
    year: row.high_year,
    duration: row.high_duration,
    trackNumber: row.high_track_number,
    discNumber: row.high_disc_number,
    format: row.high_format,
    codec: row.high_codec,
    bitrate: row.high_bitrate,
    sampleRate: row.high_sample_rate,
    bitDepth: row.high_bit_depth,
    channels: row.high_channels,
    fileSize: row.high_file_size,
    libraryName: row.high_library_name,
    path: row.high_path,
    artworkPath: row.high_artwork_path,
    releaseType: resolveReleaseType(row.high_extended_metadata, row.high_release_type),
    isCompilation: row.high_compilation === 1 || row.high_album_compilation === 1,
    dateAdded: row.high_date_added,
  }
}

export class DuplicateRepository {
  private readonly trackById: Statement
  private readonly eligibleTracks: Statement
  private readonly eligibleFolderIdsStmt: Statement
  private readonly analysisById: Statement
  private readonly reusableFingerprintStmt: Statement
  private readonly analysisFpsByTrackStmt: Statement
  private readonly beginAnalysisUpsertStmt: Statement
  private readonly markCandidatesStaleForTrackStmt: Statement
  private readonly beginAnalysisTx: (
    params: FingerprintSource & { signature: string; algorithm: string; algorithmVersion: string; now: string },
  ) => void
  private readonly saveAnalysisStmt: Statement
  private readonly failAnalysisStmt: Statement
  private readonly identityByTrack: Statement
  private readonly updateIdentityStmt: Statement
  private readonly insertIdentityStmt: Statement
  private readonly hasMatchingKeepBothStmt: Statement
  private readonly upsertKeepBothDecisionStmt: Statement
  private readonly upsertCandidateStmt: Statement
  private readonly deleteCandidateByPairStmt: Statement
  private readonly listActiveCandidatePairsStmt: Statement
  private readonly markCandidateStaleByIdStmt: Statement
  private readonly markUnseenCandidatesStaleTx: (
    candidates: Array<{ id: string; track_low_id: number; track_high_id: number }>,
    seenPairKeys: ReadonlySet<string>,
    now: string,
    scopedTrackIds?: ReadonlySet<number>,
  ) => number
  private readonly dismissCandidateStmt: Statement
  private readonly candidateById: Statement
  private readonly listCandidateSummariesStmt: Statement
  private readonly summaryCandidatesStmt: Statement
  private readonly summaryAnalysesStmt: Statement
  private readonly insertResolutionRunStmt: Statement
  private readonly markResolutionStorageDoneStmt: Statement
  private readonly markResolutionCommittedStmt: Statement
  private readonly markResolutionFailedStmt: Statement
  private readonly listRecoverableResolutionRunsStmt: Statement

  constructor(db: BetterSqliteDatabase) {
    this.trackById = db.prepare(`${TRACK_FACTS_SELECT} WHERE t.id = ?`)
    this.eligibleTracks = db.prepare(`
      ${TRACK_FACTS_SELECT}
      WHERE f.role = 'library' AND t.provider IN ('local', 'onedrive')
      ORDER BY t.artist COLLATE NOCASE, t.duration, t.id
    `)
    this.eligibleFolderIdsStmt = db.prepare(`
      SELECT DISTINCT t.folder_id
      FROM tracks t
      JOIN folders f ON f.id = t.folder_id
      WHERE f.role = 'library' AND t.provider IN ('local', 'onedrive')
    `)
    this.analysisById = db.prepare(`SELECT * FROM duplicate_track_analyses WHERE track_id = ?`)
    this.reusableFingerprintStmt = db.prepare(`
      SELECT
        track_id, source_signature, algorithm, algorithm_version,
        fingerprint_blob, fingerprint_digest, frames_per_second,
        delay_seconds, duration_seconds, updated_at
      FROM duplicate_track_analyses
      WHERE track_id = ?
        AND status = 'ready'
        AND source_signature = ?
        AND algorithm = ?
        AND algorithm_version = ?
        AND fingerprint_blob IS NOT NULL
        AND fingerprint_digest IS NOT NULL
    `)
    this.analysisFpsByTrackStmt = db.prepare(`
      SELECT frames_per_second
      FROM duplicate_track_analyses
      WHERE track_id = ? AND status = 'ready' AND fingerprint_blob IS NOT NULL
    `)
    this.beginAnalysisUpsertStmt = db.prepare(`
      INSERT INTO duplicate_track_analyses (
        track_id, source_provider, source_locator, source_file_size, source_modified,
        source_etag, source_signature, algorithm, algorithm_version, status,
        created_at, updated_at
      ) VALUES (
        @trackId, @provider, @locator, @fileSize, @dateModified,
        @etag, @signature, @algorithm, @algorithmVersion, 'running',
        @now, @now
      )
      ON CONFLICT(track_id) DO UPDATE SET
        source_provider = excluded.source_provider,
        source_locator = excluded.source_locator,
        source_file_size = excluded.source_file_size,
        source_modified = excluded.source_modified,
        source_etag = excluded.source_etag,
        source_signature = excluded.source_signature,
        algorithm = excluded.algorithm,
        algorithm_version = excluded.algorithm_version,
        status = 'running',
        fingerprint_blob = NULL,
        fingerprint_digest = NULL,
        frame_count = 0,
        frames_per_second = 0,
        delay_seconds = 0,
        duration_seconds = 0,
        error = NULL,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at
    `)
    this.markCandidatesStaleForTrackStmt = db.prepare(`
      UPDATE duplicate_candidates
      SET status = 'stale', revision = revision + 1, updated_at = ?
      WHERE status IN ('pending', 'dismissed') AND (track_low_id = ? OR track_high_id = ?)
    `)
    this.beginAnalysisTx = db.transaction((params) => {
      this.beginAnalysisUpsertStmt.run(params)
      this.markCandidatesStaleForTrackStmt.run(params.now, params.trackId, params.trackId)
    })
    this.saveAnalysisStmt = db.prepare(`
      INSERT INTO duplicate_track_analyses (
        track_id, source_provider, source_locator, source_file_size, source_modified,
        source_etag, source_signature, algorithm, algorithm_version, status,
        fingerprint_blob, fingerprint_digest, frame_count, frames_per_second,
        delay_seconds, duration_seconds, error, created_at, updated_at
      ) VALUES (
        @trackId, @provider, @locator, @fileSize, @dateModified,
        @etag, @signature, @algorithm, @algorithmVersion, 'ready',
        @blob, @digest, @frameCount, @framesPerSecond,
        @delaySeconds, @durationSeconds, NULL, @now, @now
      )
      ON CONFLICT(track_id) DO UPDATE SET
        source_provider = excluded.source_provider,
        source_locator = excluded.source_locator,
        source_file_size = excluded.source_file_size,
        source_modified = excluded.source_modified,
        source_etag = excluded.source_etag,
        source_signature = excluded.source_signature,
        algorithm = excluded.algorithm,
        algorithm_version = excluded.algorithm_version,
        status = 'ready',
        fingerprint_blob = excluded.fingerprint_blob,
        fingerprint_digest = excluded.fingerprint_digest,
        frame_count = excluded.frame_count,
        frames_per_second = excluded.frames_per_second,
        delay_seconds = excluded.delay_seconds,
        duration_seconds = excluded.duration_seconds,
        error = NULL,
        updated_at = excluded.updated_at
    `)
    this.failAnalysisStmt = db.prepare(`
      INSERT INTO duplicate_track_analyses (
        track_id, source_provider, source_locator, source_file_size, source_modified,
        source_etag, source_signature, algorithm, algorithm_version, status,
        error, created_at, updated_at
      ) VALUES (
        @trackId, @provider, @locator, @fileSize, @dateModified,
        @etag, @signature, @algorithm, @algorithmVersion, 'error',
        @message, @now, @now
      )
      ON CONFLICT(track_id) DO UPDATE SET
        source_provider = excluded.source_provider,
        source_locator = excluded.source_locator,
        source_file_size = excluded.source_file_size,
        source_modified = excluded.source_modified,
        source_etag = excluded.source_etag,
        source_signature = excluded.source_signature,
        algorithm = excluded.algorithm,
        algorithm_version = excluded.algorithm_version,
        status = 'error',
        fingerprint_blob = NULL,
        fingerprint_digest = NULL,
        frame_count = 0,
        frames_per_second = 0,
        delay_seconds = 0,
        duration_seconds = 0,
        error = excluded.error,
        updated_at = excluded.updated_at
    `)
    this.identityByTrack = db.prepare(`SELECT * FROM duplicate_track_identities WHERE track_id = ?`)
    this.updateIdentityStmt = db.prepare(`
      UPDATE duplicate_track_identities
      SET acoustic_digest = ?, algorithm = ?, algorithm_version = ?, updated_at = ?
      WHERE track_id = ?
    `)
    this.insertIdentityStmt = db.prepare(`
      INSERT INTO duplicate_track_identities (
        id, track_id, acoustic_digest, algorithm, algorithm_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    this.hasMatchingKeepBothStmt = db.prepare(`
      SELECT 1 FROM duplicate_pair_decisions
      WHERE pair_key = ?
        AND low_acoustic_digest = ? AND high_acoustic_digest = ?
        AND algorithm = ? AND algorithm_version = ?
    `)
    this.upsertKeepBothDecisionStmt = db.prepare(`
      INSERT INTO duplicate_pair_decisions (
        id, pair_key, low_identity_id, high_identity_id,
        low_acoustic_digest, high_acoustic_digest, algorithm, algorithm_version,
        reason, source, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pair_key) DO UPDATE SET
        low_acoustic_digest = excluded.low_acoustic_digest,
        high_acoustic_digest = excluded.high_acoustic_digest,
        algorithm = excluded.algorithm,
        algorithm_version = excluded.algorithm_version,
        reason = excluded.reason,
        source = excluded.source,
        updated_at = excluded.updated_at
      RETURNING id
    `)
    this.upsertCandidateStmt = db.prepare(`
      INSERT INTO duplicate_candidates (
        id, track_low_id, track_high_id, revision, status, similarity,
        alignment_offset_frames, matching_frames, compared_frames, segments_json,
        acoustic_relation, editorial_relation, evidence_json,
        recommendation_reasons_json, recommended_track_id,
        low_fingerprint_digest, high_fingerprint_digest, prefilter_json,
        created_at, updated_at
      ) VALUES (
        @id, @lowId, @highId, 1, @status, @similarity,
        @offsetFrames, @matchingFrames, @comparedFrames, @segmentsJson,
        @acousticRelation, @editorialRelation, @evidenceJson,
        @recommendationReasonsJson, @recommendedTrackId,
        @lowFingerprintDigest, @highFingerprintDigest, @prefilterJson,
        @now, @now
      )
      ON CONFLICT(track_low_id, track_high_id) DO UPDATE SET
        revision = duplicate_candidates.revision + CASE WHEN
          duplicate_candidates.status IS NOT excluded.status
          OR duplicate_candidates.similarity IS NOT excluded.similarity
          OR duplicate_candidates.alignment_offset_frames IS NOT excluded.alignment_offset_frames
          OR duplicate_candidates.matching_frames IS NOT excluded.matching_frames
          OR duplicate_candidates.compared_frames IS NOT excluded.compared_frames
          OR duplicate_candidates.segments_json IS NOT excluded.segments_json
          OR duplicate_candidates.acoustic_relation IS NOT excluded.acoustic_relation
          OR duplicate_candidates.editorial_relation IS NOT excluded.editorial_relation
          OR duplicate_candidates.evidence_json IS NOT excluded.evidence_json
          OR duplicate_candidates.recommendation_reasons_json IS NOT excluded.recommendation_reasons_json
          OR duplicate_candidates.recommended_track_id IS NOT excluded.recommended_track_id
          OR duplicate_candidates.low_fingerprint_digest IS NOT excluded.low_fingerprint_digest
          OR duplicate_candidates.high_fingerprint_digest IS NOT excluded.high_fingerprint_digest
          OR duplicate_candidates.prefilter_json IS NOT excluded.prefilter_json
          THEN 1 ELSE 0 END,
        status = excluded.status,
        similarity = excluded.similarity,
        alignment_offset_frames = excluded.alignment_offset_frames,
        matching_frames = excluded.matching_frames,
        compared_frames = excluded.compared_frames,
        segments_json = excluded.segments_json,
        acoustic_relation = excluded.acoustic_relation,
        editorial_relation = excluded.editorial_relation,
        evidence_json = excluded.evidence_json,
        recommendation_reasons_json = excluded.recommendation_reasons_json,
        recommended_track_id = excluded.recommended_track_id,
        low_fingerprint_digest = excluded.low_fingerprint_digest,
        high_fingerprint_digest = excluded.high_fingerprint_digest,
        prefilter_json = excluded.prefilter_json,
        updated_at = excluded.updated_at
      RETURNING id, revision
    `)
    this.deleteCandidateByPairStmt = db.prepare(`
      DELETE FROM duplicate_candidates WHERE track_low_id = ? AND track_high_id = ?
    `)
    this.listActiveCandidatePairsStmt = db.prepare(`
      SELECT id, track_low_id, track_high_id FROM duplicate_candidates
      WHERE status IN ('pending', 'dismissed')
    `)
    this.markCandidateStaleByIdStmt = db.prepare(`
      UPDATE duplicate_candidates
      SET status = 'stale', revision = revision + 1, updated_at = ?
      WHERE id = ? AND status IN ('pending', 'dismissed')
    `)
    this.markUnseenCandidatesStaleTx = db.transaction((
      candidates: Array<{ id: string; track_low_id: number; track_high_id: number }>,
      seenPairKeys: ReadonlySet<string>,
      now: string,
      scopedTrackIds?: ReadonlySet<number>,
    ): number => {
      let changed = 0
      for (const candidate of candidates) {
        if (
          scopedTrackIds
          && !scopedTrackIds.has(candidate.track_low_id)
          && !scopedTrackIds.has(candidate.track_high_id)
        ) continue
        const key = `${candidate.track_low_id}:${candidate.track_high_id}`
        if (seenPairKeys.has(key)) continue
        changed += this.markCandidateStaleByIdStmt.run(now, candidate.id).changes
      }
      return changed
    })
    this.dismissCandidateStmt = db.prepare(`
      UPDATE duplicate_candidates
      SET status = 'dismissed', revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ? AND status = 'pending'
    `)
    this.candidateById = db.prepare(`SELECT * FROM duplicate_candidates WHERE id = ?`)
    this.listCandidateSummariesStmt = db.prepare(`
      SELECT
        c.id, c.revision, c.status, c.similarity,
        c.acoustic_relation, c.editorial_relation,
        c.recommendation_reasons_json, c.recommended_track_id, c.updated_at,
        tl.id AS low_id, tl.folder_id AS low_folder_id, tl.provider AS low_provider,
        tl.title AS low_title, tl.artist AS low_artist, tl.album AS low_album,
        tl.album_artist AS low_album_artist, tl.year AS low_year, tl.duration AS low_duration,
        tl.track_number AS low_track_number, tl.disc_number AS low_disc_number,
        tl.format AS low_format, tl.codec AS low_codec, tl.bitrate AS low_bitrate,
        tl.sample_rate AS low_sample_rate, tl.bit_depth AS low_bit_depth,
        tl.channels AS low_channels, tl.file_size AS low_file_size,
        fl.name AS low_library_name, tl.path AS low_path, tl.artwork_path AS low_artwork_path,
        tl.compilation AS low_compilation, al.is_compilation AS low_album_compilation,
        al.release_type AS low_release_type, tl.extended_metadata AS low_extended_metadata,
        tl.date_added AS low_date_added,
        th.id AS high_id, th.folder_id AS high_folder_id, th.provider AS high_provider,
        th.title AS high_title, th.artist AS high_artist, th.album AS high_album,
        th.album_artist AS high_album_artist, th.year AS high_year, th.duration AS high_duration,
        th.track_number AS high_track_number, th.disc_number AS high_disc_number,
        th.format AS high_format, th.codec AS high_codec, th.bitrate AS high_bitrate,
        th.sample_rate AS high_sample_rate, th.bit_depth AS high_bit_depth,
        th.channels AS high_channels, th.file_size AS high_file_size,
        fh.name AS high_library_name, th.path AS high_path, th.artwork_path AS high_artwork_path,
        th.compilation AS high_compilation, ah.is_compilation AS high_album_compilation,
        ah.release_type AS high_release_type, th.extended_metadata AS high_extended_metadata,
        th.date_added AS high_date_added
      FROM duplicate_candidates c
      JOIN tracks tl ON tl.id = c.track_low_id
      JOIN folders fl ON fl.id = tl.folder_id
      LEFT JOIN albums al ON al.id = tl.album_id
      JOIN tracks th ON th.id = c.track_high_id
      JOIN folders fh ON fh.id = th.folder_id
      LEFT JOIN albums ah ON ah.id = th.album_id
      WHERE c.status = ? AND c.recommended_track_id IS NOT NULL
      ORDER BY c.similarity DESC, c.updated_at DESC, c.id
      LIMIT ? OFFSET ?
    `)
    this.summaryCandidatesStmt = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
        SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed_count,
        SUM(CASE WHEN status = 'stale' THEN 1 ELSE 0 END) AS stale_count
      FROM duplicate_candidates
    `)
    this.summaryAnalysesStmt = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS analyzed_count,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS queued_count,
        SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running_count,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS failed_count,
        MAX(CASE WHEN status = 'ready' THEN updated_at END) AS last_analyzed_at
      FROM duplicate_track_analyses
    `)
    this.insertResolutionRunStmt = db.prepare(`
      INSERT INTO duplicate_resolution_runs (
        id, candidate_id, action, kept_track_id, removed_track_id,
        expected_revision, source_snapshot_json, device_intents_json,
        state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?)
    `)
    this.markResolutionStorageDoneStmt = db.prepare(`
      UPDATE duplicate_resolution_runs
      SET state = 'storage_done', storage_receipt_json = ?, error = NULL,
          storage_done_at = ?, updated_at = ?
      WHERE id = ? AND state = 'planned'
    `)
    this.markResolutionCommittedStmt = db.prepare(`
      UPDATE duplicate_resolution_runs
      SET state = 'committed', error = NULL, committed_at = ?, updated_at = ?
      WHERE id = ? AND state = 'storage_done'
    `)
    this.markResolutionFailedStmt = db.prepare(`
      UPDATE duplicate_resolution_runs
      SET state = 'failed', error = ?, updated_at = ?
      WHERE id = ? AND state <> 'committed'
    `)
    this.listRecoverableResolutionRunsStmt = db.prepare(`
      SELECT * FROM duplicate_resolution_runs
      WHERE state = 'storage_done'
      ORDER BY storage_done_at, id
    `)
  }

  listEligibleTracks(): DuplicateTrackFacts[] {
    return (this.eligibleTracks.all() as TrackFactsRow[]).map(rowToTrackFacts)
  }

  listEligibleFolderIds(): number[] {
    return (this.eligibleFolderIdsStmt.all() as Array<{ folder_id: number }>).map(row => row.folder_id)
  }

  getTrackFacts(trackId: number): DuplicateTrackFacts | null {
    const row = this.trackById.get(trackId) as TrackFactsRow | undefined
    return row ? rowToTrackFacts(row) : null
  }

  getAnalysis(trackId: number): DuplicateAnalysisRecord | null {
    const row = this.analysisById.get(trackId) as AnalysisRow | undefined
    if (!row) return null
    let fingerprint: AudioFingerprint | null = null
    if (row.status === 'ready' && row.fingerprint_blob) {
      fingerprint = {
        algorithm: row.algorithm,
        algorithmVersion: row.algorithm_version,
        framesPerSecond: row.frames_per_second,
        delaySeconds: row.delay_seconds,
        durationSeconds: row.duration_seconds,
        frames: decodeFingerprintFrames(row.fingerprint_blob),
      }
    }
    return {
      trackId: row.track_id,
      sourceSignature: row.source_signature,
      status: row.status,
      fingerprint,
      fingerprintDigest: row.fingerprint_digest,
      error: row.error,
      updatedAt: row.updated_at,
    }
  }

  getReusableFingerprintRaw(
    trackId: number,
    expectedSourceSignature: string,
    algorithm: string,
    algorithmVersion: string,
  ): ReusableFingerprintRecord | null {
    const row = this.reusableFingerprintStmt.get(
      trackId,
      expectedSourceSignature,
      algorithm,
      algorithmVersion,
    ) as ReusableAnalysisRow | undefined
    if (!row) return null
    return {
      trackId: row.track_id,
      sourceSignature: row.source_signature,
      algorithm: row.algorithm,
      algorithmVersion: row.algorithm_version,
      fingerprintBlob: row.fingerprint_blob,
      fingerprintDigest: row.fingerprint_digest,
      framesPerSecond: row.frames_per_second,
      delaySeconds: row.delay_seconds,
      durationSeconds: row.duration_seconds,
      updatedAt: row.updated_at,
    }
  }

  getReusableFingerprint(
    trackId: number,
    expectedSourceSignature: string,
    algorithm: string,
    algorithmVersion: string,
  ): DuplicateAnalysisRecord | null {
    const raw = this.getReusableFingerprintRaw(
      trackId,
      expectedSourceSignature,
      algorithm,
      algorithmVersion,
    )
    if (!raw) return null
    return {
      trackId: raw.trackId,
      sourceSignature: raw.sourceSignature,
      status: 'ready',
      fingerprint: {
        algorithm: raw.algorithm,
        algorithmVersion: raw.algorithmVersion,
        framesPerSecond: raw.framesPerSecond,
        delaySeconds: raw.delaySeconds,
        durationSeconds: raw.durationSeconds,
        frames: decodeFingerprintFrames(raw.fingerprintBlob),
      },
      fingerprintDigest: raw.fingerprintDigest,
      error: null,
      updatedAt: raw.updatedAt,
    }
  }

  beginAnalysis(source: FingerprintSource, signature: string, provider: {
    algorithm: string
    algorithmVersion: string
  }): void {
    const now = new Date().toISOString()
    this.beginAnalysisTx({
      ...source,
      signature,
      algorithm: provider.algorithm,
      algorithmVersion: provider.algorithmVersion,
      now,
    })
  }

  saveAnalysis(source: FingerprintSource, signature: string, fingerprint: AudioFingerprint): string {
    if (fingerprint.frames.length === 0) throw new Error('A duplicate fingerprint cannot be empty.')
    const digest = fingerprintDigest(fingerprint.frames)
    const now = new Date().toISOString()
    this.saveAnalysisStmt.run({
      ...source,
      signature,
      algorithm: fingerprint.algorithm,
      algorithmVersion: fingerprint.algorithmVersion,
      blob: encodeFingerprintFrames(fingerprint.frames),
      digest,
      frameCount: fingerprint.frames.length,
      framesPerSecond: fingerprint.framesPerSecond,
      delaySeconds: fingerprint.delaySeconds ?? 0,
      durationSeconds: fingerprint.durationSeconds,
      now,
    })
    return digest
  }

  failAnalysis(source: FingerprintSource, signature: string, provider: {
    algorithm: string
    algorithmVersion: string
  }, error: unknown): void {
    const now = new Date().toISOString()
    const message = error instanceof Error ? error.message : String(error)
    this.failAnalysisStmt.run({
      ...source,
      signature,
      algorithm: provider.algorithm,
      algorithmVersion: provider.algorithmVersion,
      message,
      now,
    })
  }

  ensureIdentity(
    trackId: number,
    acousticDigest: string,
    algorithm: string,
    algorithmVersion: string,
  ): DuplicateIdentity {
    const current = this.identityByTrack.get(trackId) as IdentityRow | undefined
    if (current) {
      if (
        current.acoustic_digest === acousticDigest
        && current.algorithm === algorithm
        && current.algorithm_version === algorithmVersion
      ) {
        return identity(current)
      }
      const now = new Date().toISOString()
      this.updateIdentityStmt.run(acousticDigest, algorithm, algorithmVersion, now, trackId)
      return {
        id: current.id,
        trackId: current.track_id,
        acousticDigest,
        algorithm,
        algorithmVersion,
        createdAt: current.created_at,
        updatedAt: now,
      }
    }
    const id = randomUUID()
    const now = new Date().toISOString()
    this.insertIdentityStmt.run(id, trackId, acousticDigest, algorithm, algorithmVersion, now, now)
    return {
      id,
      trackId,
      acousticDigest,
      algorithm,
      algorithmVersion,
      createdAt: now,
      updatedAt: now,
    }
  }

  getIdentity(trackId: number): DuplicateIdentity | null {
    const row = this.identityByTrack.get(trackId) as IdentityRow | undefined
    return row ? identity(row) : null
  }

  private canonicalDecisionPair(
    left: DuplicateIdentity,
    right: DuplicateIdentity,
  ): { low: DuplicateIdentity; high: DuplicateIdentity; pairKey: string } {
    const low = left.id < right.id ? left : right
    const high = left.id < right.id ? right : left
    return { low, high, pairKey: `${low.id}:${high.id}` }
  }

  hasMatchingKeepBothDecision(left: DuplicateIdentity, right: DuplicateIdentity): boolean {
    if (left.algorithm !== right.algorithm || left.algorithmVersion !== right.algorithmVersion) return false
    const pair = this.canonicalDecisionPair(left, right)
    return Boolean(this.hasMatchingKeepBothStmt.get(
      pair.pairKey,
      pair.low.acousticDigest,
      pair.high.acousticDigest,
      pair.low.algorithm,
      pair.low.algorithmVersion,
    ))
  }

  saveKeepBothDecision(input: DuplicatePairDecisionInput): string {
    const pair = this.canonicalDecisionPair(input.lowIdentity, input.highIdentity)
    if (
      pair.low.algorithm !== pair.high.algorithm
      || pair.low.algorithmVersion !== pair.high.algorithmVersion
    ) throw new Error('Cannot persist a decision for incompatible fingerprints.')
    const now = input.createdAt ?? new Date().toISOString()
    const id = randomUUID()
    const row = this.upsertKeepBothDecisionStmt.get(
      id,
      pair.pairKey,
      pair.low.id,
      pair.high.id,
      pair.low.acousticDigest,
      pair.high.acousticDigest,
      pair.low.algorithm,
      pair.low.algorithmVersion,
      input.reason,
      input.source ?? 'database',
      now,
      now,
    ) as { id: string }
    return row.id
  }

  upsertCandidate(input: SaveDuplicateCandidateInput): { id: string; revision: number } {
    if (input.comparison.similarity <= 0.6) {
      throw new Error('Duplicate candidates must have similarity greater than 60%.')
    }
    const lowId = input.pair.lowTrack.id
    const highId = input.pair.highTrack.id
    if (lowId >= highId) throw new Error('Duplicate candidate track ids must be ordered.')
    const now = new Date().toISOString()
    return this.upsertCandidateStmt.get({
      id: randomUUID(),
      lowId,
      highId,
      status: input.status ?? 'pending',
      similarity: input.comparison.similarity,
      offsetFrames: input.comparison.offsetFrames,
      matchingFrames: input.comparison.matchingFrames,
      comparedFrames: input.comparison.comparedFrames,
      segmentsJson: JSON.stringify(input.comparison.segments),
      acousticRelation: input.classification.acousticRelation,
      editorialRelation: input.classification.editorialRelation,
      evidenceJson: JSON.stringify(input.classification.evidence),
      recommendationReasonsJson: JSON.stringify(input.recommendation.reasons),
      recommendedTrackId: input.recommendation.recommendedTrackId,
      lowFingerprintDigest: input.lowFingerprintDigest,
      highFingerprintDigest: input.highFingerprintDigest,
      prefilterJson: JSON.stringify({
        normalizedArtist: input.pair.normalizedArtist,
        lowBaseTitle: input.pair.lowTitle.base,
        highBaseTitle: input.pair.highTitle.base,
        titleSimilarity: input.pair.titleSimilarity,
        durationDifferenceSeconds: input.pair.durationDifferenceSeconds,
        allowedDurationDifferenceSeconds: input.pair.allowedDurationDifferenceSeconds,
      }),
      now,
    }) as { id: string; revision: number }
  }

  removeCandidatePair(lowTrackId: number, highTrackId: number): void {
    this.deleteCandidateByPairStmt.run(Math.min(lowTrackId, highTrackId), Math.max(lowTrackId, highTrackId))
  }

  markUnseenCandidatesStale(
    seenPairKeys: ReadonlySet<string>,
    scopedTrackIds?: ReadonlySet<number>,
  ): number {
    const candidates = this.listActiveCandidatePairsStmt.all() as Array<{
      id: string
      track_low_id: number
      track_high_id: number
    }>
    const now = new Date().toISOString()
    return this.markUnseenCandidatesStaleTx(candidates, seenPairKeys, now, scopedTrackIds)
  }

  dismissCandidate(candidateId: string, expectedRevision: number): void {
    const result = this.dismissCandidateStmt.run(new Date().toISOString(), candidateId, expectedRevision)
    if (result.changes !== 1) throw new Error('El caso cambió; actualizá la revisión antes de resolverlo.')
  }

  private candidateDetail(row: CandidateRow): DuplicateCandidateDetail | null {
    const low = this.getTrackFacts(row.track_low_id)
    const high = this.getTrackFacts(row.track_high_id)
    if (!low || !high || row.recommended_track_id == null) return null
    const recommendedIsLow = row.recommended_track_id === low.id
    const left = recommendedIsLow ? high : low
    const right = recommendedIsLow ? low : high
    const storedSegments = jsonArray<DuplicateSegment>(row.segments_json)
    const segments = recommendedIsLow
      ? storedSegments.map(segment => ({
          ...segment,
          leftStartSec: segment.rightStartSec,
          rightStartSec: segment.leftStartSec,
        }))
      : storedSegments
    const fpsRow = this.analysisFpsByTrackStmt.get(low.id) as { frames_per_second: number } | undefined
    const fps = fpsRow && fpsRow.frames_per_second > 0 ? fpsRow.frames_per_second : 1
    return {
      id: row.id,
      revision: row.revision,
      status: row.status,
      similarity: row.similarity,
      acousticRelation: row.acoustic_relation,
      editorialRelation: row.editorial_relation,
      recommendedTrackId: right.id,
      left: trackView(left),
      right: trackView(right),
      recommendationReasons: jsonArray<string>(row.recommendation_reasons_json),
      updatedAt: row.updated_at,
      alignmentOffsetSeconds: (recommendedIsLow ? -1 : 1) * row.alignment_offset_frames / fps,
      matchingFrames: row.matching_frames,
      comparedFrames: row.compared_frames,
      segments,
      evidence: jsonArray<DuplicateEvidence>(row.evidence_json),
      leftFingerprintDigest: recommendedIsLow
        ? row.high_fingerprint_digest
        : row.low_fingerprint_digest,
      rightFingerprintDigest: recommendedIsLow
        ? row.low_fingerprint_digest
        : row.high_fingerprint_digest,
    }
  }

  getCandidate(candidateId: string): DuplicateCandidateDetail | null {
    const row = this.candidateById.get(candidateId) as CandidateRow | undefined
    return row ? this.candidateDetail(row) : null
  }

  listCandidates(request: DuplicateListRequest = {}): DuplicateCandidateSummary[] {
    const status = request.status ?? 'pending'
    const limit = Math.max(1, Math.min(200, Math.floor(request.limit ?? 50)))
    const offset = Math.max(0, Math.floor(request.offset ?? 0))
    const rows = this.listCandidateSummariesStmt.all(status, limit, offset) as CandidateSummaryRow[]
    return rows.map(row => {
      const lowView = summarySideTrackView(row, 'low')
      const highView = summarySideTrackView(row, 'high')
      const recommendedIsLow = row.recommended_track_id === row.low_id
      const left = recommendedIsLow ? highView : lowView
      const right = recommendedIsLow ? lowView : highView
      return {
        id: row.id,
        revision: row.revision,
        status: row.status,
        similarity: row.similarity,
        acousticRelation: row.acoustic_relation,
        editorialRelation: row.editorial_relation,
        recommendedTrackId: right.id,
        left,
        right,
        recommendationReasons: jsonArray<string>(row.recommendation_reasons_json),
        updatedAt: row.updated_at,
      }
    })
  }

  summary(): DuplicateSummary {
    const candidates = this.summaryCandidatesStmt.get() as {
      pending_count: number | null
      dismissed_count: number | null
      stale_count: number | null
    }
    const analyses = this.summaryAnalysesStmt.get() as {
      analyzed_count: number | null
      queued_count: number | null
      running_count: number | null
      failed_count: number | null
      last_analyzed_at: string | null
    }
    return {
      pendingCount: candidates.pending_count ?? 0,
      analyzedCount: analyses.analyzed_count ?? 0,
      queuedCount: analyses.queued_count ?? 0,
      running: (analyses.running_count ?? 0) > 0,
      dismissedCount: candidates.dismissed_count ?? 0,
      staleCount: candidates.stale_count ?? 0,
      analyzingCount: analyses.running_count ?? 0,
      failedCount: analyses.failed_count ?? 0,
      lastAnalyzedAt: analyses.last_analyzed_at,
    }
  }

  createResolutionRun(input: DuplicateResolutionRunInput): string {
    const id = input.id ?? randomUUID()
    const now = new Date().toISOString()
    this.insertResolutionRunStmt.run(
      id,
      input.candidateId,
      input.action,
      input.keptTrackId,
      input.removedTrackId,
      input.expectedRevision,
      JSON.stringify(input.sourceSnapshot),
      JSON.stringify(input.deviceIntents ?? []),
      now,
      now,
    )
    return id
  }

  markResolutionStorageDone(id: string, storageReceipt: unknown): void {
    const now = new Date().toISOString()
    const result = this.markResolutionStorageDoneStmt.run(JSON.stringify(storageReceipt), now, now, id)
    if (result.changes !== 1) throw new Error('The duplicate resolution is not awaiting storage.')
  }

  markResolutionCommitted(id: string): void {
    const now = new Date().toISOString()
    const result = this.markResolutionCommittedStmt.run(now, now, id)
    if (result.changes !== 1) throw new Error('The duplicate resolution storage step is incomplete.')
  }

  markResolutionFailed(id: string, error: unknown): void {
    this.markResolutionFailedStmt.run(
      error instanceof Error ? error.message : String(error),
      new Date().toISOString(),
      id,
    )
  }

  listRecoverableResolutionRuns(): DuplicateResolutionRunRow[] {
    return this.listRecoverableResolutionRunsStmt.all() as DuplicateResolutionRunRow[]
  }
}
