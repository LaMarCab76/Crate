import { app, BrowserWindow, dialog, safeStorage, shell, utilityProcess, type UtilityProcess } from 'electron'
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { release } from 'node:os'
import { fileURLToPath } from 'node:url'
import { secureIpcMain as ipc } from './secureIpc'
import { broadcast } from './events'
import { actionOf, indexOf, queryOf, revisionOf } from '../comparison/validation'
import { ComparisonError, messageOf, type Command, type InternalAction, type Result } from '../comparison/domain'
import { SpotifySession, type SessionStore } from '../comparison/spotify'
import type { Input, Output } from '../comparison/protocol'
import type { ComparisonProgress, ComparisonStatus } from '@shared/types/comparison'

declare const __CRATE_SPOTIFY_CLIENT_ID__: string
const defaultId = /^[a-zA-Z0-9]{32}$/.test(__CRATE_SPOTIFY_CLIENT_ID__) ? __CRATE_SPOTIFY_CLIENT_ID__ : ''
let clientId = defaultId
const here = dirname(fileURLToPath(import.meta.url))
const direct = { spotify: true, apple: process.platform === 'darwin' && parseInt(release(), 10) >= 23 }
let worker: UtilityProcess | undefined
let spotify: SpotifySession
let counter = 0
let running: { id: number; controller: AbortController } | undefined
let progress: ComparisonProgress | null = null
let storageWarning: string | undefined
const requests = new Map<number, { resolve: (value: Result) => void; reject: (error: Error) => void }>()

function canProtectSession() {
  return (
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
  )
}

function sessionStore(clientId: string): SessionStore {
  const path = join(app.getPath('userData'), 'comparison-spotify.bin')
  return {
    read() {
      try {
        if (!canProtectSession()) return
        const value = JSON.parse(safeStorage.decryptString(readFileSync(path)))
        if (
          value.clientId === clientId &&
          typeof value.connection === 'string' &&
          typeof value.refresh === 'string'
        ) {
          return { connection: value.connection, refresh: value.refresh }
        }
      } catch {
        /* A missing or unreadable session requires reconnection. */
      }
    },
    save(value) {
      const temp = path + '.tmp'
      storageWarning = undefined
      if (value && canProtectSession()) {
        try {
          writeFileSync(temp, safeStorage.encryptString(JSON.stringify({ ...value, clientId })), { mode: 0o600 })
          renameSync(temp, path)
          return
        } catch {
          // The new snapshot was already committed. Keep its matching access
          // token in memory and avoid ever restoring the previous identity.
          storageWarning = 'No se pudo guardar la sesión protegida. Spotify seguirá conectado hasta cerrar Crate.'
        }
      }
      for (const target of [path, temp]) {
        try {
          unlinkSync(target)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            storageWarning =
              'No se pudo borrar la sesión cifrada anterior. Revisá los permisos de Crate y revocá el acceso desde Spotify.'
          }
        }
      }
    },
  }
}

function publish(value: ComparisonProgress | null) {
  progress = value
  // No user data in progress events, only phase and counters.
  broadcast('comparison:progress', value)
}

function send(child: UtilityProcess, input: Input) {
  child.postMessage(input)
}

function ensureWorker() {
  if (worker) return worker
  const child = utilityProcess.fork(join(here, 'comparison-worker.js'), [], {
    serviceName: 'Crate · Comparar bibliotecas',
    stdio: 'ignore',
  })
  worker = child
  child.once('exit', () => {
    if (worker !== child) return
    worker = undefined
    for (const req of requests.values())
      req.reject(new ComparisonError('Se interrumpió la comparación. Volvé a intentarlo.'))
    requests.clear()
  })
  child.on('message', (message: Output) => {
    if (worker !== child) return
    const { id } = message
    const request = requests.get(id)
    if (!request) return
    if (message.type === 'spotify') {
      if (running?.id !== id) return
      const { signal } = running.controller
      void spotify
        .read(message.connection, signal, event => {
          if (!signal.aborted && running?.id === id) publish(event)
        })
        .then(
          songs => {
            if (!signal.aborted && worker === child && running?.id === id)
              send(child, { type: 'spotify', id, songs })
          },
          error => {
            if (!signal.aborted && worker === child && running?.id === id)
              send(child, {
                type: 'spotify',
                id,
                error: messageOf(error),
                retryAt: error instanceof ComparisonError ? error.retryAt : undefined,
              })
          },
        )
    } else if (message.type === 'progress') {
      if (running?.id === id) publish(message.progress)
    } else {
      requests.delete(id)
      if (message.type === 'error') request.reject(new ComparisonError(message.message))
      else request.resolve(message.result)
    }
  })
  send(child, {
    type: 'init',
    userData: app.getPath('userData'),
    direct,
    helpers: app.isPackaged
      ? join(process.resourcesPath, 'native', 'comparison')
      : join(here, '../../native/comparison/bin'),
  })
  return child
}

function call<T extends Result>(command: Command, id = ++counter) {
  return new Promise<T>((resolve, reject) => {
    const child = ensureWorker()
    requests.set(id, { resolve: result => resolve(result as T), reject })
    try {
      send(child, { type: 'request', id, command })
    } catch {
      requests.delete(id)
      reject(new ComparisonError('No se pudo iniciar la comparación.'))
    }
  })
}

async function status(previous = false) {
  const state = await call<ComparisonStatus>({ kind: 'status', previous })
  return { ...state, progress, spotifyClientId: clientId, temporarySession: !canProtectSession(), storageWarning }
}

const idPath = () => join(app.getPath('userData'), 'comparison-spotify-client.txt')
const session = (id: string) => new SpotifySession(id, sessionStore(id), url => shell.openExternal(url))

async function run(action: InternalAction, win: BrowserWindow | null) {
  if (running) throw new ComparisonError('Ya hay una comparación en curso.')
  const id = ++counter
  const controller = new AbortController()
  const { signal } = controller
  const oldSession = spotify
  running = { id, controller }
  try {
    if (action.kind === 'import') {
      if (!win) throw new ComparisonError('Abrí la biblioteca desde la ventana principal.')
      const isSpotify = action.provider === 'spotify'
      const picked = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        title: isSpotify
          ? 'Elegí Tu biblioteca de Spotify (YourLibrary.json)'
          : 'Elegí el XML de Exportar biblioteca de Música',
        filters: [
          {
            name: isSpotify ? 'Biblioteca de Spotify' : 'Biblioteca de Música',
            extensions: [isSpotify ? 'json' : 'xml'],
          },
        ],
      })
      if (picked.canceled || !picked.filePaths[0]) return await status()
      action.file = picked.filePaths[0]
    }
    if (action.kind === 'connect') {
      if (!direct[action.provider])
        throw new ComparisonError('Esta instalación permite comparar una exportación de ese servicio.')
      publish({ phase: 'connecting' })
      if (action.provider === 'spotify') {
        spotify = session(action.clientId || clientId)
        action.connection = await spotify.connect(signal)
      }
    }
    signal.throwIfAborted()
    publish({ phase: action.kind === 'refresh' ? 'local' : 'matching' })
    const result = await call<ComparisonStatus>({ kind: 'run', action }, id)
    if (action.kind === 'connect' && action.provider === 'spotify') {
      spotify.commit()
      clientId = action.clientId || clientId
      try {
        writeFileSync(idPath(), clientId, { mode: 0o600 })
      } catch {
        storageWarning ??= 'No se pudo guardar el Client ID. Volvé a ingresarlo al reiniciar Crate.'
      }
    }
    if ((action.kind === 'disconnect' || action.kind === 'import') && action.provider === 'spotify')
      spotify.disconnect()
    return { ...result, spotifyClientId: clientId, temporarySession: !canProtectSession(), storageWarning }
  } catch (error) {
    spotify.discard()
    spotify = oldSession
    if (signal.aborted) return await status()
    throw new Error(messageOf(error))
  } finally {
    running = undefined
    publish(null)
  }
}

function cancel() {
  if (!running || progress?.phase === 'saving') return
  running.controller.abort()
  if (worker) send(worker, { type: 'cancel', id: running.id })
}

export function registerComparisonChannel() {
  try {
    const saved = readFileSync(idPath(), 'utf8').trim()
    if (/^[a-zA-Z0-9]{32}$/.test(saved)) clientId = saved
  } catch {
    /* first connection */
  }
  spotify = session(clientId)
  ipc.handle('comparison:status', (_event, previous) => status(previous === true))
  ipc.handle('comparison:page', (_event, input) => call({ kind: 'page', query: queryOf(input) }))
  ipc.handle('comparison:detail', (_event, revision, index) =>
    call({ kind: 'detail', revision: revisionOf(revision), index: indexOf(index) }),
  )
  ipc.handle('comparison:run', (event, input) => run(actionOf(input), BrowserWindow.fromWebContents(event.sender)))
  ipc.handle('comparison:cancel', cancel)
}

export function disposeComparisonChannel() {
  cancel()
  worker?.kill()
}
