export type QueryOverrideValue = string | null | undefined

/** Sentinel indicating an explicit filter removal during drilldown navigation. */
export const CLEAR_FILTER = null

export const INHERITABLE_FILTER_KEYS = [
  'from',
  'to',
  'preset',
  'departmentId',
  'workflowId',
  'installationId',
  'extensionVersion',
  'category',
  'comparison',
  'weekday',
  'hour',
] as const

/**
 * Pure query-merge helper:
 * - omitted keys or `undefined` PRESERVE the inherited filter value
 * - `CLEAR_FILTER` (`null`) or `''` EXPLICITLY removes the key
 * - non-empty string overrides the key
 */
export function mergeInheritedQuery(
  current: Partial<Record<string, unknown>>,
  extra: Record<string, QueryOverrideValue> = {},
): Record<string, string> {
  const q: Record<string, string> = {}
  for (const key of INHERITABLE_FILTER_KEYS) {
    const val = current[key]
    if (val !== undefined && val !== null && val !== '') {
      q[key] = String(val)
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) continue
    if (v === null || v === '') delete q[k]
    else q[k] = v
  }
  return q
}
