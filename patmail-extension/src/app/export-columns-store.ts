import { createRecoveryClient } from '../recovery/client'

const recovery = createRecoveryClient()
const pendingWrites = new Map<string, Promise<void>>()

export async function loadSavedExportColumns(
  storageKey: string,
  allColumns: readonly string[]
): Promise<string[]> {
  if (!allColumns.length) return []
  try {
    const raw = await recovery.get('workflow-desk', storageKey)
    if (
      raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      (raw as { version?: unknown }).version === 1 &&
      Array.isArray((raw as { selected?: unknown }).selected)
    ) {
      const savedSet = new Set(
        (raw as { selected: unknown[] }).selected.filter((x): x is string => typeof x === 'string')
      )
      const valid = allColumns.filter(col => savedSet.has(col))
      if (valid.length > 0) return valid
    }
  } catch {
    // fall back to all columns
  }
  return [...allColumns]
}

export function saveExportColumns(
  storageKey: string,
  selectedColumns: readonly string[]
): Promise<void> {
  const payload = {
    version: 1,
    selected: [...selectedColumns],
    savedAt: Date.now(),
  }
  const previous = pendingWrites.get(storageKey) ?? Promise.resolve()
  const next = previous
    .catch(() => {})
    .then(async () => {
      await recovery.put('workflow-desk', storageKey, payload)
    })
  pendingWrites.set(storageKey, next)
  return next.finally(() => {
    if (pendingWrites.get(storageKey) === next) {
      pendingWrites.delete(storageKey)
    }
  })
}
