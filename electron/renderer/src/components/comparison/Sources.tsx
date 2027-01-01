import { useEffect, useState } from 'react'
import type { ComparisonRemote, ComparisonSource } from '@shared/types/comparison'
import { useComparisonStore, progressText } from '@renderer/stores/comparisonStore'
import { useTrackCount } from '@renderer/stores/libraryStore'
import { ModalShell } from '../ModalShell'
import { Icon } from '../Icon'
import { description, names, when } from './presentation'
import { SourceIcon } from './Visuals'
import './comparison.css'

interface Prompt {
  kind: 'connect' | 'import' | 'disconnect'
  provider: ComparisonRemote
}
const titles = { connect: 'Conectar', import: 'Importar biblioteca de', disconnect: 'Desconectar' }
const fileKind = { spotify: 'JSON', apple: 'XML' }

function ConnectionPrompt({
  prompt,
  existing,
  close,
}: {
  prompt: Prompt
  existing?: ComparisonSource
  close: () => void
}) {
  const { provider, kind } = prompt
  const { status, busy, run, error, dismiss } = useComparisonStore()
  const [clientId, setClientId] = useState(status?.spotifyClientId ?? '')
  const spotify = provider === 'spotify'
  const auth = kind === 'connect' && spotify
  const canSubmit = !auth || /^[A-Za-z0-9]{32}$/.test(clientId.trim())
  const title = titles[kind] + ' ' + names[provider]
  const dismissPrompt = () => {
    if (!busy) {
      dismiss()
      close()
    }
  }
  const submit = async () => {
    if (await run(auth ? { kind: 'connect', provider, clientId: clientId.trim() } : { kind, provider })) close()
  }
  return (
    <ModalShell
      title={title}
      onClose={dismissPrompt}
      footer={
        <>
          <button className="btn" onClick={dismissPrompt} disabled={busy}>
            Cancelar
          </button>
          <button
            className={'btn ' + (kind === 'disconnect' ? 'danger' : 'primary')}
            disabled={!canSubmit || busy}
            onClick={() => void submit()}
          >
            {kind === 'disconnect'
              ? 'Desconectar'
              : kind === 'import'
                ? 'Elegir ' + fileKind[provider]
                : spotify
                  ? 'Abrir Spotify'
                  : 'Dar permiso'}
          </button>
        </>
      }
    >
      <div className="cmp-dialog">
        {kind === 'disconnect' ? (
          <p>
            Se eliminarán de Crate la conexión, los resultados y las decisiones de esta fuente. Tu música y tus
            listas se conservan en {names[provider]}.
          </p>
        ) : kind === 'import' ? (
          <>
            <p>
              {spotify
                ? 'En la descarga de datos de tu cuenta de Spotify, elegí el archivo de Tu biblioteca (YourLibrary.json). Se incluyen las canciones guardadas en Me gusta.'
                : 'En Música para Mac usá Archivo → Biblioteca → Exportar biblioteca y elegí el XML completo. Una playlist individual no permite verificar las ausencias.'}
            </p>
            <p>
              Crate guarda una copia local de los metadatos. Para incorporar cambios, volvé a importar una
              exportación reciente.
            </p>
          </>
        ) : auth ? (
          <>
            <p>
              Crate abrirá Spotify en el navegador para pedir permiso de lectura sobre tus Me gusta. No se modifican
              canciones ni playlists.
            </p>
            <label className="cmp-field">
              Client ID de la app de Spotify
              <input
                className="settings-input"
                value={clientId}
                maxLength={64}
                onChange={e => setClientId(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                placeholder="Identificador público de 32 caracteres"
              />
            </label>
            <p className="cmp-muted">
              La app registrada debe tener esta URI de redirección. Usá solo el identificador público, nunca el
              secreto.
            </p>
            <code className="cmp-code">http://127.0.0.1:47129/callback</code>
            {status?.temporarySession && (
              <p className="cmp-warning">
                El almacenamiento seguro no está disponible. La sesión durará hasta que cierres Crate.
              </p>
            )}
          </>
        ) : (
          <p>
            Permití que Crate lea las canciones de la biblioteca de Música de esta Mac, incluidas las que no
            marcaste como favoritas. La comparación no modifica la biblioteca.
          </p>
        )}
        {existing && kind !== 'disconnect' && (
          <p className="cmp-warning">
            Si se completa esta operación, se reemplazarán la fuente anterior y sus decisiones de comparación.
          </p>
        )}
        {error && (
          <p role="alert" className="cmp-warning">
            {error}
          </p>
        )}
        {busy && <Progress />}
      </div>
    </ModalShell>
  )
}

export function Progress() {
  const progress = useComparisonStore(s => s.progress)
  const cancel = useComparisonStore(s => s.cancel)
  return (
    <div className="cmp-progress">
      <div role="status">
        <Icon name="loader" size={17} />
        {progressText(progress)}
      </div>
      <button className="btn" disabled={progress?.phase === 'saving'} onClick={cancel}>
        Cancelar
      </button>
    </div>
  )
}

export function Sources({ welcome = false }: { welcome?: boolean }) {
  const { status, busy, run, dismiss, error } = useComparisonStore()
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const total = useTrackCount()
  if (!status) return null
  const ask = (kind: Prompt['kind'], provider: ComparisonRemote) => {
    dismiss()
    setPrompt({ kind, provider })
  }
  const local = status.sources.find(s => s.provider === 'local')
  const sourceRow = (provider: ComparisonRemote) => {
    const source = status.sources.find(s => s.provider === provider)
    const direct = status.direct[provider]
    const file = source?.mode === 'file'
    const label = provider === 'spotify' ? 'Canciones de Me gusta' : 'Canciones de la biblioteca'
    return (
      <div className="cmp-source" key={provider}>
        <SourceIcon source={provider} size={28} />
        <div className="cmp-source-copy">
          <strong>{names[provider]}</strong>
          <span>{source ? description(source) : label}</span>
          {source?.updatedAt && (
            <small>
              {file ? 'Copia importada · ' : ''}
              {when(source.updatedAt)}
            </small>
          )}
          {source?.issue && <span className="cmp-warning">{source.issue}</span>}
          <div className="cmp-source-links">
            {(direct || !!source) && (
              <button className="cmp-link" disabled={busy} onClick={() => ask('import', provider)}>
                {file ? 'Reemplazar copia' : 'Importar ' + fileKind[provider]}
              </button>
            )}
            {source && direct && (
              <button className="cmp-link" disabled={busy} onClick={() => ask('connect', provider)}>
                {file ? 'Conectar cuenta' : 'Reconectar'}
              </button>
            )}
            {source && (
              <button className="cmp-link cmp-danger" disabled={busy} onClick={() => ask('disconnect', provider)}>
                Desconectar
              </button>
            )}
          </div>
        </div>
        {source ? (
          <button
            type="button"
            className="cmp-switch"
            role="switch"
            disabled={busy}
            aria-label={'Incluir ' + names[provider]}
            aria-checked={source.enabled}
            onClick={() => void run({ kind: 'enable', provider, enabled: !source.enabled })}
          />
        ) : (
          <button className="btn" onClick={() => ask(direct ? 'connect' : 'import', provider)} disabled={busy}>
            {direct ? 'Conectar' : 'Importar ' + fileKind[provider]}
          </button>
        )}
      </div>
    )
  }
  return (
    <>
      <div className="cmp-group">
        <div className="cmp-source">
          <SourceIcon source="local" size={28} />
          <div className="cmp-source-copy">
            <strong>Biblioteca local</strong>
            <span>
              {local?.issue ??
                (local?.updatedAt ? description(local) : 'Archivos de las carpetas locales de Crate')}
            </span>
          </div>
          <small>Siempre</small>
        </div>
        {sourceRow('spotify')}
        {sourceRow('apple')}
      </div>
      <p className="cmp-privacy">
        <Icon name="lock" size={15} />
        {welcome
          ? 'Solo lectura. Tus archivos y tus cuentas quedan sin cambios.'
          : 'Pausar una fuente conserva la conexión y la excluye de la comparación.'}
      </p>
      {!welcome && (
        <p className="cmp-muted">
          En Spotify, las canciones que solo están en un álbum o una playlist quedan fuera de «Me gusta». En Apple
          Music se lee la biblioteca de Música, incluidos los temas propios.
        </p>
      )}
      {!total && (
        <p className="cmp-muted">
          Agregá tus carpetas en Preferencias → Bibliotecas para comparar archivos locales.
        </p>
      )}
      {status.storageWarning && (
        <p className="cmp-warning" role="alert">
          {status.storageWarning}
        </p>
      )}
      {!prompt && busy && <Progress />}
      {!prompt && error && (
        <p className="cmp-warning" role="alert">
          {error}
        </p>
      )}
      {prompt && (
        <ConnectionPrompt
          prompt={prompt}
          existing={status.sources.find(s => s.provider === prompt.provider)}
          close={() => setPrompt(null)}
        />
      )}
    </>
  )
}

export function SourcesModal({ close }: { close: () => void }) {
  const { busy, previous, load, status, error } = useComparisonStore()
  useEffect(() => {
    if (!status || previous) void load()
  }, [status, previous, load])
  return (
    <ModalShell
      title="Fuentes de comparación"
      onClose={close}
      footer={
        <button className="btn primary" onClick={close}>
          Listo
        </button>
      }
    >
      <div className="cmp-dialog">
        {status && !previous ? <Sources /> : error ? <p role="alert">{error}</p> : <p>Cargando fuentes…</p>}
        {busy && <p className="cmp-muted">Podés seguir el avance en el centro de actividad.</p>}
      </div>
    </ModalShell>
  )
}

export function ComparisonSettings() {
  const [show, setShow] = useState(false)
  return (
    <section className="set-section">
      <div className="set-section-head">
        <h2>Fuentes de comparación</h2>
        <div className="actions">
          <button className="btn" onClick={() => setShow(true)}>
            <Icon name="compare" size={15} />
            Administrar fuentes
          </button>
        </div>
      </div>
      <p className="set-section-sub">
        Compará tus archivos con Spotify y Apple Music. También podés importar una copia de cada biblioteca.
      </p>
      {show && <SourcesModal close={() => setShow(false)} />}
    </section>
  )
}
