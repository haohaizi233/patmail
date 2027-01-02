// Phase 14.8-R R07 regression tests: active trial graph locate ownership & scope cleanup.
// Actually enters trial-locate state in mounted WorkflowPage, verifies editor hides and
// locate banner activates, then asserts non-empty A -> B switch, connectionVersion bump,
// route change, and gate disable each immediately clear the ACTIVE trialLocateTarget.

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
import { TRIAL_PROTOCOL_VERSION } from '../../../src/workflow/trials/contracts'
import { executeTrialStepPure } from '../../../src/workflow/trials/sandbox-engine'

const mockOperatorId = ref('op-A')
const mockConnectionVersion = ref(1)
const mockAccountEpoch = ref(1)
const mockSessionStatus = ref<'authenticated' | 'unauthenticated'>('authenticated')

const ordinaryDraft: WorkflowDefinition = {
  id: 'ordinary-flow-148r',
  label: 'ORDINARY_FLOW_148R',
  summary: '普通草稿',
  steps: [{ id: 'ord-1', title: '普通步骤', detail: '说明', params: [] }],
  system: false,
}

vi.mock('../../../src/app/workflow-trials/sandbox-host', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/app/workflow-trials/sandbox-host')>()
  return {
    ...actual,
    createIframeSandboxTransport: ({ runId, channelNonce }: { runId: string; channelNonce: string }) => {
      let seq = 0
      let destroyed = false
      return {
        ready: async () => undefined,
        async executeStep(req: import('../../../src/app/workflow-trials/sandbox-host').TrialSandboxStepRequest) {
          seq += 1
          const exec = executeTrialStepPure({
            capabilityId: req.capabilityId,
            capabilityVersion: req.capabilityVersion,
            mode: req.mode,
            params: req.params,
            ...(req.fixtureId ? { fixtureId: req.fixtureId } : {}),
          })
          if (!exec.ok) {
            return {
              protocolVersion: TRIAL_PROTOCOL_VERSION,
              type: 'sandbox:step-result' as const,
              channelNonce,
              runId,
              seq,
              stepId: req.stepId,
              status: 'failed' as const,
              durationMs: 1,
              errorCode: exec.code,
              errorMessage: exec.message,
            }
          }
          return {
            protocolVersion: TRIAL_PROTOCOL_VERSION,
            type: 'sandbox:step-result' as const,
            channelNonce,
            runId,
            seq,
            stepId: req.stepId,
            status: 'succeeded' as const,
            durationMs: 1,
            output: exec.value,
          }
        },
        cancel: () => {
          destroyed = true
        },
        destroy: () => {
          destroyed = true
        },
        isDestroyed: () => destroyed,
      }
    },
  }
})

vi.mock('../../../src/recovery/client', () => ({
  createRecoveryClient: () => ({
    get: vi.fn(async () => ({
      screen: 'flow',
      hagueView: 'use',
      jihuaView: 'guide',
      billingView: 'use',
      flowView: 'steps',
      workflowViews: { 'ordinary-flow-148r': 'steps' },
      selectedSteps: { 'ordinary-flow-148r': 'ord-1' },
      draft: ordinaryDraft,
      selectedId: 'ord-1',
      dirty: true,
      picked: [],
      newName: '',
    })),
    put: vi.fn(async () => undefined),
    forget: vi.fn(async () => undefined),
    latest: vi.fn(async () => null),
    heads: vi.fn(async () => []),
    checkpoint: vi.fn(async () => undefined),
  }),
}))

vi.mock('../../../src/workflow/catalog-store', () => ({
  loadWorkflowCatalog: vi.fn(async () => defaultWorkflowCatalog()),
  saveWorkflowCatalog: vi.fn((c: WorkflowCatalog) => Promise.resolve(c)),
  watchWorkflowCatalog: vi.fn(() => () => undefined),
}))

vi.mock('../../../src/workflow/capabilities/runtime', () => ({
  runCompiledWorkflowPlan: vi.fn(),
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
    setup(props, { emit }) {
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
              },
            ],
          },
          cat,
          { scopeToken: 'scope-148r-1', sourceRevision: 1, graphContentId: 'g-148r' },
        )
        emit('review-context-change', {
          active: true,
          scopeToken: 'scope-148r-1',
          sourceRevision: 1,
          graphContentId: 'g-148r',
          catalogSignature: review.proposal.catalogSignature,
          rulesVersion: review.proposal.rulesVersion,
          contentDigest: review.proposal.contentDigest,
        })
        emit('request-handoff', { proposal: review.proposal, humanConfirmed: true })
      }
      return () =>
        h('div', { 'data-testid': 'stub-ko-explorer' }, [
          h('button', { type: 'button', 'data-testid': 'stub-open-handoff', onClick: openTemp }, '打开临时'),
          props.trialLocateTarget
            ? h(
                'div',
                { 'data-testid': 'stub-trial-locate-active' },
                String((props.trialLocateTarget as { label?: string }).label ?? ''),
              )
            : null,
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

async function flushAsync(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await vi.advanceTimersByTimeAsync(0)
    await nextTick()
    await Promise.resolve()
  }
}

async function waitForEl<T extends Element>(root: ParentNode, selector: string, maxRounds = 40): Promise<T> {
  for (let i = 0; i < maxRounds; i += 1) {
    const found = root.querySelector<T>(selector)
    if (found) return found
    await vi.advanceTimersByTimeAsync(20)
    await nextTick()
  }
  throw new Error(`Timed out waiting for selector: ${selector}`)
}

async function saveAndRunToLocate(host: HTMLElement): Promise<void> {
  host.querySelector<HTMLButtonElement>('[data-testid="workflow-ocean-explore-btn"]')!.click()
  await flushAsync(6)
  ;(await waitForEl<HTMLButtonElement>(host, '[data-testid="stub-open-handoff"]')).click()
  await flushAsync(6)

  ;(await waitForEl<HTMLButtonElement>(host, '[data-testid="workflow-handoff-save-design"]')).click()
  await flushAsync(4)
  const saveChk = await waitForEl<HTMLInputElement>(host, '[data-testid="design-save-confirm-checkbox"]')
  saveChk.checked = true
  saveChk.dispatchEvent(new Event('change'))
  await flushAsync(2)
  ;(await waitForEl<HTMLButtonElement>(host, '[data-testid="design-save-confirm-btn"]')).click()
  await waitForEl(host, '[data-testid="design-save-success"]')
  ;(await waitForEl<HTMLButtonElement>(host, '[data-testid="design-save-open-btn"]')).click()
  await waitForEl(host, '[data-testid="workflow-design-editor"]')

  const trialBtn = await waitForEl<HTMLButtonElement>(host, '[data-testid="workflow-design-trial-btn"]')
  trialBtn.click()
  await waitForEl(host, '[data-testid="design-trial-drawer"]')
  const tChk = await waitForEl<HTMLInputElement>(host, '[data-testid="trial-confirm-checkbox"]')
  tChk.checked = true
  tChk.dispatchEvent(new Event('change'))
  await flushAsync(3)
  const startBtn = await waitForEl<HTMLButtonElement>(host, '[data-testid="trial-start-btn"]')
  expect(startBtn.disabled).toBe(false)
  startBtn.click()

  await waitForEl(host, '[data-testid="trial-status-bar"] [data-status="succeeded"]')
  const locateBtn = await waitForEl<HTMLButtonElement>(host, '[data-testid="trial-locate-graph-btn"]')
  locateBtn.click()
  await waitForEl(host, '[data-testid="stub-trial-locate-active"]')
  expect(host.querySelector('[data-testid="workflow-design-editor"]')).toBeNull()
}

beforeAll(() => {
  if (typeof globalThis.IDBKeyRange === 'undefined') {
    ;(globalThis as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange = IDBKeyRange
  }
})

beforeEach(() => {
  vi.useFakeTimers()
  ;(globalThis as { indexedDB?: IDBFactory }).indexedDB = new IDBFactory()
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
  setKnowledgeOceanTrialsEnabled(true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Phase 14.8-R R07: active trial graph locate ownership & scope cleanup', () => {
  it('clears active trialLocateTarget on non-empty A -> B switch, connectionVersion bump, route leave, and gate disable', async () => {
    const cases: Array<{ name: string; trigger: (activeRoute: { value: string }) => void }> = [
      {
        name: 'non-empty account switch A -> B',
        trigger: () => {
          mockOperatorId.value = 'op-B'
          mockAccountEpoch.value += 1
        },
      },
      {
        name: 'connectionVersion bump with same scopeKey',
        trigger: () => {
          mockConnectionVersion.value += 1
        },
      },
      {
        name: 'route leave away from /workflow',
        trigger: activeRoute => {
          activeRoute.value = '/workspace'
        },
      },
      {
        name: 'trials gate disabled',
        trigger: () => {
          setKnowledgeOceanTrialsEnabled(false)
        },
      },
    ]

    for (const c of cases) {
      ;(globalThis as { indexedDB?: IDBFactory }).indexedDB = new IDBFactory()
      mockOperatorId.value = 'op-A'
      mockConnectionVersion.value = 1
      mockAccountEpoch.value = 1
      setKnowledgeOceanTrialsEnabled(true)

      const activeRoute = ref('/workflow')
      const host = document.createElement('div')
      document.body.appendChild(host)
      const app = createApp(WorkflowPage)
      app.directive('hint', {})
      app.provide('activeRoute', activeRoute)
      app.mount(host)

      try {
        await flushAsync(8)
        await saveAndRunToLocate(host)
        expect(host.querySelector('[data-testid="stub-trial-locate-active"]'), c.name).not.toBeNull()

        c.trigger(activeRoute)
        await flushAsync(6)
        expect(host.querySelector('[data-testid="stub-trial-locate-active"]'), c.name).toBeNull()
      } finally {
        app.unmount()
        host.remove()
      }
    }
  })
})
