import { useEffect, useState } from 'react'
import type { ComparisonDetail, ComparisonFilter, ComparisonRow, ComparisonStatus } from '@shared/types/comparison'
import { comparisonFilters } from '@shared/types/comparison'
import { comparisonMessage, useComparisonStore } from '@renderer/stores/comparisonStore'
import { Icon } from '../Icon'
import { ModalShell } from '../ModalShell'
import { description, duration, filters, names, outcome, quantity, reasonText, when } from './presentation'
import { Cover, SourceIcon } from './Visuals'

type Props = { status: ComparisonStatus; close: () => void }

export function ComparisonSummary({ status, close }: Props) {
  return (
    <ModalShell
      title="Última comparación"
      onClose={close}
      footer={
        <button className="btn primary" onClick={close}>
          Listo
        </button>
      }
    >
      <div className="cmp-dialog">
        <p>
          {when(status.comparedAt)} · {quantity(status.counts.all ?? 0)} · {status.counts.review} por revisar
        </p>
        <div className="cmp-group">
          {status.sources
            .filter(s => s.enabled)
            .map(s => (
              <div className="cmp-source" key={s.provider}>
                <SourceIcon source={s.provider} size={26} />
                <div className="cmp-source-copy">
                  <strong>{names[s.provider]}</strong>
                  <span>{s.issue ?? description(s)}</span>
                  {s.updatedAt && <small>Última lectura completa · {when(s.updatedAt)}</small>}
                </div>
                <Icon name={s.issue ? 'info' : 'check'} size={17} />
              </div>
            ))}
        </div>
        <p className="cmp-muted">
          Cada grabación cuenta una vez aunque esté en varias fuentes. Las versiones por revisar quedan agrupadas de
          forma provisoria. Las copias importadas se actualizan al volver a elegir un archivo.
        </p>
      </div>
    </ModalShell>
  )
}

export function MoreFilters({
  status,
  close,
  filter,
  choose,
}: Props & { filter: ComparisonFilter; choose: (key: ComparisonFilter) => void }) {
  return (
    <ModalShell title="Filtrar canciones" onClose={close}>
      <div className="cmp-dialog">
        <div className="cmp-group">
          {comparisonFilters.map(key => {
            const count = status.counts[key]
            if (count === null && (key === 'noSpotify' || key === 'noApple')) return null
            return (
              <button
                className="cmp-choice"
                key={key}
                disabled={count === null}
                aria-pressed={filter === key}
                onClick={() => {
                  choose(key)
                  close()
                }}
              >
                <span>{filter === key && <Icon name="check" size={15} />}</span>
                {key === 'common' && status.sources.filter(s => s.enabled).length === 2 ? 'En ambas' : filters[key]}
                <small>{count?.toLocaleString('es-AR') ?? '…'}</small>
              </button>
            )
          })}
        </div>
        <p className="cmp-muted">
          Se compara lo que guardaste en cada fuente. Una canción del catálogo puede estar ausente de tu biblioteca.
        </p>
      </div>
    </ModalShell>
  )
}

export function TrackDetails({ row, status, close }: Props & { row: ComparisonRow }) {
  const { run, busy, previous, error } = useComparisonStore()
  const [detail, setDetail] = useState<ComparisonDetail>()
  const [failed, setFailed] = useState('')
  const { revision } = status
  const { index } = row
  useEffect(() => {
    let alive = true
    void window.api.comparison.detail(revision, index).then(
      result => {
        if (alive) setDetail(result)
      },
      e => {
        if (alive) setFailed(comparisonMessage(e))
      },
    )
    return () => {
      alive = false
    }
  }, [revision, index])
  const decide = async (same: boolean) => {
    if (await run({ kind: 'decide', revision, index, same })) close()
  }
  const reopen = async (decision: number) => {
    if (await run({ kind: 'reopen', revision, index, decision })) close()
  }
  const reviewing = !!detail?.review
  const [a, b] = detail?.review?.map(i => detail.tracks[i]) ?? []
  const difference =
    a?.durationMs && b?.durationMs ? Math.round(Math.abs(a.durationMs - b.durationMs) / 1000) : null
  return (
    <ModalShell
      title={reviewing ? 'Revisar coincidencia' : 'Detalle de la canción'}
      onClose={close}
      footer={
        reviewing && !previous ? (
          <>
            <button className="btn ghost cmp-later" onClick={close}>
              Más tarde
            </button>
            <button className="btn" disabled={busy} onClick={() => void decide(false)}>
              Son distintas
            </button>
            <button className="btn" disabled={busy} onClick={() => void decide(true)}>
              Es la misma
            </button>
          </>
        ) : (
          <button className="btn primary" onClick={close}>
            Listo
          </button>
        )
      }
    >
      <div className="cmp-dialog">
        <div className="cmp-identity">
          <Cover row={row} size={62} />
          <div>
            <h3>{row.title}</h3>
            <p className="cmp-muted">{[row.artist, row.album].filter(Boolean).join(' · ')}</p>
          </div>
        </div>
        {!detail && <p role="status">{failed || 'Cargando detalle…'}</p>}
        {detail && (
          <>
            <div className="cmp-group">
              {status.sources
                .filter(s => s.enabled)
                .map(({ provider }) => {
                  const tracks = detail.tracks
                    .map((track, i) => ({ track, i }))
                    .filter(({ track }) => track.source === provider)
                  if (!tracks.length)
                    return (
                      <div className="cmp-detail" key={provider}>
                        <strong>
                          <SourceIcon source={provider} />
                          {names[provider]}
                        </strong>
                        <span className="cmp-muted">
                          {detail.cells[provider] === 'unread'
                            ? 'Sin verificar'
                            : provider === 'local'
                              ? 'Sin archivo local'
                              : provider === 'spotify'
                                ? 'No está en Me gusta'
                                : 'No está en tu biblioteca'}
                        </span>
                      </div>
                    )
                  return tracks.map(({ track, i }) => (
                    <div key={i} className={'cmp-detail' + (detail.review?.[1] === i ? ' cmp-alternative' : '')}>
                      <strong>
                        <SourceIcon source={provider} />
                        {names[provider]}
                      </strong>
                      <div>
                        <b>{track.title}</b>
                        <span>{[track.artist, track.album, track.format].filter(Boolean).join(' · ')}</span>
                        {track.isrcs.length > 0 && <small>ISRC {track.isrcs.join(', ')}</small>}
                        {track.link && (
                          <a className="cmp-link" href={track.link} target="_blank" rel="noopener noreferrer">
                            Abrir en {names[provider]}
                          </a>
                        )}
                        {detail.review?.includes(i) && (
                          <small>{detail.review[0] === i ? 'Referencia' : 'Versión a revisar'}</small>
                        )}
                      </div>
                      <time>{duration(track.durationMs)}</time>
                    </div>
                  ))
                })}
            </div>
            <p className={reviewing ? 'cmp-warning' : 'cmp-muted'}>
              {reviewing && detail.reason
                ? reasonText[detail.reason]
                : detail.manual
                  ? 'La agrupación incluye una decisión tuya.'
                  : detail.reason
                    ? reasonText[detail.reason]
                    : outcome(row.cells)[1] + '.'}
              {reviewing &&
                !!difference &&
                ` Hay ${difference} ${difference === 1 ? 'segundo' : 'segundos'} de diferencia.`}
            </p>
            {detail.decisions.map((decision, i) => (
              <div key={i} className="cmp-manual">
                <span>
                  {decision.same ? 'Agrupadas' : 'Separadas'} · {decision.left} / {decision.right}
                </span>
                {!previous && (
                  <button className="btn" disabled={busy} onClick={() => void reopen(i)}>
                    Volver a revisar
                  </button>
                )}
              </div>
            ))}
            {(reviewing || detail.manual) && (
              <p className="cmp-privacy">
                <Icon name="lock" size={15} />
                {previous
                  ? 'Estás viendo el último resultado completo. Volvé al actual para decidir.'
                  : 'La decisión se guarda en Crate. Tus archivos y tus cuentas quedan sin cambios.'}
              </p>
            )}
          </>
        )}
        {error && (
          <p className="cmp-warning" role="alert">
            {error}
          </p>
        )}
      </div>
    </ModalShell>
  )
}
