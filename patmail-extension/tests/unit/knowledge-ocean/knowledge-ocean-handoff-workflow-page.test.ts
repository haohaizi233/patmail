// Real mounted WorkflowPage.vue integration test for Phase 14.6-R2 (R2-07 & R2-08).
// Verifies production debounce/flush/pagehide/unmount timers, ordinary draft preservation,
// catalog hot-reload interleaving, Escape non-discard, dirty exit confirm, immediate revocation
// on same-tab gate disable / cross-tab storage / chrome.storage epoch / operator switch A->B->A /
// route leave, and full write-call payload auditing with positive & negative controls.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, defineComponent, h, nextTick, ref } from 'vue'
import type { WorkflowCatalog, WorkflowDefinition } from '../../../src/workflow/catalog'
import { defaultWorkflowCatalog } from '../../../src/workflow/catalog'
import { defaultWorkspacePreferences } from '../../../src/workflow/preferences/store'
import { buildCapabilityCatalog } from '../../../src/knowledge-ocean/composition/catalog-adapter'
import { buildHandoffReview } from '../../../src/knowledge-ocean/composition/handoff-proposal'
import {
  setKnowledgeOceanCompositionEnabled,
  setKnowledgeOceanExplorerEnabled,
  setKnowledgeOceanHandoffEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'

const ORDINARY_SENTINEL = 'ORDINARY_DRAFT_REAL_MOUNT_R2'
const TEMP_TITLE_SENTINEL = 'TEMP_TITLE_REAL_MOUNT_R2'
const TEMP_FIELD_SENTINEL = 'TEMP_FIELD_REAL_MOUNT_R2'

const { recoveryPutSpy, saveCatalogSpy, runPlanSpy, hoistedRef } = vi.hoisted(() => ({
  recoveryPutSpy: vi.fn<(slot: string, scope: string, payload: unknown) => Promise<void>>(() =>
    Promise.resolve(),
  ),
  saveCatalogSpy: vi.fn<(catalog: WorkflowCatalog) => Promise<WorkflowCatalog>>(c => Promise.resolve(c)),
  runPlanSpy: vi.fn(),
  hoistedRef: {
    operatorId: { value: 'op-A' },
    catalogWatchCallback: null as ((next: WorkflowCatalog) => void) | null,
  },
}))
const mockOperatorId = ref('op-A')
const mockStorageListeners: Array<(changes: Record<string, unknown>, area: string) => void> = []

const ordinaryDraft: WorkflowDefinition = {
  id: 'ordinary-mounted-1',
  label: ORDINARY_SENTINEL,
  summary: '真实挂载普通草稿',
  steps: [
    {
      id: 'ord-step-1',
      title: '普通步骤',
      detail: '普通步骤说明',
      params: [],
    },
  ],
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
      workflowViews: { 'ordinary-mounted-1': 'steps' },
      selectedSteps: { 'ordinary-mounted-1': 'ord-step-1' },
      draft: ordinaryDraft,
      selectedId: 'ord-step-1',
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
  watchWorkflowCatalog: vi.fn((cb: (next: WorkflowCatalog) => void) => {
    hoistedRef.catalogWatchCallback = cb
    return () => {
      hoistedRef.catalogWatchCallback = null
    }
  }),
}))

vi.mock('../../../src/workflow/capabilities/runtime', () => ({
  runCompiledWorkflowPlan: runPlanSpy,
}))

vi.mock('../../../src/app/composables/useWorkspace', () => ({
  useWorkspace: () => ({
    customers: ref([]),
    connection: computed(() => ({
      sessionStatus: 'authenticated',
      operatorId: mockOperatorId.value,
      easyOrigin: 'https://easy.example.test',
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
  useQuerySurfaces: () => ({
    surfaces: ref([]),
  }),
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
  default: defineComponent({
    name: 'BunnyStub',
    render: () => h('span'),
  }),
}))

vi.mock('../../../src/shell/assets', () => ({
  bg: (name: string) => name,
}))

vi.mock('../../../src/app/components/knowledge-ocean/KnowledgeOceanExplorer.vue', () => ({
  default: defineComponent({
    name: 'KnowledgeOceanExplorerStub',
    props: { active: Boolean, handoffBusy: Boolean, handoffSubmitError: String },
    emits: ['back', 'request-handoff', 'review-context-change', 'clear-handoff-error', 'scope-invalidated', 'handoff-gate-disabled'],
    setup(_props, { emit }) {
      const cat = buildCapabilityCatalog({ capabilities: CAPABILITY_DEFINITIONS })
      const buildReview = (scopeToken: string, rev: number) =>
        buildHandoffReview(
          {
            inputs: [{ name: 'rawCsv', label: 'rawCsv', type: 'string', required: true }],
            variables: [],
            steps: [
              {
                stepId: 'P1',
                capabilityId: 'file.parse-table',
                capabilityVersion: 1,
                title: '解析1',
                bindings: { rawText: { source: 'input', name: 'rawCsv' } },
              },
              {
                stepId: 'F1',
                capabilityId: 'data.filter-records',
                capabilityVersion: 1,
                title: '过滤1',
                bindings: {
                  records: { source: 'step', stepId: 'P1', path: 'records' },
                  field: { source: 'const', value: 'status' },
                },
              },
            ],
          },
          cat,
          { scopeToken, sourceRevision: rev, graphContentId: 'g-mount' },
        )
      let seq = 0
      const openTemp = () => {
        seq += 1
        const review = buildReview(`mount-scope-${seq}`, seq)
        emit('review-context-change', {
          active: true,
          scopeToken: `mount-scope-${seq}`,
          sourceRevision: seq,
          graphContentId: 'g-mount',
          catalogSignature: review.proposal.catalogSignature,
          rulesVersion: review.proposal.rulesVersion,
          contentDigest: review.proposal.contentDigest,
        })
        emit('request-handoff', {
          proposal: review.proposal,
          humanConfirmed: true,
        })
      }
      const openWithStaleTicket = () => {
        const review = buildReview('stale-scope', 99)
        emit('request-handoff', {
          proposal: review.proposal,
          humanConfirmed: true,
        })
      }
      return () =>
        h('div', { 'data-testid': 'stub-ko-explorer' }, [
          h('button', { type: 'button', 'data-testid': 'stub-open-handoff', onClick: openTemp }, '打开临时'),
          h('button', { type: 'button', 'data-testid': 'stub-open-stale', onClick: openWithStaleTicket }, '过期提交'),
        ])
    },
  }),
}))

import WorkflowPage from '../../../src/app/pages/WorkflowPage.vue'

function auditPayloads(payloads: readonly unknown[], forbidden: readonly string[]): string[] {
  const hits: string[] = []
  payloads.forEach((p, idx) => {
    const text = JSON.stringify(p)
    for (const needle of forbidden) {
      if (text.includes(needle)) hits.push(`put[${idx}]:${needle}`)
    }
  })
  return hits
}

const mockStorage = new Map<string, string>()
const mockLocalStorage = {
  getItem: (k: string) => mockStorage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    mockStorage.set(k, String(v))
  },
  removeItem: (k: string) => {
    mockStorage.delete(k)
  },
  clear: () => {
    mockStorage.clear()
  },
}

beforeEach(() => {
  vi.useFakeTimers()
  recoveryPutSpy.mockClear()
  saveCatalogSpy.mockClear()
  runPlanSpy.mockClear()
  mockOperatorId.value = 'op-A'
  mockStorageListeners.length = 0
  hoistedRef.catalogWatchCallback = null
  mockStorage.clear()
  vi.stubGlobal('localStorage', mockLocalStorage)
  vi.stubGlobal('chrome', {
    storage: {
      onChanged: {
        addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => {
          mockStorageListeners.push(fn)
        },
        removeListener: (fn: (changes: Record<string, unknown>, area: string) => void) => {
          const i = mockStorageListeners.indexOf(fn)
          if (i >= 0) mockStorageListeners.splice(i, 1)
        },
      },
    },
  })
  setKnowledgeOceanExplorerEnabled(true)
  setKnowledgeOceanCompositionEnabled(true)
  setKnowledgeOceanHandoffEnabled(true)
})

afterEach(() => {
  vi.useRealTimers()
  mockStorage.clear()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('Phase 14.6-R2 real mounted WorkflowPage.vue isolation & lifecycle', () => {
  it('isolates ordinary dirty draft across real 120ms/500ms timers, catalog reload, pagehide, Escape, revocations, and unmount', async () => {
    const activeRoute = ref('/workflow')
    const host = document.createElement('div')
    document.body.append(host)

    const app = createApp(WorkflowPage)
    app.provide('activeRoute', activeRoute)
    app.directive('hint', {})
    app.mount(host)

    try {
      await flushMicrotasks()
      // Positive hydration check: ordinary draft rendered (label is inside input.value)
      const draftLabelInput = host.querySelector<HTMLInputElement>('.flow-head-fields input')
      expect(draftLabelInput?.value).toBe(ORDINARY_SENTINEL)
      expect(host.textContent).toContain('还有没保存的修改。')

      // Enter Knowledge Ocean screen via WorkflowCenter explore trigger
      const enterBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(btn =>
        /探索知识海洋|知识海洋探索/.test(btn.textContent ?? ''),
      )
      expect(enterBtn).toBeTruthy()
      enterBtn!.click()
      await flushMicrotasks()

      // Wait 120ms debounce + 500ms so real persistTimer fires while on explore screen
      vi.advanceTimersByTime(120)
      await flushMicrotasks()
      vi.advanceTimersByTime(380)
      await flushMicrotasks()

      // Open real handoffSession via stub explorer
      host.querySelector<HTMLButtonElement>('[data-testid="stub-open-handoff"]')!.click()
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeTruthy()

      // Trigger catalog hot-reload callback while temporary session is open
      expect(hoistedRef.catalogWatchCallback).toBeTypeOf('function')
      hoistedRef.catalogWatchCallback!(defaultWorkflowCatalog())
      await flushMicrotasks()

      // Mutate temporary draft title -> dirty=true
      const titleInput = host.querySelector<HTMLInputElement>('[data-testid="workflow-handoff-title-input"]')!
      titleInput.value = TEMP_TITLE_SENTINEL
      titleInput.dispatchEvent(new Event('input'))
      await flushMicrotasks()

      // Mutate filter field sentinel on step-2
      host.querySelector<HTMLButtonElement>('[data-testid="workflow-handoff-step-step-2"]')?.click()
      await flushMicrotasks()
      const fieldInput = host.querySelector<HTMLInputElement>('[data-testid="wfc-param-const-field"]')
      if (fieldInput) {
        fieldInput.value = TEMP_FIELD_SENTINEL
        fieldInput.dispatchEvent(new Event('input'))
        await flushMicrotasks()
      }

      // Press Escape while dirty -> MUST NOT discard temp editor
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeTruthy()
      expect(titleInput.value).toBe(TEMP_TITLE_SENTINEL)

      // Click back -> exit confirm opens; Escape closes ONLY confirm, keeping temp editor
      host.querySelector<HTMLButtonElement>('[data-testid="workflow-handoff-back"]')!.click()
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-exit-confirm"]')).toBeTruthy()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-exit-confirm"]')).toBeNull()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeTruthy()

      // Re-open exit confirm, then dispatch pagehide
      host.querySelector<HTMLButtonElement>('[data-testid="workflow-handoff-back"]')!.click()
      await flushMicrotasks()
      window.dispatchEvent(new Event('pagehide'))
      await flushMicrotasks()

      // 1. Same-tab handoff gate disable MUST wipe temp session immediately even while dirty + exit-confirm open
      setKnowledgeOceanHandoffEnabled(false)
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeNull()

      // 2. Re-enable & re-open, verify chrome.storage.onChanged epoch wipe
      setKnowledgeOceanHandoffEnabled(true)
      await flushMicrotasks()
      host.querySelector<HTMLButtonElement>('[data-testid="stub-open-handoff"]')!.click()
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeTruthy()
      mockStorageListeners.forEach(fn => fn({ patmail_telemetry_scope_epoch_v1: { newValue: 999 } }, 'local'))
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeNull()

      // 3. Re-open & verify workspaceOperatorId A -> B -> A wipes temp session and stale ticket cannot reopen
      host.querySelector<HTMLButtonElement>('[data-testid="stub-open-handoff"]')!.click()
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeTruthy()
      mockOperatorId.value = 'op-B'
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeNull()
      mockOperatorId.value = 'op-A'
      await flushMicrotasks()
      host.querySelector<HTMLButtonElement>('[data-testid="stub-open-stale"]')!.click()
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeNull()

      // 4. Re-open & verify activeRoute leaving /workflow wipes temp session immediately
      host.querySelector<HTMLButtonElement>('[data-testid="stub-open-handoff"]')!.click()
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeTruthy()
      activeRoute.value = '/limits'
      await flushMicrotasks()
      expect(host.querySelector('[data-testid="workflow-handoff-editor"]')).toBeNull()
    } finally {
      app.unmount()
      host.remove()
    }

    // Positive control: ordinary draft WAS persisted via recovery.put
    expect(recoveryPutSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(saveCatalogSpy).not.toHaveBeenCalled()
    expect(runPlanSpy).not.toHaveBeenCalled()

    const allPayloads = recoveryPutSpy.mock.calls.map(c => c[2])
    expect(allPayloads.some(p => JSON.stringify(p).includes(ORDINARY_SENTINEL))).toBe(true)

    // Zero temp sentinels in ANY recovery.put call payload
    const leaks = auditPayloads(allPayloads, [
      TEMP_TITLE_SENTINEL,
      TEMP_FIELD_SENTINEL,
      'ko-temp-',
    ])
    expect(leaks).toEqual([])

    // Negative control: poisoned payload MUST be caught by the exact same auditor
    expect(auditPayloads([{ draft: { id: 'ko-temp-poison' } }], ['ko-temp-'])).toEqual([
      'put[0]:ko-temp-',
    ])
  })
})
