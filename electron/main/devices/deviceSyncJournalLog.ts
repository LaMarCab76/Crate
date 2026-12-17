import { appendFile, readFile, stat, unlink } from 'node:fs/promises'
import type {
  DeviceJournalStatus,
  DeviceSyncActionKind,
  DeviceSyncPhase,
} from '@shared/types/device-sync'

export const MAX_JOURNAL_EVENTS_BYTES = 64 * 1024 * 1024

export type JournalEventStepStatus = 'pending' | 'running' | 'completed' | 'failed'
export type JournalEventStepOutcome = 'applied' | 'optimized' | 'skipped'

export interface ReplayableJournalStep {
  id: string
  kind: DeviceSyncActionKind | 'optimize_artwork'
  relativePath: string
  sourcePath: string | null
  destinationPath: string | null
  status: JournalEventStepStatus
  outcome?: JournalEventStepOutcome
  error?: string
  startedAt?: string
  completedAt?: string
  bytesSaved?: number
}

export interface ReplayableSyncJournal {
  status: DeviceJournalStatus
  phase: DeviceSyncPhase | null
  updatedAt: string
  eventsEpoch?: string
  actions: ReplayableJournalStep[]
  artwork: ReplayableJournalStep[]
  pcTargetImported?: boolean
}

export type SyncJournalEvent =
  | {
      type: 'step_running'
      epoch?: string
      list: 'actions' | 'artwork'
      stepId: string
      phase: DeviceSyncPhase
      updatedAt: string
    }
  | {
      type: 'step_completed'
      epoch?: string
      list: 'actions' | 'artwork'
      stepId: string
      outcome: JournalEventStepOutcome
      completedAt: string
      bytesSaved?: number
    }
  | {
      type: 'step_failed'
      epoch?: string
      list: 'actions' | 'artwork'
      stepId: string
      error: string
      completedAt: string
    }
  | {
      type: 'artwork_upsert_completed'
      epoch?: string
      stepId: string
      relativePath: string
      sourcePath: string
      destinationPath: string
      outcome: 'optimized' | 'skipped'
      completedAt: string
      bytesSaved?: number
    }
  | {
      type: 'pc_target_imported'
      epoch?: string
      updatedAt: string
    }

const VALID_PHASES = new Set<string>([
  'planning',
  'copying',
  'deleting',
  'optimizing_artwork',
  'refreshing',
  'writing_state',
  'complete',
])

const VALID_OUTCOMES = new Set<string>(['applied', 'optimized', 'skipped'])

export function journalEventsPath(journalPath: string): string {
  return `${journalPath}.events.ndjson`
}

export function serializeSyncJournalEvents(events: readonly SyncJournalEvent[]): string {
  if (events.length === 0) return ''
  return `${events.map(event => JSON.stringify(event)).join('\n')}\n`
}

export async function appendSyncJournalEvents(
  journalPath: string,
  events: readonly SyncJournalEvent[],
): Promise<void> {
  if (events.length === 0) return
  await appendFile(journalEventsPath(journalPath), serializeSyncJournalEvents(events), 'utf8')
}

export async function removeSyncJournalEvents(journalPath: string): Promise<void> {
  await unlink(journalEventsPath(journalPath)).catch(() => undefined)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidEpoch(journal: ReplayableSyncJournal, eventEpoch: unknown): boolean {
  if (journal.eventsEpoch === undefined) {
    return eventEpoch === undefined
  }
  return eventEpoch === journal.eventsEpoch
}

export function applySyncJournalEventsText(
  journal: ReplayableSyncJournal,
  text: string,
  options: {
    maxSteps?: number
    onMalformedLine?: (lineNumber: number, error: unknown) => void
  } = {},
): number {
  const maxSteps = options.maxSteps ?? 100_000
  const actionById = new Map(journal.actions.map(step => [step.id, step]))
  const artworkById = new Map(journal.artwork.map(step => [step.id, step]))

  const lookupStep = (list: unknown, stepId: unknown): ReplayableJournalStep | null => {
    if (typeof stepId !== 'string') return null
    if (list === 'actions') return actionById.get(stepId) ?? null
    if (list === 'artwork') return artworkById.get(stepId) ?? null
    return null
  }

  let applied = 0
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].trim()
    if (!raw) continue

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      options.onMalformedLine?.(index + 1, error)
      continue
    }

    if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') {
      options.onMalformedLine?.(index + 1, new Error('Journal event line is not a valid event object'))
      continue
    }

    if (!isValidEpoch(journal, parsed.epoch)) continue

    switch (parsed.type) {
      case 'step_running': {
        const step = lookupStep(parsed.list, parsed.stepId)
        if (!step || typeof parsed.phase !== 'string' || !VALID_PHASES.has(parsed.phase)) continue
        if (typeof parsed.updatedAt !== 'string') continue
        step.status = 'running'
        step.startedAt = parsed.updatedAt
        delete step.completedAt
        delete step.error
        delete step.outcome
        delete step.bytesSaved
        journal.status = 'running'
        journal.phase = parsed.phase as DeviceSyncPhase
        journal.updatedAt = parsed.updatedAt
        applied += 1
        break
      }
      case 'step_completed': {
        const step = lookupStep(parsed.list, parsed.stepId)
        if (!step || typeof parsed.outcome !== 'string' || !VALID_OUTCOMES.has(parsed.outcome)) continue
        if (typeof parsed.completedAt !== 'string') continue
        step.status = 'completed'
        step.outcome = parsed.outcome as JournalEventStepOutcome
        step.completedAt = parsed.completedAt
        if (typeof parsed.bytesSaved === 'number' && Number.isFinite(parsed.bytesSaved) && parsed.bytesSaved > 0) {
          step.bytesSaved = parsed.bytesSaved
        } else {
          delete step.bytesSaved
        }
        delete step.error
        journal.updatedAt = parsed.completedAt
        applied += 1
        break
      }
      case 'step_failed': {
        const step = lookupStep(parsed.list, parsed.stepId)
        if (!step || typeof parsed.error !== 'string' || typeof parsed.completedAt !== 'string') continue
        step.status = 'failed'
        step.error = parsed.error
        step.completedAt = parsed.completedAt
        journal.status = 'failed'
        journal.updatedAt = parsed.completedAt
        applied += 1
        break
      }
      case 'artwork_upsert_completed': {
        if (
          typeof parsed.stepId !== 'string' ||
          typeof parsed.relativePath !== 'string' ||
          typeof parsed.sourcePath !== 'string' ||
          typeof parsed.destinationPath !== 'string' ||
          (parsed.outcome !== 'optimized' && parsed.outcome !== 'skipped') ||
          typeof parsed.completedAt !== 'string'
        ) continue

        let step = artworkById.get(parsed.stepId)
        if (!step) {
          if (journal.artwork.length >= maxSteps) continue
          step = {
            id: parsed.stepId,
            kind: 'optimize_artwork',
            relativePath: parsed.relativePath,
            sourcePath: parsed.sourcePath,
            destinationPath: parsed.destinationPath,
            status: 'pending',
          }
          journal.artwork.push(step)
          artworkById.set(step.id, step)
        } else {
          step.sourcePath = parsed.sourcePath
          step.destinationPath = parsed.destinationPath
        }
        step.status = 'completed'
        step.outcome = parsed.outcome
        step.completedAt = parsed.completedAt
        if (typeof parsed.bytesSaved === 'number' && Number.isFinite(parsed.bytesSaved) && parsed.bytesSaved > 0) {
          step.bytesSaved = parsed.bytesSaved
        } else {
          delete step.bytesSaved
        }
        delete step.error
        journal.updatedAt = parsed.completedAt
        applied += 1
        break
      }
      case 'pc_target_imported': {
        if (typeof parsed.updatedAt !== 'string') continue
        journal.pcTargetImported = true
        journal.updatedAt = parsed.updatedAt
        applied += 1
        break
      }
      default:
        break
    }
  }

  return applied
}

export async function replaySyncJournalEventsFile(
  journalPath: string,
  journal: ReplayableSyncJournal,
  options: {
    maxBytes?: number
    maxSteps?: number
    onMalformedLine?: (lineNumber: number, error: unknown) => void
  } = {},
): Promise<number> {
  const eventsFile = journalEventsPath(journalPath)
  let info
  try {
    info = await stat(eventsFile)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  const maxBytes = options.maxBytes ?? MAX_JOURNAL_EVENTS_BYTES
  if (!info.isFile() || info.size > maxBytes) {
    throw new Error(`Journal events file is not a regular file or exceeds ${maxBytes} bytes`)
  }
  const content = await readFile(eventsFile, 'utf8')
  return applySyncJournalEventsText(journal, content, options)
}
