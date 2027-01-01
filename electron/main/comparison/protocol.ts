import type { ComparisonProgress, ComparisonRemote } from '../../../shared/types/comparison.ts'
import type { Command, RawSong, Result } from './domain.ts'

export type Input =
  | { type: 'init'; userData: string; helpers: string; direct: Record<ComparisonRemote, boolean> }
  | { type: 'request'; id: number; command: Command }
  | { type: 'cancel'; id: number }
  | { type: 'spotify'; id: number; songs?: RawSong[]; error?: string; retryAt?: number }

export type Output =
  | { type: 'result'; id: number; result: Result }
  | { type: 'error'; id: number; message: string }
  | { type: 'progress'; id: number; progress: ComparisonProgress }
  | { type: 'spotify'; id: number; connection: string }
