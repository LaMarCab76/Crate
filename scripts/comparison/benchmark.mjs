// Run with node --experimental-strip-types scripts/comparison/benchmark.mjs.
// Synthetic inputs only. Measures grouping, indexing and a page query, not I/O.
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import { completeItems, makeItem, providers } from '../../electron/main/comparison/domain.ts'
import { NativeComparison } from '../../electron/main/comparison/native.ts'
import { ComparisonReport } from '../../electron/main/comparison/report.ts'

const engine = new NativeComparison(resolve('native/comparison/bin'))
for (const size of [10_000, 50_000]) {
  const collections = {}
  for (const source of providers) {
    const items = Array.from({ length: size }, (_, i) =>
      makeItem(source, 'synthetic', {
        id: String(i),
        title: 'Pista ' + i,
        artist: 'Artista ' + (i % 800),
        album: 'Álbum ' + Math.floor(i / 12),
        durationMs: (120 + (i % 150)) * 1000,
        isrcs: i % 2 ? [] : ['ARABC27' + String(i).padStart(5, '0')],
      }),
    )
    collections[source] = { provider: source, enabled: true, items }
  }
  const at = performance.now()
  const groups = await engine.match(completeItems(collections), [], new AbortController().signal)
  const processed = performance.now()
  const report = new ComparisonReport({ collections, groups, comparedAt: Date.now() })
  assert.equal(report.counts.common, size)
  assert.equal(report.counts.all, size)
  assert.equal(report.counts.review, 0)
  const indexed = performance.now()
  const page = report.page({
    revision: report.revision,
    filter: 'all',
    search: 'pista ',
    sort: 'title',
    descending: true,
    offset: 0,
    limit: 150,
  })
  assert.equal(page.rows.length, 150)
  assert.equal(page.rows[0].title, 'Pista ' + (size - 1))
  console.log(
    JSON.stringify({
      tracksPerSource: size,
      rows: groups.length,
      matchMs: Math.round(processed - at),
      indexMs: Math.round(indexed - processed),
      orderedSearchMs: Math.round(performance.now() - indexed),
      hostPeakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    }),
  )
}
