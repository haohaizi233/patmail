import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  defaultTemplateStoreState,
  deleteWorkspaceTemplate,
  loadWorkspaceTemplates,
  upsertWorkspaceTemplate,
  watchWorkspaceTemplates,
} from '../../workflow/templates/store'
import { buildBuiltinTemplates } from '../../workflow/templates/registry'
import type { TemplateStoreState, WorkspaceTemplate } from '../../workflow/templates/types'
import type { WorkflowRegistry } from '../../workflow/registry/types'

export function useWorkspaceTemplates(scopeRef: () => string, registryRef: () => WorkflowRegistry) {
  const scope = computed(() => scopeRef())
  const state = ref<TemplateStoreState>(defaultTemplateStoreState(scope.value))
  const ready = ref(false)
  const error = ref<Error | null>(null)
  let stop = () => {}
  let epoch = 0

  const builtinTemplates = computed(() => buildBuiltinTemplates(registryRef()))
  const allTemplates = computed<WorkspaceTemplate[]>(() => [...builtinTemplates.value, ...state.value.templates])

  function receive(next: TemplateStoreState): void {
    if (next.userScope === scope.value && next.revision >= state.value.revision) {
      state.value = next
    }
  }

  async function refresh(): Promise<void> {
    const expected = epoch
    try {
      const loaded = await loadWorkspaceTemplates(scope.value)
      if (epoch !== expected) return
      receive(loaded)
      ready.value = true
      error.value = null
    } catch (cause) {
      if (epoch === expected) error.value = cause instanceof Error ? cause : new Error(String(cause))
    }
  }

  function subscribe(): void {
    stop()
    stop = watchWorkspaceTemplates(scope.value, receive)
    void refresh()
  }

  watch(scope, () => {
    epoch += 1
    ready.value = false
    error.value = null
    state.value = defaultTemplateStoreState(scope.value)
    subscribe()
  }, { flush: 'sync' })

  onMounted(subscribe)
  onUnmounted(() => {
    epoch += 1
    stop()
  })

  return {
    scope,
    state,
    ready,
    error,
    builtinTemplates,
    customTemplates: computed(() => state.value.templates),
    allTemplates,
    refresh,
    saveTemplate: async (template: WorkspaceTemplate) => {
      const next = await upsertWorkspaceTemplate(scope.value, template)
      receive(next)
      return next
    },
    removeTemplate: async (id: string) => {
      const next = await deleteWorkspaceTemplate(scope.value, id)
      receive(next)
      return next
    },
  }
}
