import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  defaultWorkspacePreferences, loadWorkspacePreferences, preferenceScope, recommendWorkflows, recordWorkflowUse,
  updateWorkspacePreferences, watchWorkspacePreferences, type PreferenceUpdate
} from '../../workflow/preferences/store'
import type { UserWorkspacePreferences } from '../../workflow/preferences/types'

export function useWorkflowPreferences(identity: { easyOrigin?: () => string; operatorId?: () => string } = {}) {
  const scope = computed(() => preferenceScope({ easyOrigin: identity.easyOrigin?.(), operatorId: identity.operatorId?.() }))
  const preferences = ref(defaultWorkspacePreferences(scope.value))
  const ready = ref(false)
  const error = ref<Error | null>(null)
  const recommendations = computed(() => recommendWorkflows(preferences.value))
  let stop = () => {}
  let epoch = 0

  function receive(value: UserWorkspacePreferences): void {
    if (value.userScope === scope.value && value.revision >= preferences.value.revision) preferences.value = value
  }

  function report(cause: unknown): void {
    error.value = cause instanceof Error ? cause : new Error(String(cause))
  }

  async function refresh(): Promise<void> {
    const expected = epoch
    try {
      const next = await loadWorkspacePreferences(scope.value)
      if (epoch !== expected) return
      receive(next)
      ready.value = true
      error.value = null
    } catch (cause) {
      if (epoch === expected) report(cause)
    }
  }

  async function save(operation: (userScope: string) => Promise<UserWorkspacePreferences>): Promise<void> {
    const expected = epoch
    try {
      const next = await operation(scope.value)
      if (epoch === expected) {
        receive(next)
        error.value = null
      }
    } catch (cause) {
      if (epoch === expected) report(cause)
      throw cause
    }
  }

  function subscribe(): void {
    stop()
    stop = watchWorkspacePreferences(scope.value, receive)
    void refresh()
  }

  watch(scope, () => {
    epoch += 1
    ready.value = false
    error.value = null
    preferences.value = defaultWorkspacePreferences(scope.value)
    subscribe()
  }, { flush: 'sync' })
  onMounted(subscribe)
  onUnmounted(() => { epoch += 1; stop() })

  return {
    preferences, ready, error, scope, recommendations, refresh,
    update: (patch: PreferenceUpdate) => save(userScope => updateWorkspacePreferences(userScope, patch)),
    recordUse: (workflowId: string) => save(userScope => recordWorkflowUse(userScope, workflowId))
  }
}
