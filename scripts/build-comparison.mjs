#!/usr/bin/env node
// Build only this platform. Release DMGs share universal helpers.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../native/comparison/', import.meta.url))
const dest = join(cwd, 'bin')
const target = join(cwd, 'target')
const env = { ...process.env, CARGO_TARGET_DIR: target }
const isMac = process.platform === 'darwin'
const universal = isMac && process.argv.includes('--universal')
const run = (file, ...args) => execFileSync(file, args, { cwd, env, stdio: 'inherit' })
const comparator = process.platform === 'win32' ? 'crate-compare.exe' : 'crate-compare'
if (
  process.argv.includes('--if-missing') &&
  existsSync(join(dest, comparator)) &&
  (!isMac || existsSync(join(dest, 'crate-music-library')))
)
  process.exit(0)
mkdirSync(dest, { recursive: true })
try {
  // Homebrew can provide rustup without placing its proxies on PATH.
  const rustup = (...args) => execFileSync('rustup', args, { encoding: 'utf8', cwd }).trim()
  let cargo = rustup('which', 'cargo')
  if (universal && !env.RUSTUP_TOOLCHAIN) {
    const hasBoth = binary =>
      ['aarch64', 'x86_64'].every(arch =>
        existsSync(join(dirname(binary), '../lib/rustlib', arch + '-apple-darwin', 'lib')),
      )
    if (!hasBoth(cargo)) {
      // Prefer an installed toolchain with both targets. Do not change the
      // user's default toolchain or install anything during packaging.
      for (const line of rustup('toolchain', 'list').split(/\r?\n/)) {
        const name = line.split(' ')[0]
        const other = rustup('which', '--toolchain', name, 'cargo')
        if (hasBoth(other)) {
          cargo = other
          console.log('[comparison] Universal build using installed toolchain ' + name)
          break
        }
      }
    }
  }
  env.PATH = dirname(cargo) + delimiter + env.PATH
} catch {
  /* standalone cargo */
}

const architectures = universal ? ['arm64', 'x86_64'] : [process.arch === 'arm64' ? 'arm64' : 'x86_64']
const builds = []
const swift = []
for (const arch of architectures) {
  const triple = universal ? (arch === 'arm64' ? 'aarch64' : arch) + '-apple-darwin' : ''
  run('cargo', 'build', '--locked', '--release', ...(triple ? ['--target', triple] : []))
  builds.push(join(target, triple, 'release', comparator))
  if (isMac) {
    const output = join(target, 'crate-music-' + arch)
    run(
      'xcrun',
      'swiftc',
      '-O',
      '-parse-as-library',
      '-module-cache-path',
      join(target, 'swift-cache'),
      '-target',
      arch + '-apple-macosx14.0',
      '-Xlinker',
      '-sectcreate',
      '-Xlinker',
      '__TEXT',
      '-Xlinker',
      '__info_plist',
      '-Xlinker',
      'MusicLibrary-Info.plist',
      'MusicLibrary.swift',
      '-o',
      output,
    )
    swift.push(output)
  }
}

function install(name, parts) {
  const result = join(dest, name)
  if (universal) run('lipo', '-create', ...parts, '-output', result)
  else copyFileSync(parts[0], result)
  if (process.platform !== 'win32') chmodSync(result, 0o755)
  if (isMac) {
    run('strip', '-x', result)
    run('codesign', '--force', '--sign', '-', result)
  }
}
install(comparator, builds)
if (isMac) install('crate-music-library', swift)

// Include the license texts of the locked Rust packages in the same bundle.
const metadata = JSON.parse(
  execFileSync('cargo', ['metadata', '--locked', '--format-version', '1'], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }),
)
const notices = []
for (const pkg of metadata.packages) {
  if (!pkg.source) continue
  const dir = dirname(pkg.manifest_path)
  const mit = ['LICENSE-MIT', 'LICENSE-MIT.md', 'LICENCE'].find(file => existsSync(join(dir, file)))
  if (!mit || !pkg.license?.includes('MIT')) throw new Error('Check license for ' + pkg.name)
  notices.push(pkg.name + ' ' + pkg.version, readFileSync(join(dir, mit), 'utf8'))
  if (pkg.license.includes('Unicode-3.0')) notices.push(readFileSync(join(dir, 'LICENSE-UNICODE'), 'utf8'))
}
writeFileSync(join(dest, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n'))
