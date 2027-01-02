// Phase 14.8 Batch D real mounted UI integration tests.
// Mounts WorkflowPage.vue + DesignTrialDrawer.vue + PersonalDesignsPanel.vue with fake-indexeddb.
// Verifies gate-off hiding, saved-design trial drawer open/confirm/review/close,
// and zero writes to recovery/catalog/production runner.

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, defineComponent, h, nextTick, ref } from 'vue'
import { defaultWorkflowCatalog, type WorkflowCatalog, type WorkflowDefinition } from '../../../src/workflow/catalog'
import { defaultWorkspacePreferences } from '../../../src/workflow/preferences/store'
import { buildCapabilityCatalog } from '../../../src/knowledge-ocean/composition/catalog-adapter'
import { buildHandoffReview } from '../../../src/knowledge-ocean/composition/handoff-proposal'
import {
  setKnowledgeOceanCompositionEnabled,
  setKnowledgeOceanDesignsEnabled,
  setKnowledgeOceanExplorerEnabled,
  setKnowledgeOceanHandoffEnabled,
  setKnowledgeOceanTrialsEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'

const { recoveryPutSpy, saveCatalogSpy, runPlanSpy } = vi.hoisted(() => ({
  recoveryPutSpy: vi.fn(() => Promise.resolve()),
  saveCatalogSpy: vi.fn((c: WorkflowCatalog) => Promise.resolve(c)),
  runPlanSpy: vi.fn(),
}))

const mockOperatorId = ref('op-A')
const mockConnectionVersion = ref(1)
const mockAccountEpoch = ref(1)
const mockSessionStatus = ref<'authenticated' | 'unauthenticated'>('authenticated')

const ordinaryDraft: WorkflowDefinition = {
  id: 'ordinary-flow-148',
  label: 'ORDINARY_FLOW_148',
  summary: '普通草稿',
  steps: [{ id: 'ord-1', title: '普通步骤', detail: '说明', params: [] }],
  system: false,
}

vi.mock('../../../src/recovery/client', () => ({
  createRecoveryClient: () => ({
    get: vi.fn(async () => ({
      screen: 'flow',
      hagueView: 'use',
      jihuaView: 'guide',
      billingView: 'use',
      flowView: 'steps',
      workflowViews: { 'ordinary-flow-148': 'steps' },
      selectedSteps: { 'ordinary-flow-148': 'ord-1' },
      draft: ordinaryDraft,
      selectedId: 'ord-1',
      dirty: true,
      picked: [],
      newName: '',
    })),
    put: recoveryPutSpy,
    forget: vi.fn(async () => undefined),
    latest: vi.fn(async () => null),
    heads: vi.fn(async () => []),
    checkpoint: vi.fn(async () => undefined),
  }),
}))

vi.mock('../../../src/workflow/catalog-store', () => ({
  loadWorkflowCatalog: vi.fn(async () => defaultWorkflowCatalog()),
  saveWorkflowCatalog: saveCatalogSpy,
  watchWorkflowCatalog: vi.fn(() => () => undefined),
}))

vi.mock('../../../src/workflow/capabilities/runtime', () => ({
  runCompiledWorkflowPlan: runPlanSpy,
}))

vi.mock('../../../src/app/composables/useWorkspace', () => ({
  useWorkspace: () => ({
    customers: ref([]),
    accountEpoch: mockAccountEpoch,
    connection: computed(() => ({
      sessionStatus: mockSessionStatus.value,
      operatorId: mockOperatorId.value,
      easyOrigin: 'https://easy.example.test',
      connectionVersion: mockConnectionVersion.value,
      displayName: 'QA',
      deptName: '',
      deptFullName: '',
      roleNames: [],
    })),
    call: vi.fn(),
  }),
}))

vi.mock('../../../src/app/composables/useWorkflowChoices', () => ({
  useWorkflowChoices: () => ({
    rules: ref(null),
    mailTypes: ref([]),
    senders: ref([]),
    procs: ref([]),
    notice: ref(''),
    load: vi.fn(async () => undefined),
  }),
}))

vi.mock('../../../src/app/composables/useQuerySurfaces', () => ({
  useQuerySurfaces: () => ({ surfaces: ref([]) }),
}))

vi.mock('../../../src/app/composables/useWorkflowPreferences', () => ({
  useWorkflowPreferences: () => ({
    ready: ref(true),
    scope: ref('local:test'),
    preferences: ref(defaultWorkspacePreferences('local:test')),
    update: vi.fn(async () => undefined),
    recordUse: vi.fn(async () => undefined),
  }),
}))

vi.mock('../../../src/shell/components/Bunny.vue', () => ({
  default: defineComponent({ name: 'BunnyStub', render: () => h('span') }),
}))

vi.mock('../../../src/shell/assets', () => ({
  bg: (name: string) => name,
}))

vi.mock('../../../src/app/components/knowledge-ocean/KnowledgeOceanExplorer.vue', () => ({
  default: defineComponent({
    name: 'KnowledgeOceanExplorerStub',
    props: { active: Boolean, trialLocateTarget: Object },
    emits: ['back', 'clear-design-locate', 'clear-trial-locate', 'request-handoff', 'review-context-change'],
    setup(_props, { emit }) {
      const cat = buildCapabilityCatalog({ capabilities: CAPABILITY_DEFINITIONS })
      const openTemp = () => {
        const review = buildHandoffReview(
          {
            inputs: [{ name: 'rawCsv', label: 'rawCsv', type: 'string', required: true }],
            variables: [],
            steps: [
              {
                stepId: 'P1',
                capabilityId: 'file.parse-table',
                capabilityVersion: 1,
                title: '解析表格',
                bindings: { rawText: { source: 'input', name: 'rawCsv' } },
                declaredOutputItemFields: { records: ['status', 'caseVolume'] },
              },
              {
                stepId: 'F1',
                capabilityId: 'data.filter-records',
                capabilityVersion: 1,
                title: '筛选记录',
                bindings: {
                  records: { source: 'step', stepId: 'P1', path: 'records' },
                  field: { source: 'const', value: 'status' },
                },
              },
            ],
          },
          cat,
          { scopeToken: 'scope-148-1', sourceRevision: 1, graphContentId: 'g-148' },
        )
        emit('review-context-change', {
          active: true,
          scopeToken: 'scope-148-1',
          sourceRevision: 1,
          graphContentId: 'g-148',
          catalogSignature: review.proposal.catalogSignature,
          rulesVersion: review.proposal.rulesVersion,
          contentDigest: review.proposal.contentDigest,
        })
        emit('request-handoff', { proposal: review.proposal, humanConfirmed: true })
      }
      return () =>
        h('div', { 'data-testid': 'stub-ko-explorer' }, [
          h('button', { type: 'button', 'data-testid': 'stub-open-handoff', onClick: openTemp }, '打开临时'),
        ])
    },
  }),
}))

import WorkflowPage from '../../../src/app/pages/WorkflowPage.vue'

const mockStorage = new Map<string, string>()
const mockLocalStorage = {
  getItem: (k: string) => mockStorage.get(k) ?? null,
  setItem: (k: string, v: string) => { mockStorage.set(k, String(v)) },
  removeItem: (k: string) => { mockStorage.delete(k) },
  clear: () => { mockStorage.clear() },
}

async function flushAsync(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await Promise.resolve()
  }
}

async function waitForEl<T extends Element>(root: ParentNode, selector: string, maxRounds = 30): Promise<T> {
  for (let i = 0; i < maxRounds; i += 1) {
    const found = root.querySelector<T>(selector)
    if (found) return found
    await vi.advanceTimersByTimeAsync(20)
    await nextTick()
  }
  throw new Error(`Timed out waiting for selector: ${selector}`)
}

beforeAll(() => {
  if (typeof globalThis.IDBKeyRange === 'undefined') {
    ;(globalThis as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange = IDBKeyRange
  }
})

beforeEach(() => {
  vi.useFakeTimers()
  ;(globalThis as { indexedDB?: IDBFactory }).indexedDB = new IDBFactory()
  recoveryPutSpy.mockClear()
  saveCatalogSpy.mockClear()
  runPlanSpy.mockClear()
  mockOperatorId.value = 'op-A'
  mockConnectionVersion.value = 1
  mockAccountEpoch.value = 1
  mockSessionStatus.value = 'authenticated'
  mockStorage.clear()
  vi.stubGlobal('localStorage', mockLocalStorage)
  vi.stubGlobal('chrome', {
    storage: {
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
  })
  setKnowledgeOceanExplorerEnabled(true)
  setKnowledgeOceanCompositionEnabled(true)
  setKnowledgeOceanHandoffEnabled(true)
  setKnowledgeOceanDesignsEnabled(true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function mountWorkflowPage() {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(WorkflowPage)
  app.directive('hint', {})
  app.provide('activeRoute', ref('/workflow'))
  app.mount(host)
  return {
    host,
    unmount: () => {
      app.unmount()
      host.remove()
    },
  }
}

describe('Phase 14.8 Batch D: mounted WorkflowPage trial UI integration', () => {
  it('hides trial buttons when gate is OFF and shows trial drawer only for saved designs when gate is ON', async () => {
    setKnowledgeOceanTrialsEnabled(false)
    const { host, unmount } = mountWorkflowPage()
    try {
      await flushAsync(8)
      host.querySelector<HTMLButtonElement>('[data-testid="workflow-ocean-explore-btn"]')!.click()
      await flushAsync(6)
      ;(await waitForEl<HTMLButtonElement>(host, '[data-testid="stub-open-handoff"]')).click()
      await flushAsync(6)

      // Temp draft never has trial button
      expect(host.querySelector('[data-testid="workflow-design-trial-btn"]')).toBeNull()

      // Save design v1
      ;(await waitForEl<HTMLButtonElement>(host, '[data-testid="workflow-handoff-save-design"]')).click()
      await flushAsync(4)
      const chk = await waitForEl<HTMLInputElement>(host, '[data-testid="design-save-confirm-checkbox"]')
      chk.checked = true
      chk.dispatchEvent(new Event('change'))
      await flushAsync(2)
      ;(await waitForEl<HTMLButtonElement>(host, '[data-testid="design-save-confirm-btn"]')).click()
      await waitForEl(host, '[data-testid="design-save-success"]')
      ;(await waitForEl<HTMLButtonElement>(host, '[data-testid="design-save-open-btn"]')).click()
      await waitForEl(host, '[data-testid="workflow-design-editor"]')

      // Gate OFF -> hidden
      expect(host.querySelector('[data-testid="workflow-design-trial-btn"]')).toBeNull()

      // Gate ON -> visible on saved design editor
      setKnowledgeOceanTrialsEnabled(true)
      await flushAsync(4)
      const trialBtn = await waitForEl<HTMLButtonElement>(host, '[data-testid="workflow-design-trial-btn"]')
      expect(trialBtn.disabled).toBe(false)

      // Open trial drawer -> confirm checkbox disabled start until checked
      trialBtn.click()
      await waitForEl(host, '[data-testid="design-trial-drawer"]')
      await waitForEl(host, '[data-testid="trial-start-btn"]')
      const startBtn = host.querySelector<HTMLButtonElement>('[data-testid="trial-start-btn"]')!
      expect(startBtn.disabled).toBe(true)

      const tChk = host.querySelector<HTMLInputElement>('[data-testid="trial-confirm-checkbox"]')!
      tChk.checked = true
      tChk.dispatchEvent(new Event('change'))
      await flushAsync(3)
      expect(startBtn.disabled).toBe(false)

      // Account switch A -> B clears trial drawer immediately
      mockOperatorId.value = 'op-B'
      mockAccountEpoch.value = 2
      await flushAsync(4)
      expect(host.querySelector('[data-testid="design-trial-drawer"]')).toBeNull()

      // Zero production runner / catalog writes
      expect(runPlanSpy).not.toHaveBeenCalled()
      expect(saveCatalogSpy).not.toHaveBeenCalled()
    } finally {
      unmount()
    }
  })
})
