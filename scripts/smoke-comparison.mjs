// Isolated Electron smoke of the actual preload, comparison process and UI.
// Requires npm run build. No account access, network, or interactive windows.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { build } from 'esbuild'

const dir = mkdtempSync(join(tmpdir(), 'crate-comparison-'))
const main = resolve('out/main', dir.split(/[\\/]/).pop() + '.mjs')
const require = createRequire(import.meta.url)
try {
  await build({
    entryPoints: ['scripts/comparison/main.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: main,
    external: ['electron', 'better-sqlite3'],
    define: { __CRATE_SPOTIFY_CLIENT_ID__: '""' },
  })
  await build({
    entryPoints: ['scripts/comparison/ui.tsx'],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    tsconfig: 'electron/tsconfig.web.json',
    loader: { '.png': 'dataurl' },
    outfile: join(dir, 'smoke.js'),
  })
  writeFileSync(
    join(dir, 'index.html'),
    `<!doctype html><html lang="es"><meta charset="utf-8">
    <link rel="stylesheet" href="smoke.css"><body class="density-regular"><div id="root"></div>
    <script type="module" src="smoke.js"></script></body></html>`,
  )
  const env = { ...process.env, CRATE_COMPARISON_TEST_DIR: dir }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(require('electron'), [main], { env, stdio: 'inherit' })
  const timeout = setTimeout(() => child.kill(), 50_000)
  try {
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', resolve)
    })
    process.exitCode = typeof status === 'number' ? status : 1
  } finally {
    clearTimeout(timeout)
  }
} finally {
  rmSync(main, { force: true })
  rmSync(dir, { recursive: true, force: true })
}
