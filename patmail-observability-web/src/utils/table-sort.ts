export type SortDirection = 'asc' | 'desc' | ''

export function compareSortValues(a: unknown, b: unknown, dir: 'asc' | 'desc'): number {
  const aNull = a === null || a === undefined || a === ''
  const bNull = b === null || b === undefined || b === ''
  if (aNull && bNull) return 0
  // Always sink empty values to the bottom regardless of direction
  if (aNull) return 1
  if (bNull) return -1

  let cmp = 0
  if (typeof a === 'number' && typeof b === 'number') {
    cmp = a - b
  } else {
    cmp = String(a).localeCompare(String(b), 'zh-CN', { numeric: true })
  }
  return dir === 'asc' ? cmp : -cmp
}
