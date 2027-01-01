import { spawn } from 'node:child_process'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { ComparisonError, incomplete, type Decision, type Group, type Item, type RawSong } from './domain.ts'
import type { ComparisonRemote } from '../../../shared/types/comparison.ts'

const MB = 1024 * 1024
const errors: Record<string, string> = {
  permission: 'Música no dio acceso a la biblioteca. Revisá Privacidad y seguridad en Ajustes del Sistema.',
  spotify: 'Seleccioná el JSON de Tu biblioteca de Spotify, habitualmente YourLibrary.json.',
  apple: 'Seleccioná un XML válido de la biblioteca de Música.',
  playlist:
    'Este XML no identifica una biblioteca completa. En Música usá Archivo → Biblioteca → Exportar biblioteca.',
  dense: 'Demasiadas pistas comparten los mismos datos. Revisá las etiquetas antes de comparar.',
  contradiction: 'La decisión contradice una anterior. Volvé a revisar las versiones relacionadas.',
  size: 'La biblioteca supera el límite de esta versión. No se aplicaron resultados parciales.',
  incomplete: 'Música no devolvió una biblioteca completa. Volvé a intentarlo.',
}

function invoke<T>(file: string, command: string, input: string | Buffer, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(file, [command], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      signal,
      timeout: 180_000,
      // Do not pass developer credentials from the host environment to helpers.
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        SystemRoot: process.env.SystemRoot,
        USERPROFILE: process.env.USERPROFILE,
      },
    })
    const buffers: Buffer[] = []
    let bytes = 0
    let reason = ''
    child.stdout.on('data', (part: Buffer) => {
      bytes += part.length
      if (bytes > 256 * MB) {
        child.kill()
        return
      }
      buffers.push(part)
    })
    child.stderr.on('data', (part: Buffer) => {
      if (reason.length < 200) reason += part.toString('utf8')
    })
    child.once('error', () =>
      reject(
        new ComparisonError('No se pudo iniciar el componente de comparación. Revisá la instalación de Crate.'),
      ),
    )
    // A helper that refuses input early may close its stdin before the last write.
    child.stdin.on('error', () => {
      /* close reports the helper status */
    })
    child.once('close', code => {
      if (signal.aborted) {
        reject(signal.reason)
        return
      }
      if (bytes > 256 * MB || code !== 0) {
        reject(
          new ComparisonError(bytes > 256 * MB ? errors.size : (errors[reason.trim()] ?? incomplete().message)),
        )
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(buffers).toString('utf8')) as T)
      } catch {
        reject(incomplete())
      }
    })
    child.stdin.end(input)
  })
}

export class NativeComparison {
  private readonly engine: string
  private readonly music: string

  constructor(folder: string) {
    this.engine = join(folder, process.platform === 'win32' ? 'crate-compare.exe' : 'crate-compare')
    this.music = join(folder, 'crate-music-library')
  }

  async match(items: Item[], decisions: Decision[], signal: AbortSignal): Promise<Group[]> {
    if (!items.length) return []
    const tracks = items.map(({ key, artwork, format, link, ...track }) => track)
    const groups = await invoke<Group[]>(this.engine, 'match', JSON.stringify({ tracks, decisions }), signal)
    // Reject a mismatched binary or a truncated result rather than dropping songs.
    const seen = new Set<number>()
    for (const group of groups) {
      if (!group.members.length) throw incomplete()
      for (const index of group.members) {
        if (!items[index] || seen.has(index)) throw incomplete()
        seen.add(index)
      }
      for (const [a, b] of [...group.manual, ...(group.review ? [group.review] : [])]) {
        if (!items[a] || !items[b] || items[a].source === items[b].source) throw incomplete()
      }
    }
    if (seen.size !== items.length) throw incomplete()
    return groups
  }

  async imported(provider: ComparisonRemote, path: string, signal: AbortSignal): Promise<RawSong[]> {
    const handle = await open(path, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size < 1 || stat.size > 128 * MB) {
        throw new ComparisonError('Elegí una exportación de biblioteca de hasta 128 MB.')
      }
      const bytes = await handle.readFile({ signal })
      if (bytes.length !== stat.size) throw incomplete()
      return await invoke<RawSong[]>(
        this.engine,
        provider === 'spotify' ? 'spotify-json' : 'apple-xml',
        bytes,
        signal,
      )
    } finally {
      await handle.close()
    }
  }

  async apple(ask: boolean, signal: AbortSignal): Promise<RawSong[]> {
    return invoke<RawSong[]>(this.music, ask ? 'authorize' : 'read', '', signal)
  }
}
