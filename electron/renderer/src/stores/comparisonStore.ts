import { create } from 'zustand'
import type { ComparisonAction, ComparisonProgress, ComparisonStatus } from '@shared/types/comparison'
import { useActivityCenterStore } from './activityCenterStore'

interface State {
  status: ComparisonStatus | null
  progress: ComparisonProgress | null
  busy: boolean
  previous: boolean
  query: string
  error: string | null
  notice: string | null
  undo: boolean
  setQuery: (value: string) => void
  dismiss: () => void
  load: (previous?: boolean) => Promise<void>
  run: (action: ComparisonAction) => Promise<boolean>
  cancel: () => void
}

export function progressText(progress: ComparisonProgress | null) {
  if (!progress) return 'Preparando la comparación…'
  const phase = {
    connecting: 'Esperando autorización…',
    local: 'Leyendo archivos locales',
    spotify: 'Leyendo Me gusta de Spotify',
    apple: 'Leyendo Apple Music',
    matching: 'Comparando grabaciones…',
    saving: 'Guardando el resultado…',
  }[progress.phase]
  return progress.total ? `${phase} · ${progress.done ?? 0} de ${progress.total}` : phase
}

export function comparisonMessage(error: unknown) {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    : 'No se pudo completar la comparación.'
}

let generation = 0
const activityId = 'library:comparison'
function activity(
  progress: ComparisonProgress | null,
  ending?: 'error' | 'success' | 'warning' | 'info',
  detail?: string,
) {
  const center = useActivityCenterStore.getState()
  center.upsert({
    id: activityId,
    category: 'library',
    status: ending ?? 'running',
    title: 'Comparar bibliotecas',
    detail: detail ?? progressText(progress),
    actionIds: ['open-comparison'],
    progress: progress?.total
      ? {
          total: progress.total,
          completed: progress.done ?? 0,
          percent: Math.round((100 * (progress.done ?? 0)) / progress.total),
          label: progressText(progress),
        }
      : null,
  })
}

export const useComparisonStore = create<State>((set, get) => ({
  status: null,
  progress: null,
  busy: false,
  query: '',
  error: null,
  notice: null,
  undo: false,
  previous: false,
  setQuery: value => set({ query: value.slice(0, 256) }),
  dismiss: () => set({ notice: null, error: null, undo: false }),
  async load(previous = false) {
    if (get().busy) return
    const request = ++generation
    try {
      const status = await window.api.comparison.status(previous)
      if (request === generation)
        set({ status, previous, error: null, progress: status.progress, notice: null, undo: false })
    } catch (error) {
      if (request === generation) set({ error: comparisonMessage(error) })
    }
  },
  async run(action) {
    if (get().busy || get().previous) return false
    ++generation
    const initial = get().status?.revision
    set({ busy: true, error: null, notice: null, undo: false, progress: null })
    const show = ['connect', 'refresh', 'import'].includes(action.kind)
    let cancelled = false
    const off = window.api.comparison.onProgress(progress => {
      set({ progress })
      if (show && progress) activity(progress)
    })
    try {
      const status = await window.api.comparison.run(action)
      cancelled = status.revision === initial
      const partial = status.sources.some(s => s.enabled && s.issue)
      const message = cancelled
        ? 'Se conservó el resultado anterior.'
        : partial
          ? 'Comparación parcial. Hay fuentes sin verificar.'
          : 'Comparación actualizada.'
      const decision = action.kind === 'decide' || action.kind === 'reopen'
      set({
        status,
        undo: decision && !cancelled,
        previous: false,
        notice: cancelled
          ? null
          : action.kind === 'decide'
            ? action.same
              ? 'Versiones agrupadas en Crate.'
              : 'Versiones separadas en Crate.'
            : action.kind === 'reopen'
              ? 'La coincidencia volvió a revisión.'
              : action.kind === 'undo'
                ? 'Decisión deshecha.'
                : action.kind === 'disconnect'
                  ? 'Fuente desconectada.'
                  : partial || action.kind === 'enable'
                    ? null
                    : message,
        ...(action.kind === 'disconnect' || action.kind === 'connect' || action.kind === 'import'
          ? { query: '' }
          : {}),
      })
      if (show) activity(null, cancelled ? 'info' : partial ? 'warning' : 'success', message)
      if (action.kind === 'disconnect') useActivityCenterStore.getState().remove(activityId)
      return !cancelled
    } catch (error) {
      const message = comparisonMessage(error)
      set({ error: message })
      if (show) activity(null, 'error', 'No se completó la comparación.')
      return false
    } finally {
      off()
      set({ busy: false, progress: null })
    }
  },
  cancel() {
    void window.api.comparison.cancel().catch(error => set({ error: comparisonMessage(error) }))
  },
}))
