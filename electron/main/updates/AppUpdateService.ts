import { app, BrowserWindow, dialog, type MessageBoxOptions } from 'electron'
import { spawnSync } from 'node:child_process'
import type {
  AppUpdater,
  ProgressInfo,
  UpdateDownloadedEvent,
  UpdateInfo,
} from 'electron-updater'
import type { AppUpdateState } from '@shared/types/ipc-contract'
import { broadcast } from '../ipc/events'
import { createInitialUpdateState, reduceUpdateState } from './updateState'

type CheckSource = 'auto' | 'manual'

const AUTO_CHECK_DELAY_MS = 7000

let autoUpdaterPromise: Promise<AppUpdater> | null = null

function loadAutoUpdater(): Promise<AppUpdater> {
  if (!autoUpdaterPromise) {
    autoUpdaterPromise = import('electron-updater')
      .then(mod => {
        const resolved = (mod.default ?? mod) as { autoUpdater?: AppUpdater }
        if (!resolved?.autoUpdater) {
          throw new Error('electron-updater did not export autoUpdater.')
        }
        return resolved.autoUpdater
      })
      .catch(err => {
        autoUpdaterPromise = null
        throw err
      })
  }
  return autoUpdaterPromise
}

class AppUpdateService {
  private updater: AppUpdater | null = null
  private state: AppUpdateState
  private configured = false
  private autoCheckTimer: NodeJS.Timeout | null = null
  private activeCheckSource: CheckSource = 'manual'
  private showingAvailablePrompt = false
  private showingDownloadedPrompt = false

  constructor(currentVersion: string, supported: boolean, unsupportedReason?: string) {
    this.state = createInitialUpdateState(
      currentVersion,
      supported,
      supported ? undefined : (unsupportedReason ?? 'Las actualizaciones desde GitHub Releases se activan en la app empaquetada.'),
    )
  }

  getState(): AppUpdateState {
    return this.state
  }

  startAutoCheck(): void {
    if (!this.state.canCheck || this.autoCheckTimer) return
    this.autoCheckTimer = setTimeout(() => {
      this.autoCheckTimer = null
      void this.checkForUpdates('auto')
    }, AUTO_CHECK_DELAY_MS)
  }

  stopAutoCheck(): void {
    if (!this.autoCheckTimer) return
    clearTimeout(this.autoCheckTimer)
    this.autoCheckTimer = null
  }

  async checkForUpdates(source: CheckSource = 'manual'): Promise<AppUpdateState> {
    if (!this.state.canCheck) return this.state
    this.activeCheckSource = source
    this.setState(reduceUpdateState(this.state, { type: 'checking', now: Date.now() }))
    try {
      const updater = await this.ensureConfigured()
      await updater.checkForUpdates()
    } catch (err) {
      this.setState(reduceUpdateState(this.state, { type: 'error', error: err, now: Date.now() }))
    }
    return this.state
  }

  async downloadUpdate(): Promise<AppUpdateState> {
    if (!this.state.canDownload) return this.state
    this.setState(reduceUpdateState(this.state, {
      type: 'downloading',
      progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 },
    }))
    try {
      const updater = await this.ensureConfigured()
      await updater.downloadUpdate()
    } catch (err) {
      this.setState(reduceUpdateState(this.state, { type: 'error', error: err, now: Date.now() }))
    }
    return this.state
  }

  installDownloadedUpdate(): void {
    if (!this.state.canInstall || !this.updater) return
    this.updater.quitAndInstall(false, true)
  }

  private async ensureConfigured(): Promise<AppUpdater> {
    const updater = this.updater ?? await loadAutoUpdater()
    this.updater = updater
    if (this.configured || this.state.status === 'unsupported') return updater
    this.configured = true

    updater.logger = {
      info: message => console.log('[updates]', message),
      warn: message => console.warn('[updates]', message),
      error: message => console.error('[updates]', message),
    }
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = true
    updater.allowPrerelease = false

    updater.on('checking-for-update', () => {
      this.setState(reduceUpdateState(this.state, { type: 'checking', now: Date.now() }))
    })
    updater.on('update-available', info => {
      this.setState(reduceUpdateState(this.state, { type: 'available', info: toUpdateInfoLike(info), now: Date.now() }))
      if (this.activeCheckSource === 'auto') void this.promptToDownload(info)
    })
    updater.on('update-not-available', info => {
      this.setState(reduceUpdateState(this.state, { type: 'not-available', info: toUpdateInfoLike(info), now: Date.now() }))
    })
    updater.on('download-progress', progress => {
      this.setState(reduceUpdateState(this.state, { type: 'downloading', progress: toProgress(progress) }))
    })
    updater.on('update-downloaded', info => {
      this.setState(reduceUpdateState(this.state, { type: 'downloaded', info: toUpdateInfoLike(info), now: Date.now() }))
      void this.promptToInstall(info)
    })
    updater.on('error', error => {
      this.setState(reduceUpdateState(this.state, { type: 'error', error, now: Date.now() }))
    })
    return updater
  }

  private setState(next: AppUpdateState): void {
    this.state = next
    broadcast('app:update-state', next)
  }

  private async promptToDownload(info: UpdateInfo): Promise<void> {
    if (this.showingAvailablePrompt || !this.state.canDownload) return
    this.showingAvailablePrompt = true
    try {
      const { response } = await showUpdateDialog({
        type: 'info',
        buttons: ['Descargar', 'Más tarde'],
        defaultId: 0,
        cancelId: 1,
        title: 'Actualización disponible',
        message: `Crate ${info.version} está disponible.`,
        detail: 'La actualización se descargará en segundo plano y podrás instalarla reiniciando la app.',
      })
      if (response === 0) await this.downloadUpdate()
    } finally {
      this.showingAvailablePrompt = false
    }
  }

  private async promptToInstall(info: UpdateDownloadedEvent): Promise<void> {
    if (this.showingDownloadedPrompt || !this.state.canInstall) return
    this.showingDownloadedPrompt = true
    try {
      const { response } = await showUpdateDialog({
        type: 'info',
        buttons: ['Reiniciar e instalar', 'Después'],
        defaultId: 0,
        cancelId: 1,
        title: 'Actualización lista',
        message: `Crate ${info.version} ya se descargó.`,
        detail: 'Para completar la actualización, Crate se cerrará y volverá a abrirse.',
      })
      if (response === 0) this.installDownloadedUpdate()
    } finally {
      this.showingDownloadedPrompt = false
    }
  }
}

function toUpdateInfoLike(info: UpdateInfo | UpdateDownloadedEvent) {
  return {
    version: info.version,
    releaseName: info.releaseName,
    releaseDate: info.releaseDate,
    releaseNotes: info.releaseNotes,
  }
}

function toProgress(progress: ProgressInfo) {
  return {
    percent: progress.percent,
    transferred: progress.transferred,
    total: progress.total,
    bytesPerSecond: progress.bytesPerSecond,
  }
}

function showUpdateDialog(options: MessageBoxOptions) {
  const focusedWindow = BrowserWindow.getFocusedWindow()
  return focusedWindow
    ? dialog.showMessageBox(focusedWindow, options)
    : dialog.showMessageBox(options)
}

let instance: AppUpdateService | null = null

function hasTrustedMacSignature(): boolean {
  if (process.platform !== 'darwin') return true
  try {
    const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', app.getPath('exe')], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    const details = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    // An ad-hoc signature is sufficient to launch a hardened binary, but it is
    // not a trusted update channel. Require a real certificate authority before
    // allowing the updater to replace the installed application.
    if (result.status !== 0 || !/^Authority=.+$/m.test(details)) return false
    const assessment = spawnSync('/usr/sbin/spctl', [
      '--assess',
      '--type', 'execute',
      '--verbose=4',
      app.getPath('exe'),
    ], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    const assessmentDetails = `${assessment.stdout ?? ''}\n${assessment.stderr ?? ''}`
    return assessment.status === 0 && /source=Notarized Developer ID/i.test(assessmentDetails)
  } catch {
    return false
  }
}

export function getAppUpdateService(): AppUpdateService {
  if (!instance) {
    const signed = app.isPackaged ? hasTrustedMacSignature() : false
    const supported = app.isPackaged && signed
    const unsupportedReason = !app.isPackaged
      ? 'Las actualizaciones desde GitHub Releases se activan en la app empaquetada.'
      : !signed
        ? 'La instalación automática está deshabilitada: este build de macOS no está firmado ni notarizado.'
        : undefined
    instance = new AppUpdateService(app.getVersion(), supported, unsupportedReason)
  }
  return instance
}
