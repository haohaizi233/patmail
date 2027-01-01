export const KNOWLEDGE_OCEAN_EXPLORER_ENABLED = true
export const KNOWLEDGE_OCEAN_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.disabled'

/** Runtime replay is OFF by default and gated behind an explicit opt-in switch. */
export const KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED = false
export const KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLE_STORAGE_KEY = 'patmail.knowledgeOcean.runtimeReplay.enabled'
export const KNOWLEDGE_OCEAN_RUNTIME_REPLAY_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.runtimeReplay.disabled'

/** Static asset impact analysis UI is ON by default with an independent rollback switch. */
export const KNOWLEDGE_OCEAN_IMPACT_ANALYSIS_ENABLED = true
export const KNOWLEDGE_OCEAN_IMPACT_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.impact.disabled'

/** Optional change-summary tab is ON by default (lazy-loads only when clicked) with its own rollback switch. */
export const KNOWLEDGE_OCEAN_CHANGE_SUMMARY_ENABLED = true
export const KNOWLEDGE_OCEAN_CHANGE_SUMMARY_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.changeSummary.disabled'

/** Read-only workflow capability composition preview is OFF by default (explicit opt-in). */
export const KNOWLEDGE_OCEAN_COMPOSITION_ENABLED = false
export const KNOWLEDGE_OCEAN_COMPOSITION_ENABLE_STORAGE_KEY = 'patmail.knowledgeOcean.composition.enabled'
export const KNOWLEDGE_OCEAN_COMPOSITION_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.composition.disabled'

/** Reviewable handoff from ocean composition preview to isolated temporary workflow editor (OFF by default). */
export const KNOWLEDGE_OCEAN_HANDOFF_ENABLED = false
export const KNOWLEDGE_OCEAN_HANDOFF_ENABLE_STORAGE_KEY = 'patmail.knowledgeOcean.handoff.enabled'
export const KNOWLEDGE_OCEAN_HANDOFF_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.handoff.disabled'

export function isKnowledgeOceanHandoffEnabled(): boolean {
  if (!isKnowledgeOceanExplorerEnabled() || !isKnowledgeOceanCompositionEnabled()) return false
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_HANDOFF_DISABLE_STORAGE_KEY) === '1') {
        return false
      }
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_HANDOFF_ENABLE_STORAGE_KEY) === '1') {
        return true
      }
    }
  } catch {
    return false
  }
  return KNOWLEDGE_OCEAN_HANDOFF_ENABLED
}

export function setKnowledgeOceanHandoffEnabled(enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    if (enabled) {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_HANDOFF_DISABLE_STORAGE_KEY)
      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_HANDOFF_ENABLE_STORAGE_KEY, '1')
    } else {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_HANDOFF_ENABLE_STORAGE_KEY)
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
}

export function isKnowledgeOceanCompositionEnabled(): boolean {
  if (!isKnowledgeOceanExplorerEnabled()) return false
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_COMPOSITION_DISABLE_STORAGE_KEY) === '1') {
        return false
      }
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_COMPOSITION_ENABLE_STORAGE_KEY) === '1') {
        return true
      }
    }
  } catch {
    return false
  }
  return KNOWLEDGE_OCEAN_COMPOSITION_ENABLED
}

export function setKnowledgeOceanCompositionEnabled(enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    if (enabled) {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_COMPOSITION_DISABLE_STORAGE_KEY)
      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_COMPOSITION_ENABLE_STORAGE_KEY, '1')
    } else {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_COMPOSITION_ENABLE_STORAGE_KEY)
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
}

export function isKnowledgeOceanImpactAnalysisEnabled(): boolean {
  if (!KNOWLEDGE_OCEAN_IMPACT_ANALYSIS_ENABLED || !isKnowledgeOceanExplorerEnabled()) return false
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_IMPACT_DISABLE_STORAGE_KEY) !== '1'
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return true
}

export function isKnowledgeOceanChangeSummaryEnabled(): boolean {
  if (!KNOWLEDGE_OCEAN_CHANGE_SUMMARY_ENABLED || !isKnowledgeOceanExplorerEnabled()) return false
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_CHANGE_SUMMARY_DISABLE_STORAGE_KEY) !== '1'
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return true
}

export function isKnowledgeOceanExplorerEnabled(): boolean {
  if (!KNOWLEDGE_OCEAN_EXPLORER_ENABLED) return false
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_DISABLE_STORAGE_KEY) !== '1'
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return true
}

export function isKnowledgeOceanRuntimeReplayEnabled(): boolean {
  if (!isKnowledgeOceanExplorerEnabled()) return false
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_RUNTIME_REPLAY_DISABLE_STORAGE_KEY) === '1') {
        return false
      }
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLE_STORAGE_KEY) === '1') {
        return true
      }
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED
}

export function setKnowledgeOceanRuntimeReplayEnabled(enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    if (enabled) {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_RUNTIME_REPLAY_DISABLE_STORAGE_KEY)
      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLE_STORAGE_KEY, '1')
    } else {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLE_STORAGE_KEY)
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
}
