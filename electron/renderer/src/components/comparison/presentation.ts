import type {
  ComparisonCells,
  ComparisonFilter,
  ComparisonProvider,
  ComparisonReason,
  ComparisonSource,
} from '@shared/types/comparison'

export const names: Record<ComparisonProvider, string> = {
  local: 'Local',
  spotify: 'Spotify',
  apple: 'Apple Music',
}
export const scope = { local: 'Archivos', spotify: 'Me gusta', apple: 'Biblioteca' }
export const filters: Record<ComparisonFilter, string> = {
  all: 'Todas',
  missing: 'Faltan en local',
  localOnly: 'Solo en local',
  review: 'Por revisar',
  common: 'En todas',
  noSpotify: 'Faltan en Spotify',
  noApple: 'Faltan en Apple Music',
  manual: 'Revisadas',
}

export const reasonText: Record<ComparisonReason, string> = {
  isrc: 'Coinciden el código de grabación (ISRC) y la versión. Las duraciones son compatibles.',
  metadata: 'Coinciden el título, el artista principal, la versión y la duración. Falta un ISRC común.',
  version: 'Las etiquetas indican ediciones diferentes. Comprobá si es la misma grabación.',
  differentIsrc: 'Los códigos de grabación (ISRC) son diferentes. Revisá si corresponden a la misma versión.',
  explicit: 'Una versión figura como explícita y la otra como censurada.',
  duration: 'La diferencia de duración supera el margen de coincidencia automática.',
  missingDuration: 'Falta la duración en una de las fuentes. Revisá la edición y el álbum.',
  credits: 'Coincide el ISRC, pero los títulos o los artistas difieren.',
  alternateTitle: 'El álbum, el artista y la duración coinciden. El título es diferente.',
  ambiguous: 'Hay más de una coincidencia posible. Revisá el par destacado.',
  conflict: 'Una tercera pista tiene datos incompatibles. Comprobá las ediciones antes de agrupar.',
}
export const cellLabel = { yes: 'Guardada', no: 'Ausente', review: 'Por revisar', unread: 'Sin verificar' }

export function outcome(cells: ComparisonCells) {
  const states = Object.values(cells)
  if (states.includes('review')) return ['review', 'Revisar']
  if (cells.local === 'no') return ['missing', 'Falta en local']
  if (states.includes('unread')) return ['partial', 'Incompleta']
  if (states.every(value => value === 'yes')) return ['common', states.length === 3 ? 'En todas' : 'En ambas']
  if (cells.spotify !== 'yes' && cells.apple !== 'yes' && cells.local === 'yes')
    return ['localOnly', 'Solo en local']
  return cells.spotify === 'no' ? ['noSpotify', 'Falta en Spotify'] : ['noApple', 'Falta en Apple Music']
}

export function when(value: number | null) {
  if (!value) return 'Sin comparar'
  const date = new Date(value)
  const day = date.toDateString() === new Date().toDateString() ? 'Hoy' : date.toLocaleDateString('es-AR')
  return day + ', ' + date.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false })
}
export function duration(ms: number | null) {
  if (!ms) return '—'
  const sec = Math.round(ms / 1000)
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0')
}
export function quantity(n: number) {
  return n === 1 ? '1 grabación' : n.toLocaleString('es-AR') + ' grabaciones'
}
export function description(s: ComparisonSource) {
  if (!s.enabled) return 'En pausa'
  if (s.issue) return 'Sin verificar'
  const count = s.count.toLocaleString('es-AR')
  return (
    (s.mode === 'file' ? 'Copia · ' : '') +
    scope[s.provider] +
    ' · ' +
    count +
    (s.count === 1 ? ' canción' : ' canciones')
  )
}
