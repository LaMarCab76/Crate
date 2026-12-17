import chokidar, { type FSWatcher } from 'chokidar'
import { getRepos } from '../db/repositories'
import { getLibraryReconciler, type WatchPathChange } from './LibraryReconciler'
import { isAudioPath } from './ImportService'
import { shouldIgnoreWatchPath } from './folderWatcherFilter'
import { scheduleMirrorForBackupDestination, scheduleMirrorsForSource } from '../library-mirror/runtime'
import { isLibraryLocationMigrationLocked } from '../library-migration/locationLocks'

export { shouldIgnoreWatchPath }

export class FolderWatcher {
  private watchers = new Map<number, FSWatcher>()

  startAll(): void {
    const repos = getRepos()
    for (const folder of repos.folders.listAll()) {
      if (folder.provider !== 'local') continue
      this.start(folder.id, folder.path)
    }
  }

  start(folderId: number, folderPath: string): void {
    if (this.watchers.has(folderId)) return
    if (isLibraryLocationMigrationLocked(folderId)) return
    const folder = getRepos().folders.getById(folderId)
    if (!folder || folder.provider !== 'local' || folder.path !== folderPath) return
    const watcher = chokidar.watch(folderPath, {
      ignoreInitial: true,
      persistent: true,
      followSymlinks: false,
      depth: 99,
      ignored: (watchPath, stats) => shouldIgnoreWatchPath(folderPath, watchPath, stats),
      awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 200 },
    })

    const onAudioFileEvent = (path: string): void => {
      if (shouldIgnoreWatchPath(folderPath, path)) return
      if (!isAudioPath(path)) return
      this.scheduleChange(folderId, { kind: 'file', path })
    }

    watcher.on('add', onAudioFileEvent)
    watcher.on('change', onAudioFileEvent)
    watcher.on('unlink', onAudioFileEvent)
    watcher.on('addDir', path => {
      if (shouldIgnoreWatchPath(folderPath, path)) return
      this.scheduleChange(folderId, { kind: 'dir', path })
    })
    watcher.on('unlinkDir', path => {
      if (shouldIgnoreWatchPath(folderPath, path)) return
      this.scheduleChange(folderId, { kind: 'dir', path })
    })
    watcher.on('error', err => {
      console.warn(`[watcher] folder ${folderId} error:`, err)
    })

    this.watchers.set(folderId, watcher)
  }

  stop(folderId: number): void {
    const w = this.watchers.get(folderId)
    if (w) {
      w.close()
      this.watchers.delete(folderId)
    }
  }

  stopAll(): void {
    for (const id of [...this.watchers.keys()]) this.stop(id)
  }

  private scheduleChange(folderId: number, change: WatchPathChange): void {
    if (isLibraryLocationMigrationLocked(folderId)) return
    const folder = getRepos().folders.getById(folderId)
    if (!folder || folder.provider !== 'local') return
    if (folder.role === 'library') {
      getLibraryReconciler().schedulePathChanges(folderId, change, 'watch')
      scheduleMirrorsForSource(folderId, 'source_change')
      return
    }
    scheduleMirrorForBackupDestination(folderId, 'source_change')
  }
}

let instance: FolderWatcher | null = null
export function getFolderWatcher(): FolderWatcher {
  if (!instance) instance = new FolderWatcher()
  return instance
}
