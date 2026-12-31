export const KNOWLEDGE_OCEAN_EXPLORER_ENABLED = true
export const KNOWLEDGE_OCEAN_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.disabled'
export const KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED = true
export const KNOWLEDGE_OCEAN_RUNTIME_REPLAY_DISABLE_STORAGE_KEY = 'patmail.knowledgeOcean.runtimeReplay.disabled'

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
  if (!KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED || !isKnowledgeOceanExplorerEnabled()) return false
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage.getItem(KNOWLEDGE_OCEAN_RUNTIME_REPLAY_DISABLE_STORAGE_KEY) !== '1'
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return true
}
