import { app, net, protocol } from 'electron'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { getDeviceSyncService } from './devices/DeviceSyncService'
import {
  artworkMimeType,
  ensureArtworkThumbnail,
  parseArtworkThumbnailWidth,
} from './library/ArtworkCache'

const IMMUTABLE_ARTWORK_CACHE_CONTROL = 'public, max-age=31536000, immutable'

// Lets the renderer load cached artwork files via `crate://artwork/<filename>`
// without disabling webSecurity or opening up arbitrary file:// access.
export function registerProtocolSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'crate',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        bypassCSP: false,
        corsEnabled: true,
        stream: true,
      },
    },
    {
      scheme: 'crate-interface',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        bypassCSP: false,
      },
    },
  ])
}

function streamArtworkResponse(filePath: string, contentType: string, size: number): Response {
  const body = Readable.toWeb(createReadStream(filePath)) as ConstructorParameters<typeof Response>[0]
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(size),
      'Cache-Control': IMMUTABLE_ARTWORK_CACHE_CONTROL,
    },
  })
}

export function registerProtocolHandlers(): void {
  const artworkDir = join(app.getPath('userData'), 'artwork')

  protocol.handle('crate', async request => {
    const url = new URL(request.url)
    // host is the first path segment after crate:// e.g. "artwork".
    if (url.hostname === 'artwork') {
      let filename: string
      try {
        filename = decodeURIComponent(url.pathname.replace(/^\//, ''))
      } catch {
        return new Response('Bad Request', { status: 400 })
      }
      // Prevent path traversal — only allow plain filenames (no slashes, no ..)
      if (
        filename.includes('/') ||
        filename.includes('\\') ||
        filename.includes('..') ||
        filename.length === 0
      ) {
        return new Response('Bad Request', { status: 400 })
      }

      const thumbWidth = parseArtworkThumbnailWidth(url.searchParams.get('w'))
      if (thumbWidth !== null) {
        try {
          const thumb = await ensureArtworkThumbnail(filename, thumbWidth, artworkDir)
          if (thumb) {
            return streamArtworkResponse(thumb.path, thumb.contentType, thumb.size)
          }
        } catch {
          // Fall back safely to serving the original artwork file.
        }
      }

      const filePath = join(artworkDir, filename)
      try {
        const info = await stat(filePath)
        if (!info.isFile()) {
          return new Response('Not Found', { status: 404 })
        }
        return streamArtworkResponse(filePath, artworkMimeType(filename), info.size)
      } catch {
        return new Response('Not Found', { status: 404 })
      }
    }
    if (url.hostname === 'rockbox-theme') {
      let parts: string[]
      try {
        parts = url.pathname.split('/').filter(Boolean).map(part => decodeURIComponent(part))
      } catch {
        return new Response('Bad Request', { status: 400 })
      }
      const deviceId = parts.shift()
      const relativePath = parts.join('/')
      if (!deviceId || !relativePath) {
        return new Response('Bad Request', { status: 400 })
      }
      try {
        const filePath = await getDeviceSyncService().rockboxThemeAssetPath(deviceId, relativePath)
        return net.fetch(pathToFileURL(filePath).toString())
      } catch {
        return new Response('Not Found', { status: 404 })
      }
    }
    return new Response('Not Found', { status: 404 })
  })
}
