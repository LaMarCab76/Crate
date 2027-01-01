// Tags can repeat, differ in case or contain the optional hyphens.
export function normalizeIsrcs(values: unknown): string[] {
  const result = new Set<string>()
  for (const value of Array.isArray(values) ? values : [values]) {
    if (typeof value !== 'string') continue
    const code = value.toUpperCase().replace(/[\s-]/g, '')
    if (/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code)) result.add(code)
  }
  return [...result].sort()
}
