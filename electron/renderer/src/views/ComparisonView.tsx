import { useDeferredValue, useEffect, useState } from 'react'
import type { ComparisonFilter, ComparisonRow } from '@shared/types/comparison'
import { useComparisonStore } from '@renderer/stores/comparisonStore'
import { Icon } from '@renderer/components/Icon'
import { ComparisonSummary, MoreFilters, TrackDetails } from '@renderer/components/comparison/Details'
import { Progress, Sources, SourcesModal } from '@renderer/components/comparison/Sources'
import { Results } from '@renderer/components/comparison/Results'
import { SourceIcon } from '@renderer/components/comparison/Visuals'
import { filters, names, quantity, when } from '@renderer/components/comparison/presentation'

type Dialog = 'sources' | 'summary' | 'filters' | { row: ComparisonRow; revision: string } | null
const quick: ComparisonFilter[] = ['all', 'missing', 'localOnly', 'review']

function Welcome({ connected }: { connected: boolean }) {
  return (
    <section className="cmp-welcome">
      <div className="cmp-mark" aria-hidden="true">
        <span>
          <SourceIcon source="local" size={32} />
        </span>
        <Icon name="compare" size={24} />
        <span>
          <SourceIcon source="spotify" size={32} />
        </span>
        <span>
          <SourceIcon source="apple" size={32} />
        </span>
      </div>
      <h2>{connected ? 'Elegí una fuente para comparar' : 'Conectá tu música'}</h2>
      <p>Compará tus archivos con lo que tenés guardado en Spotify, en Apple Music o en ambos servicios.</p>
      <Sources welcome />
    </section>
  )
}

export function ComparisonView() {
  const { status, previous, load, busy, run, error, notice, dismiss, undo, query, setQuery } = useComparisonStore()
  const [selected, setSelected] = useState<ComparisonFilter>('all')
  const [dialog, setDialog] = useState<Dialog>(null)
  const search = useDeferredValue(query)
  useEffect(() => {
    void load()
  }, [load])
  useEffect(() => {
    // An index belongs to one immutable snapshot. Close an old inspector
    // instead of reusing its index for a different song after refresh.
    setDialog(open => (open && typeof open === 'object' && open.revision !== status?.revision ? null : open))
  }, [status?.revision])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(dismiss, undo ? 10000 : 4500)
    return () => clearTimeout(timer)
  }, [notice, undo, dismiss])
  if (!status)
    return (
      <div className="cmp-empty" role="status">
        {error ?? 'Cargando la comparación…'}
        {error && (
          <button className="btn" onClick={() => void load()}>
            Reintentar
          </button>
        )}
      </div>
    )
  const { sources, counts, revision } = status
  const enabled = sources.filter(source => source.enabled)
  const active = enabled.length > 1
  const issues = enabled.filter(source => source.issue)
  const filter = counts[selected] == null ? 'all' : selected
  const close = () => setDialog(null)
  const manage = () => {
    if (previous) void load()
    else setDialog('sources')
  }
  const reset = () => {
    if (search) setQuery('')
    else setSelected('all')
  }
  return (
    <div className="cmp-view">
      <header className="cmp-header">
        <div>
          <h1>Comparar bibliotecas</h1>
          <div className="cmp-caption">
            {active && (
              <>
                <span>{quantity(counts.all ?? 0)}</span>
                <button onClick={() => setDialog('summary')} title="Detalle de la última comparación">
                  <Icon name="recent" size={14} />
                  {previous
                    ? 'Resultado anterior'
                    : issues.length
                      ? 'Comparación parcial'
                      : when(status.comparedAt)}
                </button>
              </>
            )}
            <span>
              <Icon name="lock" size={13} />
              Solo lectura
            </span>
          </div>
        </div>
        {active && (
          <div className="cmp-actions">
            {previous ? (
              <button className="btn" onClick={() => void load()}>
                Volver al resultado actual
              </button>
            ) : (
              <>
                <button className="btn" disabled={busy} onClick={manage}>
                  <Icon name="compare" size={15} />
                  Fuentes
                </button>
                <button className="btn primary" disabled={busy} onClick={() => void run({ kind: 'refresh' })}>
                  <Icon name="sync" size={15} />
                  Actualizar
                </button>
              </>
            )}
          </div>
        )}
      </header>
      {status.storageWarning && active && (
        <p className="cmp-alert" role="alert">
          {status.storageWarning}
        </p>
      )}
      {!active && <Welcome connected={sources.length > 1} />}
      {active && (
        <>
          {busy && <Progress />}
          {issues.length > 0 && !previous && (
            <div className="cmp-alert" role="status">
              <Icon name="info" size={17} />
              <div>
                {issues.map(s => (
                  <div key={s.provider}>
                    <b>{names[s.provider]}</b> · {s.issue}
                  </div>
                ))}
              </div>
              {status.previousAt && (
                <button disabled={busy} onClick={() => void load(true)} title={when(status.previousAt)}>
                  Ver último resultado completo
                </button>
              )}
              <button disabled={busy} onClick={manage}>
                Revisar fuentes
              </button>
            </div>
          )}
          {previous && (
            <div className="cmp-alert" role="status">
              Resultados del {new Date(status.comparedAt!).toLocaleString('es-AR')}. Las decisiones se toman en la
              comparación actual.
            </div>
          )}
          {error && (
            <div className="cmp-alert" role="alert">
              <span>{error}</span>
              <button onClick={dismiss}>Cerrar</button>
            </div>
          )}
          <div className="cmp-filters" role="group" aria-label="Filtrar grabaciones">
            <div className="cmp-segment">
              {quick.map(key => (
                <button
                  key={key}
                  aria-pressed={filter === key}
                  disabled={counts[key] === null}
                  title={counts[key] === null ? 'Esperando una lectura completa' : undefined}
                  onClick={() => setSelected(key)}
                >
                  {filters[key]}
                  <small className={key === 'review' ? 'cmp-warning' : ''}>
                    {counts[key]?.toLocaleString('es-AR') ?? '…'}
                  </small>
                </button>
              ))}
            </div>
            <button
              className="btn cmp-more"
              title="Más filtros"
              aria-label="Más filtros"
              aria-pressed={!quick.includes(filter)}
              onClick={() => setDialog('filters')}
            >
              <Icon name="sliders" size={15} />
              <span>{quick.includes(filter) ? 'Más filtros' : filters[filter]}</span>
            </button>
          </div>
          <Results
            status={status}
            search={search}
            filter={filter}
            inspect={row => setDialog({ row, revision })}
            reset={reset}
            sources={manage}
          />
        </>
      )}
      {dialog === 'sources' && <SourcesModal close={close} />}
      {dialog === 'summary' && <ComparisonSummary status={status} close={close} />}
      {dialog === 'filters' && <MoreFilters status={status} close={close} filter={filter} choose={setSelected} />}
      {dialog && typeof dialog === 'object' && dialog.revision === revision && (
        <TrackDetails row={dialog.row} status={status} close={close} />
      )}
      {notice && !dialog && (
        <div className="cmp-toast">
          <span role="status">{notice}</span>
          {undo && !previous && (
            <button className="cmp-link" disabled={busy} onClick={() => void run({ kind: 'undo', revision })}>
              Deshacer
            </button>
          )}
          <button onClick={dismiss} aria-label="Cerrar aviso">
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
    </div>
  )
}
