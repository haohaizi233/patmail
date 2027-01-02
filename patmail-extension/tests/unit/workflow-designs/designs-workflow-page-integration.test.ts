// Real mounted WorkflowPage.vue integration tests for Phase 14.7 Personal Workflow Designs.
// Uses real WorkflowCapabilityEditor.vue, DesignSaveReviewModal.vue, PersonalDesignsPanel.vue,
// and fake-indexeddb. Covers T01, T04, T06, T13, T19, T20, T21, and T24.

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
} from '../../../src/knowledge-ocean/explorer-gate'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'
import { TELEMETRY_SCOPE_EPOCH_STORAGE_KEY } from '../../../src/telemetry/contracts/storage-keys'
import { DESIGN_DB_NAME, STORE_HEADS, STORE_RECEIPTS, STORE_VERSIONS } from '../../../src/workflow/designs/indexed-db'

const ORDINARY_SENTINEL = 'ORDINARY_DIRTY_DRAFT_147'
const DESIGN_TITLE_SENTINEL = 'DESIGN_TITLE_147_SAVE'
const TEMP_SENTINEL = 'TEMP_ONLY_147_SENTINEL'

const { recoveryPutSpy, saveCatalogSpy, runPlanSpy } = vi.hoisted(() => ({
  recoveryPutSpy: vi.fn<(slot: string, scope: string, payload: unknown) => Promise<void>>(() =>
    Promise.resolve(),
  ),
  saveCatalogSpy: vi.fn<(catalog: WorkflowCatalog) => Promise<WorkflowCatalog>>(c => Promise.resolve(c)),
  runPlanSpy: vi.fn(),
}))

const mockOperatorId = ref('op-A')
const mockConnectionVersion = ref(1)
const mockAccountEpoch = ref(1)
const mockSessionStatus = ref<'authenticated' | 'unauthenticated'>('authenticated')
const mockStorageListeners: Array<(changes: Record<string, unknown>, area: string) => void> = []

const ordinaryDraft: WorkflowDefinition = {
  id: 'ordinary-flow-147',
  label: ORDINARY_SENTINEL,
  summary: '普通未保存草稿',
  steps: [{ id: 'ord-step-1', title: '普通步骤', detail: '说明', params: [] }],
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
      workflowViews: { 'ordinary-flow-147': 'steps' },
      selectedSteps: { 'ordinary-flow-147': 'ord-step-1' },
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
    props: { active: Boolean, handoffBusy: Boolean, handoffSubmitError: String, designLocateTarget: Object },
    emits: [
      'back',
      'clear-design-locate',
      'request-handoff',
      'review-context-change',
      'clear-handoff-error',
      'scope-invalidated',
      'handoff-gate-disabled',
    ],
    setup(_props, { emit }) {
      const cat = buildCapabilityCatalog({ capabilities: CAPABILITY_DEFINITIONS })
      let seq = 0
      const openTemp = () => {
        seq += 1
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
                declaredOutputItemFields: { records: ['status'] },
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
          { scopeToken: `scope-147-${seq}`, sourceRevision: seq, graphContentId: 'g-147' },
        )
        emit('review-context-change', {
          active: true,
          scopeToken: `scope-147-${seq}`,
          sourceRevision: seq,
          graphContentId: 'g-147',
          catalogSignature: review.proposal.catalogSignature,
          rulesVersion: review.proposal.rulesVersion,
          contentDigest: review.proposal.contentDigest,
        })
        emit('request-handoff', {
          proposal: review.proposal,
          humanConfirmed: true,
        })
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

let testFactory: IDBFactory

async function countStoreRows(factory: IDBFactory, storeName: string): Promise<number> {
  if (typeof factory.databases === 'function') {
    const dbsPromise = factory.databases()
    await vi.advanceTimersByTimeAsync(10)
    const dbs = await dbsPromise
    if (!dbs.some(d => d.name === DESIGN_DB_NAME)) return 0
  }
  const promise = new Promise<number>((resolve, reject) => {
    const req = factory.open(DESIGN_DB_NAME)
    req.onerror = () => reject(req.error ?? new Error('open failed'))
    req.onsuccess = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(storeName)) {
        db.close()
        resolve(0)
        return
      }
      const tx = db.transaction(storeName, 'readonly')
      const countReq = tx.objectStore(storeName).count()
      countReq.onsuccess = () => {
        const val = countReq.result
        db.close()
        resolve(val)
      }
      countReq.onerror = () => {
        db.close()
        reject(countReq.error ?? new Error('count failed'))
      }
    }
  })
  await vi.advanceTimersByTimeAsync(20)
  return promise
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
  testFactory = new IDBFactory()
  ;(globalThis as { indexedDB?: IDBFactory }).indexedDB = testFactory
  recoveryPutSpy.mockClear()
  saveCatalogSpy.mockClear()
  runPlanSpy.mockClear()
  mockOperatorId.value = 'op-A'
  mockConnectionVersion.value = 1
  mockAccountEpoch.value = 1
  mockSessionStatus.value = 'authenticated'
  mockStorageListeners.length = 0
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
  setKnowledgeOceanDesignsEnabled(true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function mountWorkflowPage(routeRef = ref('/workflow')) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(WorkflowPage)
  app.directive('hint', {})
  app.provide('activeRoute', routeRef)
  app.mount(host)
  return {
    host,
    unmount: () => {
      app.unmount()
      host.remove()
    },
  }
}

describe('Phase 14.7 real mounted WorkflowPage.vue integration', () => {
  it('T01, T04, T06, T19, T20, T21, T24: cancel writes 0 rows, ThemeSelect type switch blocks/restores, title edit resets confirmation, recovery isolates ordinary draft, rollback keeps v1', async () => {
    const routeRef = ref('/workflow')
    const { host, unmount } = mountWorkflowPage(routeRef)
    try {
      await flushAsync(8)

      // Enter Knowledge Ocean -> open temporary handoff session
      const exploreBtn = host.querySelector<HTMLButtonElement>('[data-testid="workflow-ocean-explore-btn"]')
      expect(exploreBtn).toBeTruthy()
      exploreBtn!.click()
      await flushAsync(6)

      const openHandoffBtn = await waitForEl<HTMLButtonElement>(host, '[data-testid="stub-open-handoff"]')
      openHandoffBtn.click()
      await flushAsync(6)

      // T01: edit title, open Save Review modal, then cancel -> 0 rows persisted
      const tempTitleInput = host.querySelector<HTMLInputElement>('[data-testid="workflow-handoff-title-input"]')
      expect(tempTitleInput).toBeTruthy()
      tempTitleInput!.value = TEMP_SENTINEL
      tempTitleInput!.dispatchEvent(new Event('input'))
      await flushAsync(4)

      const saveDesignBtn = host.querySelector<HTMLButtonElement>('[data-testid="workflow-handoff-save-design"]')
      expect(saveDesignBtn).toBeTruthy()
      saveDesignBtn!.click()
      await flushAsync(4)
      expect(host.querySelector('[data-testid="design-save-review-modal"]')).toBeTruthy()

      const cancelBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-save-cancel"]')
      cancelBtn!.click()
      await flushAsync(4)
      expect(await countStoreRows(testFactory, STORE_HEADS)).toBe(0)
      expect(await countStoreRows(testFactory, STORE_VERSIONS)).toBe(0)
      expect(await countStoreRows(testFactory, STORE_RECEIPTS)).toBe(0)

      // T04: switch input type via real ThemeSelect string -> integer -> blocks save
      const typeCombo = host.querySelector<HTMLButtonElement>('.wfc-cap-input-row [role="combobox"]')
      expect(typeCombo).toBeTruthy()
      typeCombo!.click()
      await flushAsync(3)
      const intOpt = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        el => el.textContent?.trim() === '整数',
      )
      expect(intOpt).toBeTruthy()
      intOpt!.click()
      await flushAsync(4)

      host.querySelector<HTMLButtonElement>('[data-testid="workflow-handoff-save-design"]')!.click()
      await flushAsync(4)
      expect(host.querySelector('[data-testid="design-save-blockers"]')).toBeTruthy()
      const confirmBtnBlocked = host.querySelector<HTMLButtonElement>('[data-testid="design-save-confirm-btn"]')
      expect(confirmBtnBlocked?.disabled).toBe(true)
      host.querySelector<HTMLButtonElement>('[data-testid="design-save-cancel"]')!.click()
      await flushAsync(4)

      // Switch back to 文本 (string)
      typeCombo!.click()
      await flushAsync(3)
      const strOpt = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        el => el.textContent?.trim() === '文本',
      )
      expect(strOpt).toBeTruthy()
      strOpt!.click()
      await flushAsync(4)

      // T06: open Save Review, check confirmation box, edit title -> confirmation resets
      host.querySelector<HTMLButtonElement>('[data-testid="workflow-handoff-save-design"]')!.click()
      await flushAsync(4)
      const chk = host.querySelector<HTMLInputElement>('[data-testid="design-save-confirm-checkbox"]')!
      expect(chk.disabled).toBe(false)
      chk.checked = true
      chk.dispatchEvent(new Event('change'))
      await flushAsync(2)
      expect(chk.checked).toBe(true)

      const modalTitle = host.querySelector<HTMLInputElement>('[data-testid="design-save-title-input"]')!
      modalTitle.value = DESIGN_TITLE_SENTINEL
      modalTitle.dispatchEvent(new Event('input'))
      await flushAsync(3)
      expect(host.querySelector<HTMLInputElement>('[data-testid="design-save-confirm-checkbox"]')!.checked).toBe(false)

      // Re-confirm & save v1
      const chk2 = host.querySelector<HTMLInputElement>('[data-testid="design-save-confirm-checkbox"]')!
      chk2.checked = true
      chk2.dispatchEvent(new Event('change'))
      await flushAsync(2)
      const confirmBtn = host.querySelector<HTMLButtonElement>('[data-testid="design-save-confirm-btn"]')!
      expect(confirmBtn.disabled, host.querySelector('[data-testid="design-save-error"]')?.textContent ?? host.textContent ?? '').toBe(false)
      confirmBtn.click()
      await waitForEl(host, '[data-testid="design-save-success"]').catch(e => {
        const errText = host.querySelector('[data-testid="design-save-error"]')?.textContent ?? ''
        throw new Error(`${String(e)} | modalError=${errText}`)
      })
      expect(await countStoreRows(testFactory, STORE_HEADS)).toBe(1)
      expect(await countStoreRows(testFactory, STORE_VERSIONS)).toBe(1)
      expect(await countStoreRows(testFactory, STORE_RECEIPTS)).toBe(1)

      // T19: advance timers (120ms / 500ms) + pagehide -> recovery.put NEVER contains temp/design sentinel
      vi.advanceTimersByTime(600)
      window.dispatchEvent(new Event('pagehide'))
      await flushAsync(4)
      const serializedRecovery = recoveryPutSpy.mock.calls.map(c => JSON.stringify(c[2]))
      for (const text of serializedRecovery) {
        expect(text).not.toContain(TEMP_SENTINEL)
        expect(text).not.toContain(DESIGN_TITLE_SENTINEL)
        expect(text).not.toContain('ko-temp-')
      }

      // T21: zero calls to saveWorkflowCatalog or runCompiledWorkflowPlan
      expect(saveCatalogSpy).not.toHaveBeenCalled()
      expect(runPlanSpy).not.toHaveBeenCalled()

      // T20 & T24: disable designs gate -> closes modal/hides tab; re-enable -> v1 still stored
      setKnowledgeOceanDesignsEnabled(false)
      await flushAsync(4)
      expect(host.querySelector('[data-testid="design-save-review-modal"]')).toBeNull()
      expect(host.querySelector('[data-nav-id="designs"]')).toBeNull()

      setKnowledgeOceanDesignsEnabled(true)
      await flushAsync(6)
      expect(host.querySelector('[data-nav-id="designs"]')).toBeTruthy()
      expect(await countStoreRows(testFactory, STORE_HEADS)).toBe(1)

      // Telemetry scope epoch change clears in-memory state cleanly
      mockStorage.set(TELEMETRY_SCOPE_EPOCH_STORAGE_KEY, 'epoch-2')
      for (const fn of mockStorageListeners) {
        fn({ [TELEMETRY_SCOPE_EPOCH_STORAGE_KEY]: { newValue: 'epoch-2' } }, 'local')
      }
      await flushAsync(4)
      expect(host.querySelector('[data-testid="workflow-design-editor"]')).toBeNull()
    } finally {
      unmount()
    }
  })

  it('T13: switching account from A to B hides A designs and keeps A designs intact on return', async () => {
    const { host, unmount } = mountWorkflowPage()
    try {
      await flushAsync(8)

      // Save v1 under op-A
      host.querySelector<HTMLButtonElement>('[data-testid="workflow-ocean-explore-btn"]')!.click()
      await flushAsync(6)
      const openHandoffBtn = await waitForEl<HTMLButtonElement>(host, '[data-testid="stub-open-handoff"]')
      openHandoffBtn.click()
      await flushAsync(6)
      host.querySelector<HTMLButtonElement>('[data-testid="workflow-handoff-save-design"]')!.click()
      await flushAsync(4)
      const modalTitle = host.querySelector<HTMLInputElement>('[data-testid="design-save-title-input"]')!
      modalTitle.value = '账号A专属设计'
      modalTitle.dispatchEvent(new Event('input'))
      await flushAsync(2)
      const chk = host.querySelector<HTMLInputElement>('[data-testid="design-save-confirm-checkbox"]')!
      chk.checked = true
      chk.dispatchEvent(new Event('change'))
      await flushAsync(2)
      host.querySelector<HTMLButtonElement>('[data-testid="design-save-confirm-btn"]')!.click()
      await waitForEl(host, '[data-testid="design-save-success"]')

      // Switch to op-B and inspect 我的设计 tab
      mockOperatorId.value = 'op-B'
      mockAccountEpoch.value += 1
      await flushAsync(8)
      const designsTab = host.querySelector<HTMLButtonElement>('[data-nav-id="designs"]')
      if (designsTab) {
        designsTab.click()
        await flushAsync(8)
      }
      expect(host.textContent).not.toContain('账号A专属设计')

      // Switch back to op-A -> design is still present
      mockOperatorId.value = 'op-A'
      mockAccountEpoch.value += 1
      await flushAsync(8)
      const designsTabA = host.querySelector<HTMLButtonElement>('[data-nav-id="designs"]')
      expect(designsTabA).toBeTruthy()
      designsTabA!.click()
      const cardA = await waitForEl(host, '[data-testid^="design-card-"]')
      expect(cardA.textContent).toContain('账号A专属设计')
    } finally {
      unmount()
    }
  })
})
