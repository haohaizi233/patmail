import { ref } from 'vue'
import {
  fetchWorkflowCatalog,
  getCachedWorkflowCatalog,
  type CatalogLoadStatus,
  type WorkflowCatalogEntry,
} from '../services/api'

const catalogItems = ref<WorkflowCatalogEntry[]>(getCachedWorkflowCatalog())
const catalogStatus = ref<CatalogLoadStatus>('idle')

export function useCatalog() {
  async function loadCatalog(token: string, force = false): Promise<WorkflowCatalogEntry[]> {
    if (!token) return []
    if (!force && catalogItems.value.length > 0) return catalogItems.value
    catalogStatus.value = 'loading'
    const res = await fetchWorkflowCatalog(token, { force })
    catalogStatus.value = res.status
    catalogItems.value = res.items
    return res.items
  }

  return {
    catalogItems,
    catalogStatus,
    loadCatalog,
  }
}
