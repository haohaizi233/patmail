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

/** Personal saved workflow designs (design-only, non-executable, OFF by default). */
export const KNOWLEDGE_OCEAN_DESIGNS_ENABLED = false
export const KNOWLEDGE_OCEAN_DESIGNS_ENABLE_STORAGE_KEY = 'patmail.knowledgeOcean.designs.enabled'
export const KNOWLEDGE_OCEAN_DESIGNS_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.designs.disabled'

/** Controlled sandbox trials for saved personal designs (zero writes/network/downloads, OFF by default). */
export const KNOWLEDGE_OCEAN_TRIALS_ENABLED = false
export const KNOWLEDGE_OCEAN_TRIALS_ENABLE_STORAGE_KEY = 'patmail.knowledgeOcean.trials.enabled'
export const KNOWLEDGE_OCEAN_TRIALS_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.trials.disabled'

export const KNOWLEDGE_OCEAN_GATE_CHANGE_EVENT = 'patmail:knowledge-ocean-gate-change'

const gateChangeListeners = new Set<() => void>()

export function subscribeKnowledgeOceanGateChange(listener: () => void): () => void {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === null || ev.key.startsWith('patmail.knowledgeOcean.')) {
        listener()
      }
    }
    window.addEventListener(KNOWLEDGE_OCEAN_GATE_CHANGE_EVENT, listener)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(KNOWLEDGE_OCEAN_GATE_CHANGE_EVENT, listener)
      window.removeEventListener('storage', onStorage)
    }
  }
  gateChangeListeners.add(listener)
  return () => {
    gateChangeListeners.delete(listener)
  }
}

export function notifyKnowledgeOceanGateChange(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent(KNOWLEDGE_OCEAN_GATE_CHANGE_EVENT))
    } catch {
      // Ignore dispatch errors in restricted contexts
    }
    return
  }
  for (const listener of [...gateChangeListeners]) {
    try {
      listener()
    } catch {
      // Isolate individual listener errors
    }
  }
}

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
  notifyKnowledgeOceanGateChange()
}

export function isKnowledgeOceanTrialsEnabled(): boolean {
  if (!isKnowledgeOceanExplorerEnabled() || !isKnowledgeOceanDesignsEnabled()) return false
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_TRIALS_DISABLE_STORAGE_KEY) === '1') {
        return false
      }
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_TRIALS_ENABLE_STORAGE_KEY) === '1') {
        return true
      }
    }
  } catch {
    return false
  }
  return KNOWLEDGE_OCEAN_TRIALS_ENABLED
}

export function setKnowledgeOceanTrialsEnabled(enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    if (enabled) {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_TRIALS_DISABLE_STORAGE_KEY)
      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_TRIALS_ENABLE_STORAGE_KEY, '1')
    } else {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_TRIALS_ENABLE_STORAGE_KEY)
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  notifyKnowledgeOceanGateChange()
}

export function isKnowledgeOceanDesignsEnabled(): boolean {
  if (!isKnowledgeOceanExplorerEnabled()) return false
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_DESIGNS_DISABLE_STORAGE_KEY) === '1') {
        return false
      }
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_DESIGNS_ENABLE_STORAGE_KEY) === '1') {
        return true
      }
    }
  } catch {
    return false
  }
  return KNOWLEDGE_OCEAN_DESIGNS_ENABLED
}

export function setKnowledgeOceanDesignsEnabled(enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    if (enabled) {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_DESIGNS_DISABLE_STORAGE_KEY)
      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_DESIGNS_ENABLE_STORAGE_KEY, '1')
    } else {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_DESIGNS_ENABLE_STORAGE_KEY)
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  notifyKnowledgeOceanGateChange()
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
  notifyKnowledgeOceanGateChange()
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

export function setKnowledgeOceanExplorerEnabled(enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    if (enabled) {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_DISABLE_STORAGE_KEY)
    } else {
      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_DISABLE_STORAGE_KEY, '1')
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  notifyKnowledgeOceanGateChange()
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
  notifyKnowledgeOceanGateChange()
}

// Phase 14.9 independent Release Candidate (RC) gate — strictly OFF by default.
export const KNOWLEDGE_OCEAN_RELEASES_ENABLED = false
export const KNOWLEDGE_OCEAN_RELEASES_ENABLE_STORAGE_KEY = 'patmail.knowledgeOcean.releases.enabled'
export const KNOWLEDGE_OCEAN_RELEASES_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.releases.disabled'

export function isKnowledgeOceanReleasesEnabled(): boolean {
  if (
    !isKnowledgeOceanExplorerEnabled() ||
    !isKnowledgeOceanDesignsEnabled() ||
    !isKnowledgeOceanTrialsEnabled()
  ) {
    return false
  }
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_RELEASES_DISABLE_STORAGE_KEY) === '1') {
        return false
      }
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_RELEASES_ENABLE_STORAGE_KEY) === '1') {
        return true
      }
    }
  } catch {
    return false
  }
  return KNOWLEDGE_OCEAN_RELEASES_ENABLED
}

export function setKnowledgeOceanReleasesEnabled(enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    if (enabled) {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_RELEASES_DISABLE_STORAGE_KEY)
      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_RELEASES_ENABLE_STORAGE_KEY, '1')
    } else {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_RELEASES_ENABLE_STORAGE_KEY)
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  notifyKnowledgeOceanGateChange()
}

// Phase 15.0 independent Enterprise Approval, Synthetic Authorization & Production Execution gates.
// All strictly OFF by default; PRODUCTION_EXECUTION is hard-locked false in Phase 15.0.
export const KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLED = false
export const KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLE_STORAGE_KEY = 'patmail.knowledgeOcean.enterpriseApproval.enabled'
export const KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.enterpriseApproval.disabled'

export const KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLED = false
export const KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLE_STORAGE_KEY = 'patmail.knowledgeOcean.syntheticAuth.enabled'
export const KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.syntheticAuth.disabled'

export const KNOWLEDGE_OCEAN_PRODUCTION_EXECUTION_ENABLED = false as const

export function isKnowledgeOceanEnterpriseApprovalEnabled(): boolean {
  if (!isKnowledgeOceanReleasesEnabled()) {
    return false
  }
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_DISABLE_STORAGE_KEY) === '1') {
        return false
      }
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLE_STORAGE_KEY) === '1') {
        return true
      }
    }
  } catch {
    return false
  }
  return KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLED
}

export function setKnowledgeOceanEnterpriseApprovalEnabled(enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    if (enabled) {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_DISABLE_STORAGE_KEY)
      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLE_STORAGE_KEY, '1')
    } else {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLE_STORAGE_KEY)
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  notifyKnowledgeOceanGateChange()
}

export function isKnowledgeOceanSyntheticAuthEnabled(): boolean {
  if (!isKnowledgeOceanEnterpriseApprovalEnabled()) {
    return false
  }
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_DISABLE_STORAGE_KEY) === '1') {
        return false
      }
      if (globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLE_STORAGE_KEY) === '1') {
        return true
      }
    }
  } catch {
    return false
  }
  return KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLED
}

export function setKnowledgeOceanSyntheticAuthEnabled(enabled: boolean): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return
    if (enabled) {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_DISABLE_STORAGE_KEY)
      globalThis.localStorage.setItem(KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLE_STORAGE_KEY, '1')
    } else {
      globalThis.localStorage.removeItem(KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLE_STORAGE_KEY)
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  notifyKnowledgeOceanGateChange()
}

export function isKnowledgeOceanProductionExecutionEnabled(): false {
  return false
}
