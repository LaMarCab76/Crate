import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, session, dialog, ipcMain } from 'electron'
import Database from 'better-sqlite3'
import { registerComparisonChannel, disposeComparisonChannel } from '../../electron/main/ipc/comparison-channel'
import { trustIpcWindow } from '../../electron/main/ipc/secureIpc'

const dir = process.env.CRATE_COMPARISON_TEST_DIR
if (!dir || !basename(dir).startsWith('crate-comparison-')) throw new Error('Use the isolated smoke launcher')
app.setPath('userData', dir)
app.setPath('sessionData', dir)
app.dock?.hide()
app.commandLine.appendSwitch('disable-background-networking')

function prepare(root: string) {
  const music = mkdtempSync(join(root, 'music-'))
  const db = new Database(join(root, 'crate.db'))
  db.exec(`CREATE TABLE folders(id INTEGER PRIMARY KEY,path,provider,role);
    CREATE TABLE library_scan_runs(id INTEGER PRIMARY KEY,folder_id,status);
    CREATE TABLE tracks(id INTEGER PRIMARY KEY,folder_id,path,provider,artist,album,title,duration,format,
      file_size,date_modified,extended_metadata,artwork_path)`)
  db.prepare("INSERT INTO folders VALUES (1,?,'local','library')").run(music)
  const put = db.prepare("INSERT INTO tracks VALUES (?,1,?,'local',?,?,?,?,'FLAC',0,null,?,null)")
  const entries = [
    ['Iris Vidal', 'Puerto', 'Faro', 228],
    ['Cinta Magnética', '35 mm', 'Fuera de campo', 195],
    ['Atlas Austral', 'Sin gravedad', 'Un poco de azul', 245],
  ]
  for (const [i, [artist, album, title, sec]] of entries.entries()) {
    const path = join(music, i + '.flac')
    writeFileSync(path, '')
    put.run(i + 1, path, artist, album, title, sec, JSON.stringify({ isrcs: [] }))
  }
  db.close()
  const spotify = join(root, 'YourLibrary.json')
  const tracks = Array.from({ length: 300 }, (_, i) => ({
    uri: 'spotify:track:' + i,
    artist: 'Test',
    track: 'Canción ' + i,
    album: 'Álbum',
    duration_ms: 180000,
  }))
  tracks.unshift({
    uri: 'spotify:track:f',
    artist: 'Iris Vidal',
    track: 'Faro',
    album: 'Puerto',
    duration_ms: 228000,
  })
  writeFileSync(spotify, JSON.stringify({ tracks }))
  const apple = join(root, 'Library.xml')
  writeFileSync(
    apple,
    `<?xml version="1.0" encoding="UTF-8"?>
    <plist version="1.0"><dict><key>Tracks</key><dict>
      <key>1</key><dict><key>Name</key><string>Faro (En vivo)</string><key>Artist</key><string>Iris Vidal</string>
      <key>Album</key><string>En el puerto</string><key>Total Time</key><integer>246000</integer></dict>
      <key>2</key><dict><key>Name</key><string>Un poco de azul</string><key>Artist</key><string>Atlas Austral</string>
      <key>Album</key><string>Sin gravedad</string><key>Total Time</key><integer>245000</integer></dict>
    </dict><key>Playlists</key><array><dict><key>Master</key><true/></dict></array></dict></plist>`,
  )
  // Only the file picker is substituted within the comparison flow.
  dialog.showOpenDialog = (async (...args: unknown[]) => {
    const opts = args.at(-1) as Electron.OpenDialogOptions
    return { canceled: false, filePaths: [opts.filters?.[0].extensions[0] === 'json' ? spotify : apple] }
  }) as typeof dialog.showOpenDialog
  return music
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
void app.whenReady().then(async () => {
  let win: BrowserWindow | undefined
  let exitCode = 1
  try {
    const music = prepare(dir)
    // Sidebar and toolbar stores perform startup reads even in isolation.
    // Do not start real devices, background jobs or the audio engine here.
    for (const channel of [
      'audio:getStatus',
      'settings:setLibraryBackup',
      'settings:setLibraryScanLogRetention',
      'audio:setGaplessEnabled',
      'audio:output:setPolicy',
      'settings:setLyrics',
      'audio:exclusive:get',
      'devices:volumes',
      'app:update:getState',
      'duplicates:summary',
      'folder-cleanup:pending',
    ]) {
      ipcMain.handle(channel, () => ({ pendingCount: 0, devices: [], unknownVolumes: [], candidates: [] }))
    }
    const net: string[] = []
    const errors: string[] = []
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*'] },
      (details, callback) => {
        net.push(new URL(details.url).hostname)
        callback({ cancel: true })
      },
    )
    registerComparisonChannel()
    const file = join(dir, 'index.html')
    const view = new BrowserWindow({
      show: false,
      width: 1240,
      height: 825,
      webPreferences: {
        preload: resolve('out/preload/index.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    })
    win = view
    view.webContents.on('console-message', event => {
      if (event.level === 'error') errors.push(event.message)
    })
    trustIpcWindow(view, pathToFileURL(file).href)
    const js = (code: string) => view.webContents.executeJavaScript(code)
    const until = async (code: string) => {
      for (let i = 0; i < 115; i++) {
        if (await js(code)) return
        await wait(45)
      }
      throw new Error(
        'Timeout: ' + code + ' ' + (await js('document.body.innerText')).slice(0, 1000) + ' ' + errors.join(' '),
      )
    }
    const click = async (selector: string, contains = '') => {
      const button = `[...document.querySelectorAll('${selector}')].find(b=>!b.disabled && b.textContent.includes(${JSON.stringify(contains)}))`
      await until(button + '!=null')
      await js(button + '.click()')
    }
    const capture = async (name: string) => {
      const dest = process.env.CRATE_COMPARISON_SMOKE_SNAPSHOTS
      if (!dest) return
      mkdirSync(dest, { recursive: true })
      await js(
        'document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).forEach(a=>a.finish())',
      )
      await wait(550)
      writeFileSync(join(dest, name + '.png'), (await view.webContents.capturePage()).toPNG())
    }
    await view.loadFile(file)
    await until('!!document.querySelector(".cmp-welcome .cmp-source .btn")')
    await capture('welcome')
    await click('.cmp-source .btn', 'Conectar')
    await until('!!document.querySelector(".cmp-field input")')
    assert.equal(await js('document.querySelector(".modal-foot .primary").disabled'), true)
    await js(`const field = document.querySelector('.cmp-field input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field, '0'.repeat(32))
      field.dispatchEvent(new Event('input',{bubbles:true}))`)
    await until('!document.querySelector(".modal-foot .primary").disabled')
    await click('.modal-foot .btn', 'Cancelar')
    await click('.cmp-link', 'Importar JSON')
    await click('.modal-foot .primary', 'Elegir JSON')
    await until('!!document.querySelector(".cmp-row")')
    await click('.cmp-actions .btn', 'Fuentes')
    await click('.cmp-link', 'Importar XML')
    await click('.modal-foot .primary', 'Elegir XML')
    await until(
      'document.querySelectorAll(".modal-panel").length===1 && document.querySelectorAll(".cmp-switch").length===2',
    )
    await capture('sources')
    await click('.modal-foot .primary', 'Listo')
    await until('document.querySelector(".cmp-segment").textContent.includes("Todas303")')
    assert.ok(await js('document.querySelectorAll(".cmp-row").length < 50'))
    await capture('comparison')
    await click('.cmp-segment button', 'Por revisar')
    await until('document.querySelectorAll(".cmp-row").length===1')
    await click('.cmp-row', 'Faro')
    await until('document.body.innerText.includes("18 segundos")')
    await capture('review')
    await click('.modal-foot button', 'Son distintas')
    await until('document.querySelector(".cmp-segment").textContent.includes("Todas304")')
    await click('.cmp-toast button', 'Deshacer')
    await until('document.querySelector(".cmp-segment").textContent.includes("Todas303")')
    await click('.cmp-segment button', 'Todas')
    await until('document.querySelectorAll(".cmp-row").length>10')
    await js('document.querySelector(".cmp-scroll").scrollTop=50000')
    await until('document.querySelector(".cmp-scroll").innerText.includes("Canción 299")')
    await js(
      `const input=document.querySelector('.tb-search input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'magnetica');input.dispatchEvent(new Event('input',{bubbles:true}))`,
    )
    await until(
      'document.querySelectorAll(".cmp-row").length===1 && document.querySelector(".cmp-row").innerText.includes("Fuera de campo")',
    )
    await js(
      `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(document.querySelector('.tb-search input'),'');document.querySelector('.tb-search input').dispatchEvent(new Event('input',{bubbles:true}))`,
    )
    await until('document.querySelectorAll(".cmp-row").length>10')
    await click('.cmp-more')
    await click('.cmp-choice', 'Faltan en Spotify')
    await until('document.querySelectorAll(".cmp-row").length===2')
    await click('.cmp-segment button', 'Todas')
    await click('.cmp-actions .btn', 'Fuentes')
    await click('.cmp-switch[aria-label="Incluir Apple Music"]')
    await until('document.querySelectorAll(".cmp-heading").length===2')
    await click('.cmp-switch[aria-label="Incluir Apple Music"]')
    await until('document.querySelectorAll(".cmp-heading").length===3')
    await click('.modal-foot button', 'Listo')
    renameSync(music, music + '-gone')
    await click('.cmp-actions button', 'Actualizar')
    await until('!!document.querySelector(".cmp-alert") && !!document.querySelector(".cmp-cell.is-unread")')
    assert.ok(await js('document.querySelectorAll(".cmp-segment button")[1].disabled'))
    await click('.cmp-alert button', 'último resultado completo')
    await until('document.querySelector(".cmp-actions").innerText.includes("Volver")')
    await click('.cmp-actions button', 'Volver')
    await until('!!document.querySelector(".cmp-alert") && !!document.querySelector(".cmp-cell.is-unread")')
    renameSync(music + '-gone', music)
    await click('.cmp-actions button', 'Actualizar')
    await until('!document.querySelector(".cmp-alert") && !document.querySelector(".cmp-progress")')
    for (const style of ['glass', 'classic']) {
      await js(
        `document.querySelector('.window').dataset.interface='${style}';document.body.classList.toggle('theme-light','${style}'==='classic')`,
      )
      for (const width of [910, 960, 1060, 1280]) {
        view.setContentSize(width, 685)
        await wait(150)
        assert.ok(
          await js(
            `[...document.querySelectorAll('.cmp-view,.cmp-results,.cmp-filters,.cmp-grid,.cmp-scroll')].every(e=>e.scrollWidth<=e.clientWidth+1)`,
          ),
          style + ' ' + width,
        )
        if (width === 910) await capture(style + '-small')
      }
      if (style === 'glass') {
        // Reserve the same width as the open right-hand player dock.
        view.setContentSize(910, 620)
        await js("document.querySelector('.window').style.setProperty('--gl-content-r','356px')")
        await wait(550)
        assert.ok(
          await js(
            `[...document.querySelectorAll('.cmp-view,.cmp-filters,.cmp-segment,.cmp-grid')].every(e=>e.scrollWidth<=e.clientWidth+1)`,
          ),
          'compact player',
        )
        await capture('glass-compact')
        await js("document.querySelector('.window').style.removeProperty('--gl-content-r')")
      }
    }
    await click('.cmp-actions button', 'Fuentes')
    await click('.cmp-danger', 'Desconectar')
    await click('.modal-foot .danger', 'Desconectar')
    await until('document.querySelectorAll(".cmp-switch").length===1')
    await click('.modal-foot button', 'Listo')
    assert.equal(await js('document.querySelectorAll(".cmp-heading").length'), 2)
    await click('.tb-icon-btn[title="Preferences"]')
    await click('.set-section button', 'Administrar fuentes')
    await until('document.querySelectorAll(".cmp-switch").length===1')
    assert.equal(view.isVisible(), false)
    assert.deepEqual(errors, [])
    assert.deepEqual(net, [])
    console.log(
      'PASS: isolated UI, preload/IPC/worker/Rust, JSON/XML, decision and undo, page 4, search, filters, pause, volume loss, recovery, Glass, Classic, disconnect and settings.',
    )
    exitCode = 0
  } catch (error) {
    console.error(error)
  } finally {
    win?.destroy()
    disposeComparisonChannel()
    app.exit(exitCode)
  }
})
