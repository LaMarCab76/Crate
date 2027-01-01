import { comparisonFilters, type ComparisonAction, type ComparisonQuery } from '../../../shared/types/comparison.ts'

function invalid(): never {
  throw new Error('Solicitud de comparación inválida.')
}
function request(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  return input as Record<string, unknown>
}
export function revisionOf(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/.test(value)) invalid()
  return value
}
export function indexOf(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid()
  return value
}
function flag(value: unknown) {
  if (typeof value !== 'boolean') invalid()
  return value
}
export function queryOf(input: unknown): ComparisonQuery {
  const { revision, filter, search, sort, descending, offset, limit } = request(input)
  const known = comparisonFilters.find(key => key === filter)
  if (
    !known ||
    typeof search !== 'string' ||
    search.length > 256 ||
    (sort !== 'title' && sort !== 'album' && sort !== 'default') ||
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 250
  )
    invalid()
  return {
    revision: revisionOf(revision),
    filter: known,
    search,
    sort,
    descending: flag(descending),
    offset: indexOf(offset),
    limit,
  }
}

// Construct fresh objects. In particular never forward renderer-provided file
// paths, endpoints, connection identifiers, tokens, or extra fields.
export function actionOf(input: unknown): ComparisonAction {
  const { kind, provider, revision, index, same, enabled, decision, clientId } = request(input)
  switch (kind) {
    case 'import':
    case 'connect':
    case 'disconnect':
    case 'enable':
      if (provider !== 'apple' && provider !== 'spotify') invalid()
      if (kind === 'connect' && provider === 'spotify' && clientId != null) {
        if (typeof clientId !== 'string' || !/^[0-9A-Za-z]{32}$/.test(clientId)) invalid()
        return { kind, provider, clientId }
      }
      return kind === 'enable' ? { kind, provider, enabled: flag(enabled) } : { kind, provider }
    case 'decide':
      return { kind, revision: revisionOf(revision), index: indexOf(index), same: flag(same) }
    case 'reopen':
      return { kind, revision: revisionOf(revision), index: indexOf(index), decision: indexOf(decision) }
    case 'undo':
      return { kind, revision: revisionOf(revision) }
    case 'refresh':
      return { kind }
    default:
      return invalid()
  }
}
