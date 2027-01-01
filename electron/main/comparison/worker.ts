import Database from 'better-sqlite3'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import type { MessagePortMain } from 'electron'
import { ComparisonService } from './service.ts'
import { ComparisonError, messageOf, type Command, type RawSong, type Result } from './domain.ts'
import { readLocal } from './local.ts'
import { NativeComparison } from './native.ts'
import type { Input, Output } from './protocol.ts'

const port = (process as unknown as { parentPort: MessagePortMain }).parentPort
const send = (message: Output) => port.postMessage(message)
let service: ComparisonService | undefined
let run: { id: number; controller: AbortController } | undefined
let waiting: { id: number; resolve: (songs: RawSong[]) => void; reject: (error: Error) => void } | undefined

function initialize(config: Extract<Input, { type: 'init' }>) {
  const path = join(config.userData, 'comparison.sqlite')
  const cache = new Database(path)
  if (process.platform !== 'win32') chmodSync(path, 0o600)
  const library = new Database(join(config.userData, 'crate.db'), { readonly: true, fileMustExist: true })
  return new ComparisonService(cache, {
    native: new NativeComparison(config.helpers),
    direct: config.direct,
    local: (signal, progress) => readLocal(library, cache, signal, progress),
    spotify: (connection, signal) =>
      new Promise((resolve, reject) => {
        signal.throwIfAborted()
        if (!run) throw new Error('inactive')
        waiting = { id: run.id, resolve, reject }
        send({ type: 'spotify', id: run.id, connection })
      }),
  })
}

async function dispatch(id: number, command: Command): Promise<Result> {
  if (!service) throw new ComparisonError('No se pudo abrir la base de comparación de Crate.')
  switch (command.kind) {
    case 'status':
      return service.status(command.previous)
    case 'page':
      return service.report(command.query.revision).page(command.query)
    case 'detail':
      return service.report(command.revision).detail(command.revision, command.index)
    case 'run': {
      if (run) throw new ComparisonError('Ya hay una comparación en curso.')
      const controller = new AbortController()
      run = { id, controller }
      let last = 0
      try {
        return await service.run(command.action, controller.signal, progress => {
          if (
            progress.phase === 'local' &&
            progress.done &&
            progress.done !== progress.total &&
            Date.now() - last < 100
          )
            return
          last = Date.now()
          send({ type: 'progress', id, progress })
        })
      } finally {
        run = undefined
        waiting = undefined
      }
    }
  }
}

port.on('message', ({ data }: { data: Input }) => {
  switch (data.type) {
    case 'init':
      try {
        service = initialize(data)
      } catch {
        /* The first request returns a sanitized failure. */
      }
      break
    case 'cancel':
      if (run?.id === data.id) {
        run.controller.abort()
        waiting?.reject(new Error('cancelled'))
        waiting = undefined
      }
      break
    case 'spotify':
      if (waiting?.id !== data.id) return
      if (data.songs) waiting.resolve(data.songs)
      else waiting.reject(new ComparisonError(data.error ?? 'Spotify no respondió.', data.retryAt))
      waiting = undefined
      break
    case 'request':
      void dispatch(data.id, data.command).then(
        result => send({ type: 'result', id: data.id, result }),
        error => send({ type: 'error', id: data.id, message: messageOf(error) }),
      )
  }
})
