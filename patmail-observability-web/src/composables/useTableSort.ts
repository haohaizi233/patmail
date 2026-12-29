import { computed, ref, type Ref } from 'vue'
import { compareSortValues, type SortDirection } from '../utils/table-sort'

export type { SortDirection }

export function useTableSort<T, K extends string = string>(
  items: Ref<readonly T[]>,
  getters: Record<K, (row: T) => unknown>,
  initialKey: K | '' = '',
  initialDir: SortDirection = '',
) {
  const sortKey = ref<K | ''>(initialKey) as Ref<K | ''>
  const sortDir = ref<SortDirection>(initialDir)

  function toggleSort(key: K): void {
    if (sortKey.value !== key) {
      sortKey.value = key
      sortDir.value = 'desc'
      return
    }
    if (sortDir.value === 'desc') {
      sortDir.value = 'asc'
    } else if (sortDir.value === 'asc') {
      sortKey.value = ''
      sortDir.value = ''
    } else {
      sortDir.value = 'desc'
    }
  }

  const sortedItems = computed<T[]>(() => {
    const list = items.value
    const k = sortKey.value
    const d = sortDir.value
    if (!k || !d) return [...list]
    const getter = getters[k]
    if (!getter) return [...list]
    return [...list].sort((a, b) => compareSortValues(getter(a), getter(b), d))
  })

  return {
    sortKey,
    sortDir,
    toggleSort,
    sortedItems,
  }
}
