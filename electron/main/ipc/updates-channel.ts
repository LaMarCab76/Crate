import { secureIpcMain as ipcMain } from './secureIpc'
import { getAppUpdateService } from '../updates/AppUpdateService'

export function registerUpdatesChannel(): void {
  ipcMain.handle('app:update:getState', () => getAppUpdateService().getState())
  ipcMain.handle('app:update:check', () => getAppUpdateService().checkForUpdates('manual'))
  ipcMain.handle('app:update:download', () => getAppUpdateService().downloadUpdate())
  ipcMain.handle('app:update:install', () => getAppUpdateService().installDownloadedUpdate())
}
