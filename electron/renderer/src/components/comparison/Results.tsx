import { useEffect, useState, type CSSProperties, type KeyboardEvent } from 'react'
import type {
  ComparisonFilter,
  ComparisonPage,
  ComparisonProvider,
  ComparisonQuery,
  ComparisonRow,
  ComparisonStatus,
} from '@shared/types/comparison'
import { useVirtualRows } from '@renderer/utils/useVirtualRows'
import { comparisonMessage, useComparisonStore } from '@renderer/stores/comparisonStore'
import { Icon } from '../Icon'
import { cellLabel, filters, names, outcome, scope } from './presentation'
import { Cover, SourceIcon } from './Visuals'

interface ResultsProps {
  status: ComparisonStatus
  filter: ComparisonFilter
  search: string
  inspect: (row: ComparisonRow) => void
  reset: () => void
  sources: () => void
}

const rowHeight = 58
type Sort = Pick<ComparisonQuery, 'sort' | 'descending'>

function cell(source: ComparisonProvider, row: ComparisonRow) {
  const value = row.cells[source]!
  const label = names[source] + ', ' + cellLabel[value]
  return (
    <span key={source} className={`cmp-cell cmp-${source} is-${value}`} role="img" aria-label={label} title={label}>
      {value === 'yes' ? (
        <Icon name="check" size={14} stroke={2.25} />
      ) : value === 'review' ? (
        '?'
      ) : value === 'no' ? (
        '—'
      ) : (
        '…'
      )}
    </span>
  )
}

function arrows(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  event.preventDefault()
  const row = event.currentTarget
  const target = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling
  if (target instanceof HTMLButtonElement) target.focus()
}

// Fixed-height virtualization and bounded IPC. Neighbouring virtual windows
// share the same page, including the keyboard overscan.
function Body({ status, filter, search, inspect, reset, sort, descending, sources }: ResultsProps & Sort) {
  const [page, setPage] = useState<ComparisonPage>()
  const [error, setError] = useState('')
  const total = page?.total ?? (search ? 0 : (status.counts[filter] ?? 0))
  const { setBody, window: range } = useVirtualRows(total, rowHeight, 8)
  const offset = Math.floor(range.start / 80) * 80
  const { revision } = status
  const columns = status.sources.filter(source => source.enabled)
  useEffect(() => {
    let active = true
    void window.api.comparison.page({ revision, filter, offset, limit: 200, search, sort, descending }).then(
      next => {
        if (active && revision === next.revision) {
          setPage(next)
          setError('')
        }
      },
      err => {
        if (active) setError(comparisonMessage(err))
      },
    )
    return () => {
      active = false
    }
  }, [revision, filter, search, sort, descending, offset])
  const start = page && range.start >= page.offset ? range.start - page.offset : -1
  const rows = page && start >= 0 ? page.rows.slice(start, range.end - page.offset) : []
  return (
    <>
      <div className="cmp-scroll" aria-label="Resultados de comparación" tabIndex={0}>
        {error ? (
          <div className="cmp-empty">
            <p role="alert">{error}</p>
            <button className="btn" onClick={() => void useComparisonStore.getState().load()}>
              Recargar
            </button>
          </div>
        ) : (
          <div ref={setBody} style={{ height: total * rowHeight, paddingTop: range.padTop }}>
            {rows.map(row => {
              const [state, label] = outcome(row.cells)
              return (
                <button
                  key={row.index}
                  className="cmp-grid cmp-row"
                  style={{ height: rowHeight }}
                  onKeyDown={arrows}
                  onClick={() => inspect(row)}
                  aria-haspopup="dialog"
                >
                  <span className="cmp-track">
                    <Cover row={row} />
                    <span className="cmp-copy">
                      <b>{row.title}</b>
                      <small>{row.artist || 'Artista desconocido'}</small>
                    </span>
                  </span>
                  <span className="cmp-album">{row.album || '—'}</span>
                  {columns.map(source => cell(source.provider, row))}
                  <span className={'cmp-state is-' + state}>
                    <span>{label}</span>
                  </span>
                  <Icon name="chevronRight" size={14} className="cmp-chevron" />
                </button>
              )
            })}
          </div>
        )}
        {!error && !page && (
          <p className="cmp-loading" role="status">
            Cargando canciones…
          </p>
        )}
        {!error && page && !total && (
          <div className="cmp-empty">
            <Icon name={search ? 'search' : 'compare'} size={30} />
            <strong>
              {search
                ? 'Sin resultados para esa búsqueda'
                : filter === 'review'
                  ? 'No quedan coincidencias por revisar'
                  : filter === 'missing'
                    ? 'No faltan canciones en local'
                    : filter === 'all'
                      ? 'No hay canciones para comparar'
                      : 'No hay canciones con este filtro'}
            </strong>
            <button className="btn" onClick={filter === 'all' && !search ? sources : reset}>
              {search ? 'Limpiar búsqueda' : filter === 'all' ? 'Ver fuentes' : 'Ver todas'}
            </button>
          </div>
        )}
      </div>
      <footer className="cmp-bottom">
        <span role="status">
          {filters[filter]} · {total.toLocaleString('es-AR')} de {status.counts.all?.toLocaleString('es-AR')}
        </span>
        <span className="cmp-legend">
          <span>
            <Icon name="check" size={14} />
            Guardada
          </span>
          <span>— Ausente</span>
          <span>
            <b>?</b> Por revisar
          </span>
          {columns.some(source => source.issue) && <span>… Sin verificar</span>}
        </span>
      </footer>
    </>
  )
}

export function Results(props: ResultsProps) {
  const [sorting, setSorting] = useState<Sort>({ sort: 'default', descending: false })
  const columns = props.status.sources.filter(source => source.enabled)
  const sortBy = (sort: Sort['sort']) =>
    setSorting(old =>
      old.sort !== sort
        ? { sort, descending: false }
        : old.descending
          ? { sort: 'default', descending: false }
          : { sort, descending: true },
    )
  const sortable = (key: Sort['sort'], label: string) => (
    <button
      className={key === 'album' ? 'cmp-album' : ''}
      onClick={() => sortBy(key)}
      title={'Ordenar por ' + label.toLowerCase()}
    >
      {label}
      <Icon name={sorting.sort === key ? (sorting.descending ? 'chevronDown' : 'chevronUp') : 'sortAZ'} size={13} />
    </button>
  )
  return (
    <div className="cmp-results" style={{ '--cmp-columns': columns.length } as CSSProperties}>
      <div className="cmp-grid cmp-fields">
        {sortable('title', 'Canción')}
        {sortable('album', 'Álbum')}
        {columns.map(({ provider, mode, issue }) => (
          <button
            key={provider}
            className="cmp-heading"
            onClick={props.sources}
            title={names[provider] + ' · ' + scope[provider]}
            aria-label={names[provider] + ' · ' + scope[provider]}
          >
            <SourceIcon source={provider} size={17} />
            <span>
              {names[provider]}
              <small>
                {issue ? 'Sin verificar' : mode === 'file' ? 'Copia · ' + scope[provider] : scope[provider]}
              </small>
            </span>
            <span className="cmp-compact">{provider === 'apple' ? 'Apple' : names[provider]}</span>
          </button>
        ))}
        <span className="cmp-state">Estado</span>
      </div>
      <Body
        key={JSON.stringify([props.status.revision, props.filter, props.search, sorting])}
        {...props}
        {...sorting}
      />
    </div>
  )
}
