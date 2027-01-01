import { useMemo } from 'react'
import type { ComparisonProvider, ComparisonRow } from '@shared/types/comparison'
import { Artwork, type ArtworkSource } from '../Artwork'
import { Icon } from '../Icon'

export function SourceIcon({ source, size = 20 }: { source: ComparisonProvider; size?: number }) {
  if (source === 'local') return <Icon name="computer" className="cmp-local" size={size} />
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      {source === 'spotify' ? (
        <>
          <circle cx="12" cy="12" r="11.6" fill="#1ed760" />
          <g stroke="#08160c" strokeLinecap="round">
            <path d="M5.2 8.6c4.3-1.35 10.2-.9 13.8 1.1" strokeWidth="2.05" />
            <path d="M6 12.3c3.9-1.1 8.5-.7 11.9 1.1" strokeWidth="1.75" />
            <path d="M7 15.75c3.2-.85 6.5-.6 9.7.95" strokeWidth="1.55" />
          </g>
        </>
      ) : (
        <>
          <rect x=".6" y=".6" width="22.8" height="22.8" rx="5.5" fill="#fb3558" />
          <path
            d="M18.25 4.4q.1-.65-.68-.5L9.5 5.52c-.59.13-.82.41-.82 1.01v8.23c0 .52-.23.78-.7.87l-1.55.33c-2.8.55-2.83 4.54.32 4.37 2.51-.13 3.36-1.36 3.36-3.11V9.68l6.7-1.36v4.81c0 .6-.13.78-.73.92l-1.53.32c-2.72.52-2.74 4.4.26 4.29 2.4-.09 3.44-1.18 3.44-3.16Z"
            fill="white"
          />
        </>
      )}
    </svg>
  )
}

export function Cover({ row, size = 38 }: { row: ComparisonRow; size?: number }) {
  const source = useMemo<ArtworkSource>(() => {
    let seed = 7
    for (const c of row.artist + ' ' + (row.album || row.title))
      seed = (Math.imul(31, seed) + c.charCodeAt(0)) >>> 0
    const hue = seed % 360
    const patterns = ['sun', 'diag', 'half', 'wave', 'stripes', 'circles', 'grid', 'rings'] as const
    return {
      seed,
      pattern: patterns[seed % patterns.length],
      artworkPath: row.artwork ?? undefined,
      palette: [`hsl(${hue} 50% 30%)`, `hsl(${hue + 43} 62% 60%)`, `hsl(${hue + 125} 75% 82%)`],
    }
  }, [row.album, row.artist, row.title, row.artwork])
  return (
    <span className="cmp-cover" aria-hidden="true" style={{ width: size, height: size }}>
      <Artwork album={source} size={size} />
    </span>
  )
}
