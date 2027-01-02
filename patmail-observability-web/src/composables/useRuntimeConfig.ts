import { computed, ref } from 'vue'
import { fetchRuntimeConfig, type RuntimeConfigResponse } from '../services/runtime-config-api'
import { DEFAULT_REPORT_TIMEZONE } from '../utils/report-date'
import { useCatalog } from './useCatalog'
import { useDashboardFilters } from './useDashboardFilters'
import { emitRefresh } from './useRefreshBus'
import { useToast } from './useToast'

const runtimeConfig = ref<RuntimeConfigResponse | null>(null)
const runtimeConfigLoading = ref(false)
const lastCheckedAt = ref(0)
let inflight: Promise<RuntimeConfigResponse | null> | null = null
let visibilityBound = false
let boundToken = ''

export function clearRuntimeConfigCache(): void {
  runtimeConfig.value = null
  lastCheckedAt.value = 0
  boundToken = ''
}

export function useRuntimeConfig() {
  const { loadCatalog } = useCatalog()
  const { setReportTimezone } = useDashboardFilters()
  const toast = useToast()

  const reportTimezone = computed(() => runtimeConfig.value?.reportTimezone || runtimeConfig.value?.timezone || DEFAULT_REPORT_TIMEZONE)
  const windowStart = computed(() => runtimeConfig.value?.windowStart || '12:00')
  const windowEnd = computed(() => runtimeConfig.value?.windowEnd || '14:00')
  const windowLabel = computed(() => `${windowStart.value}–${windowEnd.value}`)
  const policyRevision = computed(() => runtimeConfig.value?.policyRevision ?? 0)
  const catalogVersion = computed(() => runtimeConfig.value?.catalogVersion ?? null)
  const catalogDigest = computed(() => runtimeConfig.value?.catalogDigest ?? null)
  const catalogRevision = computed(() => runtimeConfig.value?.catalogRevision ?? 0)
  const oceanControlEnabled = computed(() => Boolean(runtimeConfig.value?.oceanControlEnabled))

  async function loadRuntimeConfig(
    token: string,
    options: { force?: boolean; silent?: boolean } = {},
  ): Promise<RuntimeConfigResponse | null> {
    if (!token) return null
    boundToken = token
    if (!options.force && runtimeConfig.value && Date.now() - lastCheckedAt.value < 60_000) {
      return runtimeConfig.value
    }
    if (inflight) return inflight

    const prev = runtimeConfig.value
    runtimeConfigLoading.value = true
    const req = fetchRuntimeConfig(token)
      .then(async cfg => {
        runtimeConfig.value = cfg
        lastCheckedAt.value = Date.now()
        const tz = cfg.reportTimezone || cfg.timezone
        if (tz) setReportTimezone(tz)

        if (prev) {
          const catalogChanged =
            (cfg.catalogDigest && prev.catalogDigest && cfg.catalogDigest !== prev.catalogDigest) ||
            (typeof cfg.catalogRevision === 'number' &&
              typeof prev.catalogRevision === 'number' &&
              cfg.catalogRevision !== prev.catalogRevision)
          const policyChanged =
            typeof cfg.policyRevision === 'number' &&
            typeof prev.policyRevision === 'number' &&
            cfg.policyRevision !== prev.policyRevision

          if (catalogChanged) {
            await loadCatalog(token, true)
            emitRefresh('catalog')
            if (!options.silent) {
              toast.info(`计量目录已更新至 ${cfg.catalogVersion || `rev ${cfg.catalogRevision}`}`, '热加载')
            }
          }
          if (policyChanged) {
            emitRefresh('policy')
            if (!options.silent) {
              toast.info(`平台策略已更新至 rev ${cfg.policyRevision}`, '热加载')
            }
          }
        }
        return cfg
      })
      .catch(() => runtimeConfig.value)
      .finally(() => {
        runtimeConfigLoading.value = false
        if (inflight === req) inflight = null
      })

    inflight = req
    return req
  }

  function bindVisibilityHotReload(): void {
    if (visibilityBound || typeof document === 'undefined') return
    visibilityBound = true
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || !boundToken) return
      if (Date.now() - lastCheckedAt.value >= 60_000) {
        void loadRuntimeConfig(boundToken)
      }
    })
  }

  bindVisibilityHotReload()

  return {
    runtimeConfig,
    runtimeConfigLoading,
    reportTimezone,
    windowStart,
    windowEnd,
    windowLabel,
    policyRevision,
    catalogVersion,
    catalogDigest,
    catalogRevision,
    oceanControlEnabled,
    loadRuntimeConfig,
  }
}
