<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from 'vue'
import { createOceanBundleLoader, type OceanViewMode } from '../../../knowledge-ocean/ocean-bundle-loader'
import {
  createOceanDomainView,
  searchOceanNodes,
  type OceanDomainView,
  type OceanLayoutBundle,
} from '../../../knowledge-ocean/ocean-domain-view.mjs'
import {
  createOceanInteractionController,
  type OceanCameraState,
  type OceanInteractionState,
} from '../../../knowledge-ocean/ocean-interaction-controller.mjs'
import {
  isKnowledgeOceanChangeSummaryEnabled,
  isKnowledgeOceanCompositionEnabled,
  isKnowledgeOceanHandoffEnabled,
  isKnowledgeOceanImpactAnalysisEnabled,
  isKnowledgeOceanRuntimeReplayEnabled,
  subscribeKnowledgeOceanGateChange,
} from '../../../knowledge-ocean/explorer-gate'
import { buildHandoffReview, type HandoffProposal, type HandoffReviewSummary } from '../../../knowledge-ocean/composition/handoff-proposal'
import { buildCapabilityCatalog } from '../../../knowledge-ocean/composition/catalog-adapter'
import {
  addDraftInput,
  addDraftStep,
  addStepAndBind,
  bindStepParameter,
  createEmptyDraft,
  duplicateDraftStep,
  hasEffectiveCompositionContent,
  moveDraftStep,
  previewMoveStep,
  previewRemoveStep,
  redoDraft,
  removeDraftStep,
  resetDraft,
  setStepDeclaredOutputFields,
  unbindStepParameter,
  undoDraft,
} from '../../../knowledge-ocean/composition/draft-store'
import { getCapability } from '../../../workflow/capabilities/registry'
import { computeCompositionFocusCameraPatch, deriveCompositionOverlay } from '../../../knowledge-ocean/composition/overlay'
import type {
  CandidateConnection,
  CapabilityFilterMode,
  CompositionVisualOverlay,
  DraftInputDeclaration,
  DraftState,
  RemoveStepPreview,
} from '../../../knowledge-ocean/composition/types'
import { evaluateTargetBinding } from '../../../knowledge-ocean/composition/field-evidence'
import { assessCompositionDraft } from '../../../knowledge-ocean/composition/validator'
import type { ParameterBinding } from '../../../workflow/capabilities/types'
import { createOceanImpactSummaryLoader } from '../../../knowledge-ocean/ocean-impact-summary-loader'
import {
  deriveAssetImpactDetail,
  formatDesensitizedRegressionSummaryText,
  formatPriorityLabelZh,
  formatReasonLabelZh,
  searchOceanAssetsRanked,
  type OceanImpactSummaryPayload,
} from '../../../knowledge-ocean/ocean-impact-view.mjs'
import type { OceanGenerationPointer } from '../../../knowledge-ocean/ocean-bundle-loader'
import {
  createOceanRuntimeReader,
  type ReplayAccessState,
  type ReplayStoreAdapter,
} from '../../../knowledge-ocean/ocean-runtime-reader'
import { fetchSparseReplayRunsBatch } from '../../../knowledge-ocean/ocean-replay-pagination'
import {
  compareRuntimeTimelines,
  getReplayFrameState,
  projectRuntimeTimeline,
  type RuntimeTimeline,
} from '../../../knowledge-ocean/ocean-runtime-timeline.mjs'
import { TELEMETRY_SCOPE_EPOCH_STORAGE_KEY } from '../../../telemetry/contracts/storage-keys'
import type { ReplayRunSummary } from '../../../telemetry/persistence/indexed-db'
import type { RunIdentitySnapshot } from '../../../telemetry/identity/contracts'
import { WORKFLOW_CATEGORIES } from '../../../workflow/registry/metadata'
import type { OceanQuality } from '../workflow-ocean/rendering/render-scheduler'
import KnowledgeOceanCapabilityCatalog from './KnowledgeOceanCapabilityCatalog.vue'
import KnowledgeOceanCompositionBar from './KnowledgeOceanCompositionBar.vue'
import KnowledgeOceanCompositionInspector from './KnowledgeOceanCompositionInspector.vue'
import KnowledgeOceanFallback2D from './KnowledgeOceanFallback2D.vue'
import KnowledgeOceanHandoffReview from './KnowledgeOceanHandoffReview.vue'
import KnowledgeOceanImpactDrawer from './KnowledgeOceanImpactDrawer.vue'
import KnowledgeOceanReplayBar from './KnowledgeOceanReplayBar.vue'
import {
  KnowledgeOceanExplorerEngine,
  type CompositionScreenProjection,
  type ReplayVisualOverlay,
} from './rendering/explorer-engine'
import type { LabelPlacementResult, PlacedLabel } from './rendering/label-placer'
import type { DesignGraphLocateTarget } from '../../workflow-designs/session-adapter'
import type { TrialGraphLocateTarget } from '../../../workflow/trials/contracts'
import type { ReleaseGraphLocateTarget } from '../../../workflow/releases/contracts'
import './knowledge-ocean-explorer.css'

const props = defineProps<{
  active: boolean
  handoffBusy?: boolean
  handoffSubmitError?: string
  designLocateTarget?: DesignGraphLocateTarget | null
  trialLocateTarget?: TrialGraphLocateTarget | null
  releaseLocateTarget?: ReleaseGraphLocateTarget | null
}>()

const emit = defineEmits<{
  back: []
  'clear-design-locate': []
  'clear-trial-locate': []
  'clear-release-locate': []
  'request-handoff': [
    payload: {
      proposal: HandoffProposal
      humanConfirmed: boolean
    },
  ]
  'review-context-change': [
    ctx: {
      active: boolean
      scopeToken: string
      sourceRevision: number
      graphContentId: string
      catalogSignature: string
      rulesVersion: string
      contentDigest: string
    } | null,
  ]
  'clear-handoff-error': []
  'scope-invalidated': []
  'handoff-gate-disabled': []
}>()

declare const __PATMAIL_ENABLE_E2E_TEST_HOOKS__: boolean | undefined
const E2E_TEST_HOOKS_ENABLED =
  typeof __PATMAIL_ENABLE_E2E_TEST_HOOKS__ !== 'undefined'
    ? __PATMAIL_ENABLE_E2E_TEST_HOOKS__ === true
    : Boolean(import.meta.env?.DEV || import.meta.env?.MODE === 'test')

const activeRoute = inject<Ref<string>>('activeRoute', ref('/workflow'))

const loader = createOceanBundleLoader()
const viewMode = ref<OceanViewMode>('business')
const qualityMode = ref<OceanQuality | 'fallback'>('balanced')
const loading = ref(true)
const loadError = ref('')
const loadErrorCode = ref('')
const webglFallbackReason = ref<string | null>(null)
const useFallback2D = ref(false)
const leftCollapsed = ref(false)
const rightCollapsed = ref(false)
const copyFeedback = ref('')

const canvasRef = ref<HTMLCanvasElement | null>(null)
const stageRef = ref<HTMLElement | null>(null)
const domainView = shallowRef<OceanDomainView | null>(null)
const uiState = shallowRef<OceanInteractionState | null>(null)
const visibleLabels = shallowRef<PlacedLabel[]>([])
const hiddenLabelCount = ref(0)
const overlapLabelCount = ref(0)
const pickCandidates = shallowRef<Array<{ nodeId: string; distance: number }>>([])

// Phase 14.4 static asset impact analysis & optional change-summary state (independent gates)
const impactAnalysisEnabled = ref(isKnowledgeOceanImpactAnalysisEnabled())
const changeSummaryEnabled = ref(isKnowledgeOceanChangeSummaryEnabled())
const compositionEnabled = ref(isKnowledgeOceanCompositionEnabled())
const handoffEnabled = ref(isKnowledgeOceanHandoffEnabled())
const sidebarTab = ref<'all' | 'assets' | 'changes' | 'capabilities'>('all')

// Phase 14.5 read-only capability composition preview (strictly in-memory, OFF by default)
const sidebarRef = ref<HTMLElement | null>(null)
const compositionActive = ref(false)
const handoffReviewOpen = ref(false)
let compositionSessionSeq = 1
const compositionScopeToken = ref(`ko-scope-${compositionSessionSeq}`)
const compositionSearchQuery = ref('')
const compositionCatalogFilter = ref<CapabilityFilterMode>('all')
const compositionDraft = shallowRef<DraftState>(createEmptyDraft())
const compositionSelectedCapId = ref<string | null>(null)
const compositionSelectedStepId = ref<string | null>(null)
const compositionSelectedOutputKey = ref<string | null>(null)
const compositionHeldStepId = ref<string | null>(null)
const compositionPreviewCandidate = shallowRef<CandidateConnection | null>(null)
const compositionNotice = ref('')
const compositionMoveError = ref('')
const compositionPendingRemove = shallowRef<{ stepId: string; preview: RemoveStepPreview } | null>(null)
const compositionExitConfirmTarget = ref<'composition' | 'workbench' | 'route' | null>(null)
const pendingRouteTarget = ref<string | null>(null)
const compositionCameraFocused = ref(false)
const compositionUserMovedCamera = ref(false)
const compositionProjection = shallowRef<CompositionScreenProjection>({
  markers: [],
  links: [],
  brokenLinks: [],
})
let compositionSavedCameraBeforeFocus: OceanCameraState | null = null
let designLocateSavedCamera: OceanCameraState | null = null
let designLocateSavedLockedNodeId: string | null = null
let hasSavedDesignLocateSnapshot = false

const designLocateResolution = computed(() => {
  const target = props.designLocateTarget
  const view = domainView.value
  if (!target) return null
  const nodes = view?.projection.visibleNodes ?? []
  const matched: Array<{ stepId: string; title: string; capabilityId: string; nodeId: string }> = []
  const missing: Array<{ stepId: string; title: string; capabilityId: string; reason: string }> = []
  for (const capRef of target.capabilities) {
    const regCap = getCapability(capRef.capabilityId)
    if (!regCap) {
      missing.push({
        stepId: capRef.stepId,
        title: capRef.title,
        capabilityId: capRef.capabilityId,
        reason: '当前能力注册表中已不存在该能力',
      })
      continue
    }
    if (regCap.version !== capRef.capabilityVersion) {
      missing.push({
        stepId: capRef.stepId,
        title: capRef.title,
        capabilityId: capRef.capabilityId,
        reason: `能力版本已变化（设计为 v${capRef.capabilityVersion}，当前为 v${regCap.version}）`,
      })
      continue
    }
    const expectedIds = new Set([`capability:${capRef.capabilityId}`, capRef.capabilityId])
    const found = nodes.find(
      n =>
        (n.id === capRef.sourceNodeId && capRef.sourceNodeId !== undefined) ||
        (n.kind === 'capability' && expectedIds.has(n.id)),
    )
    if (found) {
      matched.push({ stepId: capRef.stepId, title: capRef.title, capabilityId: capRef.capabilityId, nodeId: found.id })
    } else {
      missing.push({
        stepId: capRef.stepId,
        title: capRef.title,
        capabilityId: capRef.capabilityId,
        reason: capRef.origin === 'local' ? '编辑器内新增步骤，无原图节点出处' : '当前图谱中未找到对应能力节点',
      })
    }
  }
  return { target, matched, missing }
})

function restoreDesignLocateView(): void {
  if (!hasSavedDesignLocateSnapshot) return
  if (controller) {
    if (designLocateSavedCamera) {
      controller.setCamera(designLocateSavedCamera)
    }
    if (designLocateSavedLockedNodeId) {
      controller.pinNode(designLocateSavedLockedNodeId)
    } else {
      controller.unpin()
    }
  }
  designLocateSavedCamera = null
  designLocateSavedLockedNodeId = null
  hasSavedDesignLocateSnapshot = false
}

function exitDesignLocate(): void {
  restoreDesignLocateView()
  emit('clear-design-locate')
}

let savedCompositionSnapshot: {
  sidebarTab: 'all' | 'assets' | 'changes' | 'capabilities'
  lockedNodeId: string | null
  searchQuery: string
  categoryFilter: string
  assetKindFilter: string
  assetSharedOnly: boolean
  assetCredibilityFilter: 'all' | 'confirmed' | 'conditional'
  assetChangedOnly: boolean
  sidebarScrollTop: number
  camera: OceanCameraState
  contentId: string
  viewMode: OceanViewMode
} | null = null
const assetKindFilter = ref('')
const assetSharedOnly = ref(false)
const assetCredibilityFilter = ref<'all' | 'confirmed' | 'conditional'>('all')
const assetChangedOnly = ref(false)
const impactDrawerTab = ref<'scope' | 'evidence' | 'reuse'>('scope')
const previousAssetId = ref<string | null>(null)
const expandedRegressionWfId = ref('')
const impactSummary = shallowRef<OceanImpactSummaryPayload | null>(null)
const impactSummaryStatus = ref<'idle' | 'loading' | 'ok' | 'not_provided' | 'mismatch' | 'invalid'>('idle')
const impactSummaryError = ref('')
const impactSummaryErrorCode = ref('')
const summaryLoader = createOceanImpactSummaryLoader()
let summaryAbort: AbortController | null = null
let activeSummarySeq = 0
let lastLoadedPointer: OceanGenerationPointer | null = null

// Phase 14.3 Runtime Replay state (OFF by default; 0 IDB reads until user clicks 运行回放)
type ReplayLifecycleState = 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'ended' | 'error'
const replayEnabled = ref(isKnowledgeOceanRuntimeReplayEnabled())
const replayActive = ref(false)
const replayState = ref<ReplayLifecycleState>('idle')
const replayWorkflowId = ref('')
const replayLoading = ref(false)
const replayAccessState = ref<ReplayAccessState>('authorized')
const replayAccessReason = ref('')
const replayRuns = shallowRef<ReplayRunSummary[]>([])
const replayRunsDone = ref(true)
const replayRunsTruncated = ref(false)
const replayRunsPartiallyExpired = ref(false)
const replayPagingError = ref('')
const replayScannedCount = ref(0)
const replayPagesScanned = ref(0)
const replayRunsCursorSeq = ref<number | undefined>(undefined)
const replaySnapshotMaxSeq = ref<number | undefined>(undefined)
const replaySelectedRunKey = ref('')
const replayCompareRunKey = ref('')
const replayTimeline = shallowRef<RuntimeTimeline | null>(null)
const replayCompareTimeline = shallowRef<RuntimeTimeline | null>(null)
const replayStepIndex = ref(0)
const replayPlaying = ref(false)
const replaySpeed = ref(1)
const rolledBackFromNotice = ref('')
let isDisposed = false
let scopeInvalidatedDuringReplay = false
let cachedRawRunEvents: {
  runKey: string
  runId: string
  installationId: string
  events: import('../../../telemetry/contracts/events').TelemetryEventV1[]
  eventProvenance: Record<string, import('../../../telemetry/persistence/indexed-db').ReplayEventProvenance>
  truncated: boolean
  partiallyExpired: boolean
} | null = null
let cachedRawCompareEvents: {
  runKey: string
  runId: string
  installationId: string
  events: import('../../../telemetry/contracts/events').TelemetryEventV1[]
  eventProvenance: Record<string, import('../../../telemetry/persistence/indexed-db').ReplayEventProvenance>
  truncated: boolean
  partiallyExpired: boolean
} | null = null
let replayTimer: ReturnType<typeof setTimeout> | null = null
let replayAbort: AbortController | null = null
let runAbort: AbortController | null = null
let compareAbort: AbortController | null = null
let runRequestSeq = 0
let compareRequestSeq = 0
let runsRequestSeq = 0
let runtimeReader = createOceanRuntimeReader()
let savedStaticSnapshot: {
  camera: OceanCameraState
  searchQuery: string
  categoryFilter: string
  lockedNodeId: string | null
  expandedProof: { linkId: string; workflowId: string | null } | null
  includeUnverified: boolean
  impactDrawerTab: 'scope' | 'evidence' | 'reuse'
  previousAssetId: string | null
} | null = null
let storageChangeListener: ((changes: Record<string, unknown>, area: string) => void) | null = null
let unsubscribeGateChange: (() => void) | null = null

const trialLocateResolution = computed(() => {
  const target = props.trialLocateTarget
  const view = domainView.value
  if (!target) return null
  const nodes = view?.projection.visibleNodes ?? []
  const matched: Array<{ ref: string; capabilityId: string; version: number; nodeId: string; stepTitle?: string; status?: string }> = []
  const missing: Array<{ ref: string; reason: string; stepTitle?: string; status?: string }> = []
  const items = target.steps?.length
    ? target.steps.map(st => ({
        ref: `${st.stepId}:${st.capabilityId}@v${st.capabilityVersion}`,
        capabilityId: st.capabilityId,
        version: st.capabilityVersion,
        stepTitle: st.title,
        status: st.status,
      }))
    : target.capabilityIds.map(refKey => {
        const [capId, verText] = refKey.split('@v')
        return {
          ref: refKey,
          capabilityId: capId,
          version: Number(verText),
          stepTitle: undefined as string | undefined,
          status: undefined as string | undefined,
        }
      })
  for (const item of items) {
    const regCap = getCapability(item.capabilityId)
    if (!regCap || regCap.version !== item.version) {
      missing.push({
        ref: `${item.capabilityId}@v${item.version}`,
        reason: '当前版本无对应资产',
        stepTitle: item.stepTitle,
        status: item.status,
      })
      continue
    }
    const expectedIds = new Set([`capability:${item.capabilityId}`, item.capabilityId])
    const found = nodes.find(n => n.kind === 'capability' && expectedIds.has(n.id))
    if (found) {
      matched.push({
        ref: item.ref,
        capabilityId: item.capabilityId,
        version: item.version,
        nodeId: found.id,
        stepTitle: item.stepTitle,
        status: item.status,
      })
    } else {
      missing.push({
        ref: `${item.capabilityId}@v${item.version}`,
        reason: '当前版本无对应资产',
        stepTitle: item.stepTitle,
        status: item.status,
      })
    }
  }
  return { target, matched, missing }
})

function exitTrialLocate(): void {
  restoreDesignLocateView()
  emit('clear-trial-locate')
}

const releaseLocateResolution = computed(() => {
  const target = props.releaseLocateTarget
  const view = domainView.value
  if (!target) return null
  const nodes = view?.projection.visibleNodes ?? []
  const matched: Array<{ stepId: string; stepTitle: string; capabilityId: string; version: number; status: string; nodeId: string }> = []
  const missing: Array<{ stepId: string; stepTitle: string; ref: string }> = []
  for (const step of target.steps) {
    const capId = step.capabilityId
    const expectedIds = new Set([`capability:${capId}`, capId])
    const found = nodes.find(n => n.kind === 'capability' && expectedIds.has(n.id))
    const regCap = getCapability(capId)
    if (found && regCap && regCap.version === step.capabilityVersion) {
      matched.push({
        stepId: step.stepId,
        stepTitle: step.title,
        capabilityId: capId,
        version: step.capabilityVersion,
        status: step.status,
        nodeId: found.id,
      })
    } else {
      missing.push({
        stepId: step.stepId,
        stepTitle: step.title,
        ref: `${capId}@v${step.capabilityVersion}`,
      })
    }
  }
  return { target, matched, missing }
})

function exitReleaseLocate(): void {
  restoreDesignLocateView()
  emit('clear-release-locate')
}

let controller: ReturnType<typeof createOceanInteractionController> | null = null

watch(
  () => [props.trialLocateTarget, domainView.value] as const,
  ([target]) => {
    if (!target) {
      restoreDesignLocateView()
      return
    }
    if (controller && !hasSavedDesignLocateSnapshot) {
      designLocateSavedCamera = { ...controller.getState().camera }
      designLocateSavedLockedNodeId = controller.getState().lockedNodeId
      hasSavedDesignLocateSnapshot = true
    }
    const failedMatch = target.failedStepId
      ? trialLocateResolution.value?.matched.find(m => m.ref.startsWith(`${target.failedStepId}:`))
      : undefined
    const focusTarget = failedMatch ?? trialLocateResolution.value?.matched[0]
    if (focusTarget && controller) {
      controller.clickNode(focusTarget.nodeId)
    }
  },
  { immediate: true },
)

watch(
  () => [props.designLocateTarget, domainView.value] as const,
  ([target]) => {
    if (!target) {
      restoreDesignLocateView()
      return
    }
    if (!hasSavedDesignLocateSnapshot && uiState.value) {
      designLocateSavedCamera = { ...uiState.value.camera }
      designLocateSavedLockedNodeId = uiState.value.lockedNodeId ?? null
      hasSavedDesignLocateSnapshot = true
    }
    const firstMatched = designLocateResolution.value?.matched[0]
    if (firstMatched && controller) {
      controller.clickNode(firstMatched.nodeId)
    }
  },
  { immediate: true },
)
let unsubscribeController: (() => void) | null = null
let engine: KnowledgeOceanExplorerEngine | null = null
let resizeObserver: ResizeObserver | null = null
let activeAbort: AbortController | null = null
let activeLoadSeq = 0
let holdTimer: ReturnType<typeof setTimeout> | null = null
let sidebarHoldTimer: ReturnType<typeof setTimeout> | null = null
let sidebarHoldPointerId: number | null = null
let sidebarHoldWorkflowId: string | null = null
let sidebarHoldTriggered = false
let suppressNextWorkflowClickId: string | null = null
let pointerDownInfo: {
  pointerId: number
  x: number
  y: number
  yaw: number
  pitch: number
  panX: number
  panY: number
  isPan: boolean
  nodeId: string | null
} | null = null
let pointerMoved = 0
let reducedMotionMq: MediaQueryList | null = null

const CATEGORY_NAME_MAP = new Map<string, string>(WORKFLOW_CATEGORIES.map(c => [c.id, c.name]))
function categoryLabel(catId: string): string {
  return CATEGORY_NAME_MAP.get(catId) ?? catId
}

const KIND_LABELS: Record<string, string> = {
  workflow: '工作流',
  parser: '解析器',
  rule: '规则',
  externalPackage: '外部包',
  httpOperation: 'HTTP 接口',
  capability: '能力',
  metric: '计量',
  system: '系统',
  module: '模块',
}

const searchMatches = computed(() => {
  if (!domainView.value || !uiState.value) return []
  return searchOceanNodes(domainView.value, uiState.value.searchQuery, {
    categoryId: uiState.value.categoryFilter,
  })
})

const searchMatchIds = computed(() => {
  if (!uiState.value?.searchQuery && !uiState.value?.categoryFilter) return []
  return searchMatches.value.map(n => n.id)
})

const lockedNodeHiddenByFilter = computed(() => {
  const lockedId = uiState.value?.lockedNodeId
  if (!lockedId) return false
  const hasFilter = Boolean(uiState.value?.searchQuery.trim()) || Boolean(uiState.value?.categoryFilter)
  if (!hasFilter) return false
  return !searchMatchIds.value.includes(lockedId)
})

const workflowRows = computed(() => {
  if (!domainView.value || !uiState.value) return []
  return searchOceanNodes(domainView.value, uiState.value.searchQuery, {
    categoryId: uiState.value.categoryFilter,
    kind: 'workflow',
  })
})

const sharedAssetRows = computed(() => {
  if (!domainView.value || !uiState.value) return []
  return searchOceanAssetsRanked(domainView.value, {
    query: uiState.value.searchQuery,
    categoryId: uiState.value.categoryFilter,
    kindFilter: assetKindFilter.value,
    sharedOnly: assetSharedOnly.value,
    credibilityFilter: assetCredibilityFilter.value,
    changedOnly: assetChangedOnly.value,
    impactSummary: impactSummary.value,
    limit: 60,
  })
})

const assetKindOptions = computed(() => {
  if (!domainView.value) return []
  const kinds = new Set<string>()
  for (const n of domainView.value.projection.visibleNodes) {
    if (n.kind !== 'workflow' && n.kind !== 'metric') kinds.add(n.kind)
  }
  return [...kinds].sort()
})

const activeAssetImpactDetail = computed(() => {
  if (!impactAnalysisEnabled.value || replayActive.value) return null
  const fn = focusNode.value
  if (!fn || fn.kind === 'workflow' || fn.kind === 'metric' || !domainView.value) return null
  return deriveAssetImpactDetail(domainView.value, fn.id, {
    impactSummary: impactSummary.value,
    pairedWorkflowId: uiState.value?.highlight.pairedWorkflowId ?? null,
  })
})

const focusNode = computed(() => {
  const id = uiState.value?.highlight.focusId
  if (!id || !domainView.value) return null
  return domainView.value.nodeById.get(id) ?? null
})

const focusMetrics = computed(() => {
  if (!focusNode.value || focusNode.value.kind !== 'workflow' || !domainView.value) return []
  const measLinks = domainView.value.projection.displayLinks.filter(
    l => l.relation === 'measurement' && l.source === focusNode.value?.id,
  )
  return measLinks
    .map(l => domainView.value!.nodeById.get(l.target))
    .filter((n): n is NonNullable<typeof n> => Boolean(n))
})

const activeExpandedOwnerProof = computed(() => {
  const exp = uiState.value?.expandedProof
  if (!exp || !domainView.value) return null
  const wfId = exp.workflowId ?? uiState.value?.highlight.focusId ?? ''
  return domainView.value.getOwnerProof(exp.linkId, wfId)
})

const replayFrame = computed(() => {
  if (!replayActive.value || !replayTimeline.value) return null
  return getReplayFrameState(replayTimeline.value, replayStepIndex.value)
})

const compositionCatalog = computed(() => {
  if (!compositionEnabled.value || (sidebarTab.value !== 'capabilities' && !compositionActive.value)) {
    return null
  }
  return buildCapabilityCatalog({ domainView: domainView.value })
})

const compositionAssessment = computed(() => {
  if (!compositionCatalog.value) {
    return { state: 'incomplete' as const, diagnostics: [], executionAllowed: false as const, summaryText: '尚未开始预演 · 未执行' }
  }
  return assessCompositionDraft(compositionDraft.value, compositionCatalog.value)
})

const compositionSelectedCapability = computed(() => {
  if (!compositionCatalog.value || !compositionSelectedCapId.value) return null
  return compositionCatalog.value.byCapabilityId.get(compositionSelectedCapId.value) ?? null
})

const compositionSelectedStep = computed(() => {
  if (!compositionSelectedStepId.value) return null
  return compositionDraft.value.steps.find(s => s.stepId === compositionSelectedStepId.value) ?? null
})

const compositionHandoffReview = computed<HandoffReviewSummary | null>(() => {
  if (!handoffEnabled.value || !handoffReviewOpen.value || !compositionActive.value || !compositionCatalog.value) {
    return null
  }
  return buildHandoffReview(compositionDraft.value, compositionCatalog.value, {
    scopeToken: compositionScopeToken.value,
    sourceRevision: compositionDraft.value.revision ?? 0,
    graphContentId: domainView.value?.manifest.contentId ?? '',
    selectedSourceStepId: compositionSelectedStepId.value,
  })
})

const compositionVisualOverlay = computed<CompositionVisualOverlay | null>(() => {
  if (!compositionEnabled.value || !compositionActive.value || !compositionCatalog.value) return null
  const pc = compositionPreviewCandidate.value
  return deriveCompositionOverlay(compositionDraft.value, compositionAssessment.value, domainView.value, {
    selectedStepId: compositionSelectedStepId.value,
    heldStepId: compositionHeldStepId.value,
    previewCandidate: pc
      ? {
          fromStepId: pc.sourceStepId,
          fromOutput: pc.outputKey,
          toStepId: pc.targetStepId,
          toCapabilityId: pc.targetCapabilityId,
          toParameter: pc.targetParameterKey,
          compatibility: pc.compatibility,
          review: pc.review,
          reason: pc.reason,
        }
      : null,
  })
})

const replayVisualOverlay = computed<ReplayVisualOverlay | null>(() => {
  const f = replayFrame.value
  if (!replayActive.value || !f) return null
  // Temporary hold preview yields cleanly to the held workflow's static dependencies,
  // and restores the exact replay frame on release.
  if (uiState.value?.highlight.mode === 'held') return null
  return {
    active: true,
    currentNodeId: f.currentNodeId,
    observedNodeIds: f.observedNodeIds,
    observedLinkIds: f.observedLinkIds,
    failedNodeIds: f.failedNodeIds,
    recoveredNodeIds: f.recoveredNodeIds,
    unknownNodeIds: f.unknownNodeIds,
  }
})

const replayComparison = computed(() => {
  if (!replayTimeline.value || !replayCompareTimeline.value) return null
  return compareRuntimeTimelines(replayTimeline.value, replayCompareTimeline.value)
})

const focusedRuntimeEvidence = computed(() => {
  const f = replayFrame.value
  if (!replayActive.value || !f) return []
  const targetId = focusNode.value?.id ?? f.currentNodeId
  if (!targetId) return []
  return f.evidenceByNodeId[targetId] ?? []
})

const UNMAPPED_REASON_LABELS: Record<string, string> = {
  build_version_mismatch: '构建版本不一致',
  measurement_version_mismatch: '计量版本不一致',
  metric_not_in_view: '计量节点不在当前视图',
  version_unknown: '缺少版本信息',
  skipped_step: '已跳过步骤',
  workflow_not_in_view: '工作流不在当前视图',
  not_in_workflow_subgraph: '不在工作流子图内',
  capability_not_in_view: '能力不在当前视图',
  ambiguous_candidates: '存在多个候选',
  system_conflict: '系统标识冲突',
  missing_http_signature: '缺少接口签名',
  http_op_not_in_workflow_subgraph: '接口不在子图内',
  no_exact_node_id: '无精确节点ID',
}

const RUN_STATUS_LABELS: Record<string, string> = {
  success: '成功',
  partial_success: '部分成功',
  failed: '失败',
  cancelled: '已取消',
  blocked: '已阻塞',
  interrupted: '已中断',
  unknown: '未知',
  incomplete: '不完整',
  no_op: '无变更',
}

const unmappedReasonSummary = computed(() => {
  const steps = replayTimeline.value?.steps ?? []
  const counts = new Map<string, number>()
  for (const s of steps) {
    if (s.mapping === 'direct') continue
    const key = s.unmappedReason || s.mapping
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => ({
      reason,
      label: UNMAPPED_REASON_LABELS[reason] ?? reason,
      count,
    }))
})

const replayTimelinePreviewSteps = computed(() => {
  const steps = replayTimeline.value?.steps ?? []
  return steps.slice(0, 40)
})

function formatRunStartedAt(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso || '—'
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}:${ss}`
}

function formatRunDuration(r: ReplayRunSummary): string {
  if (!r.hasStartEvent || !r.hasTerminalEvent) return '—'
  const start = Date.parse(r.startedAt)
  const end = Date.parse(r.latestAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—'
  const ms = end - start
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
}

function runCompletenessBadge(r: ReplayRunSummary): { text: string; cls: string } {
  if (r.truncated) return { text: '已截断', cls: 'ko-badge-cond' }
  if (!r.hasStartEvent) return { text: '缺开始', cls: 'ko-badge-cond' }
  if (!r.hasTerminalEvent) return { text: '缺终态', cls: 'ko-badge-cond' }
  return { text: '完整', cls: 'ko-badge-ok' }
}

function formatCompletenessTags(c: {
  missingStart: boolean
  missingTerminal: boolean
  truncated: boolean
  partiallyExpired: boolean
}): string {
  const tags: string[] = []
  if (c.truncated) tags.push('已截断')
  if (c.missingStart) tags.push('缺开始')
  if (c.missingTerminal) tags.push('缺终态')
  if (c.partiallyExpired) tags.push('部分过期')
  return tags.length > 0 ? tags.join('/') : '完整'
}

function stopReplayPlayback(nextState?: ReplayLifecycleState): void {
  if (replayTimer !== null) {
    clearTimeout(replayTimer)
    replayTimer = null
  }
  const wasPlaying = replayPlaying.value
  replayPlaying.value = false
  if (nextState) {
    replayState.value = nextState
  } else if (wasPlaying && replayActive.value) {
    replayState.value = 'paused'
  }
}

function scheduleReplayTick(): void {
  if (!replayPlaying.value || !replayActive.value || !replayTimeline.value) return
  const total = replayTimeline.value.steps.length
  if (replayStepIndex.value >= total - 1) {
    stopReplayPlayback('ended')
    return
  }
  const delayMs = Math.max(80, Math.round(700 / Math.max(0.5, replaySpeed.value)))
  replayTimer = setTimeout(() => {
    replayTimer = null
    if (isDisposed || !replayPlaying.value || !replayActive.value || !replayTimeline.value) return
    replayStepIndex.value = Math.min(replayTimeline.value.steps.length - 1, replayStepIndex.value + 1)
    if (replayStepIndex.value >= replayTimeline.value.steps.length - 1) {
      stopReplayPlayback('ended')
    } else {
      scheduleReplayTick()
    }
  }, delayMs)
}

function toggleReplayPlay(): void {
  if (!replayTimeline.value?.playable) return
  if (replayPlaying.value) {
    stopReplayPlayback('paused')
  } else {
    if (replayStepIndex.value >= replayTimeline.value.steps.length - 1) {
      replayStepIndex.value = 0
    }
    replayPlaying.value = true
    replayState.value = 'playing'
    scheduleReplayTick()
  }
}

function clearReplaySelection(nextState: ReplayLifecycleState = 'idle'): void {
  stopReplayPlayback(nextState)
  runAbort?.abort()
  runAbort = null
  compareAbort?.abort()
  compareAbort = null
  runRequestSeq += 1
  compareRequestSeq += 1
  cachedRawRunEvents = null
  cachedRawCompareEvents = null
  replaySelectedRunKey.value = ''
  replayCompareRunKey.value = ''
  replayTimeline.value = null
  replayCompareTimeline.value = null
  replayStepIndex.value = 0
  engine?.setRuntimeOverlay(null)
}

function clearReplayData(reason = 'exit'): void {
  clearReplaySelection('idle')
  replayAbort?.abort()
  replayAbort = null
  runsRequestSeq += 1
  runtimeReader.invalidateScope(reason)
  replayRuns.value = []
  replayRunsDone.value = true
  replayRunsTruncated.value = false
  replayRunsPartiallyExpired.value = false
  replayPagingError.value = ''
  replayScannedCount.value = 0
  replayPagesScanned.value = 0
  replayRunsCursorSeq.value = undefined
  replaySnapshotMaxSeq.value = undefined
}

function runKeyOf(r: ReplayRunSummary): string {
  return `${r.runId}\u0000${r.installationId}`
}

function reprojectReplayForCurrentBundle(): void {
  if (!replayActive.value || !replayWorkflowId.value) return
  stopReplayPlayback(replayTimeline.value ? 'paused' : 'ready')
  const bundle = domainView.value?.bundle ?? null
  if (cachedRawRunEvents) {
    replayTimeline.value = projectRuntimeTimeline({
      events: cachedRawRunEvents.events,
      eventProvenance: cachedRawRunEvents.eventProvenance,
      bundle,
      workflowId: replayWorkflowId.value,
      runId: cachedRawRunEvents.runId,
      installationId: cachedRawRunEvents.installationId,
      truncated: cachedRawRunEvents.truncated,
      partiallyExpired: cachedRawRunEvents.partiallyExpired,
    })
  }
  if (cachedRawCompareEvents) {
    replayCompareTimeline.value = projectRuntimeTimeline({
      events: cachedRawCompareEvents.events,
      eventProvenance: cachedRawCompareEvents.eventProvenance,
      bundle,
      workflowId: replayWorkflowId.value,
      runId: cachedRawCompareEvents.runId,
      installationId: cachedRawCompareEvents.installationId,
      truncated: cachedRawCompareEvents.truncated,
      partiallyExpired: cachedRawCompareEvents.partiallyExpired,
    })
  }
  engine?.setRuntimeOverlay(replayVisualOverlay.value)
}

async function loadSelectedRunTimeline(runKey: string, isCompare = false): Promise<void> {
  if (isCompare) {
    compareAbort?.abort()
    compareAbort = null
  } else {
    runAbort?.abort()
    runAbort = null
  }
  const reqSeq = isCompare ? ++compareRequestSeq : ++runRequestSeq
  if (!runKey) {
    if (isCompare) {
      replayCompareRunKey.value = ''
      cachedRawCompareEvents = null
      replayCompareTimeline.value = null
    } else {
      cachedRawRunEvents = null
      replayTimeline.value = null
      replayStepIndex.value = 0
      replayState.value = replayRuns.value.length > 0 ? 'ready' : 'idle'
    }
    return
  }
  const [runId, installationId] = runKey.split('\u0000')
  if (!runId || !replayWorkflowId.value) return
  if (!isCompare) replayState.value = 'loading'
  const epoch = runtimeReader.getScopeEpoch()
  const ac = new AbortController()
  if (isCompare) compareAbort = ac
  else runAbort = ac
  const res = await runtimeReader.loadRunEvents({
    workflowId: replayWorkflowId.value,
    runId,
    installationId,
    snapshotMaxSeq: replaySnapshotMaxSeq.value,
    signal: ac.signal,
  })
  const currentSeq = isCompare ? compareRequestSeq : runRequestSeq
  const currentSelectedKey = isCompare ? replayCompareRunKey.value : replaySelectedRunKey.value
  if (
    isDisposed ||
    reqSeq !== currentSeq ||
    runtimeReader.getScopeEpoch() !== epoch ||
    !replayActive.value ||
    currentSelectedKey !== runKey
  ) {
    return
  }
  if (!res.ok) {
    if (res.reason === 'aborted' || res.reason === 'scope_changed') return
    replayAccessState.value = res.accessState
    replayAccessReason.value = res.reason
    if (isCompare) {
      replayCompareRunKey.value = ''
      cachedRawCompareEvents = null
      replayCompareTimeline.value = null
    } else {
      cachedRawRunEvents = null
      replayTimeline.value = null
      replayStepIndex.value = 0
      replayState.value = 'error'
    }
    syncDiagnostics()
    return
  }
  if (replaySnapshotMaxSeq.value === undefined && res.snapshotMaxSeq !== undefined) {
    replaySnapshotMaxSeq.value = res.snapshotMaxSeq
  }
  const rawEnvelope = {
    runKey,
    runId,
    installationId,
    events: res.events,
    eventProvenance: res.eventProvenance,
    truncated: res.truncated,
    partiallyExpired: res.partiallyExpired,
  }
  const tl = projectRuntimeTimeline({
    events: res.events,
    eventProvenance: res.eventProvenance,
    bundle: domainView.value?.bundle ?? null,
    workflowId: replayWorkflowId.value,
    runId,
    installationId,
    truncated: res.truncated,
    partiallyExpired: res.partiallyExpired,
  })
  if (isCompare) {
    cachedRawCompareEvents = rawEnvelope
    replayCompareTimeline.value = tl
  } else {
    cachedRawRunEvents = rawEnvelope
    replayTimeline.value = tl
    replayStepIndex.value = 0
    replayState.value = 'ready'
  }
  syncDiagnostics()
}

async function fetchReplayRuns(append = false): Promise<void> {
  if (!replayWorkflowId.value) return
  const reqSeq = ++runsRequestSeq
  replayLoading.value = true
  replayPagingError.value = ''
  if (!append) {
    replayScannedCount.value = 0
    replayPagesScanned.value = 0
    clearReplaySelection('loading')
  }
  const epoch = runtimeReader.getScopeEpoch()
  replayAbort?.abort()
  const ac = new AbortController()
  replayAbort = ac
  const shouldAbort = () =>
    isDisposed || reqSeq !== runsRequestSeq || runtimeReader.getScopeEpoch() !== epoch || !replayActive.value || ac.signal.aborted

  const batch = await fetchSparseReplayRunsBatch({
    initialCursorSeq: append ? replayRunsCursorSeq.value : undefined,
    initialSnapshotMaxSeq: append ? replaySnapshotMaxSeq.value : undefined,
    existingKeys: append ? new Set(replayRuns.value.map(runKeyOf)) : undefined,
    maxAutoContinuePages: 2,
    shouldAbort,
    fetchPage: ({ cursorSeq, snapshotMaxSeq }) =>
      runtimeReader.listRunsPage({
        workflowId: replayWorkflowId.value,
        cursorSeq,
        snapshotMaxSeq,
        pageSize: 20,
        signal: ac.signal,
      }),
  })

  if (shouldAbort() || batch.status === 'aborted') return
  replayLoading.value = false

  if (batch.snapshotMaxSeq !== undefined && (!append || replaySnapshotMaxSeq.value === undefined)) {
    replaySnapshotMaxSeq.value = batch.snapshotMaxSeq
  }
  replayScannedCount.value = append ? replayScannedCount.value + batch.totalScannedCount : batch.totalScannedCount
  replayPagesScanned.value = append ? replayPagesScanned.value + batch.pagesFetched : batch.pagesFetched

  if (batch.status === 'cursor_error') {
    replayPagingError.value = '翻页游标停滞或越界，已停止继续扫描，请重试或刷新。'
    replayRunsDone.value = false
    if (batch.runs.length > 0) {
      if (append) {
        const seen = new Set(replayRuns.value.map(runKeyOf))
        replayRuns.value = [...replayRuns.value, ...batch.runs.filter(r => !seen.has(runKeyOf(r)))]
      } else {
        replayRuns.value = batch.runs
      }
    }
    replayState.value = replayRuns.value.length > 0 && replayTimeline.value ? 'ready' : 'error'
    syncDiagnostics()
    return
  }

  if (batch.status === 'error') {
    const res = batch.error
    if (res.reason === 'aborted' || res.reason === 'scope_changed') return
    if (append && res.accessState === 'storage_unavailable') {
      replayPagingError.value = res.reason || '继续查找更早记录失败，可重试。'
      replayRunsDone.value = false
      syncDiagnostics()
      return
    }
    replayAccessState.value = res.accessState as ReplayAccessState
    replayAccessReason.value = res.reason
    replayPagingError.value = ''
    replayState.value = 'error'
    replayRuns.value = []
    replayRunsDone.value = true
    replayRunsTruncated.value = false
    replayRunsPartiallyExpired.value = false
    replayRunsCursorSeq.value = undefined
    replaySnapshotMaxSeq.value = undefined
    clearReplaySelection('error')
    syncDiagnostics()
    return
  }

  replayAccessState.value = 'authorized'
  replayAccessReason.value = ''
  replayPagingError.value = ''
  if (append) {
    const seen = new Set(replayRuns.value.map(runKeyOf))
    replayRuns.value = [...replayRuns.value, ...batch.runs.filter(r => !seen.has(runKeyOf(r)))]
    replayRunsTruncated.value = replayRunsTruncated.value || batch.truncated
    replayRunsPartiallyExpired.value = replayRunsPartiallyExpired.value || batch.partiallyExpired
  } else {
    replayRuns.value = batch.runs
    replayRunsTruncated.value = batch.truncated
    replayRunsPartiallyExpired.value = batch.partiallyExpired
  }
  replayRunsDone.value = batch.done
  replayRunsCursorSeq.value = batch.nextCursorSeq

  const hasValidSelection =
    Boolean(replaySelectedRunKey.value) && replayRuns.value.some(r => runKeyOf(r) === replaySelectedRunKey.value)
  if (replayRuns.value.length > 0 && (!append || !hasValidSelection)) {
    const firstKey = runKeyOf(replayRuns.value[0])
    replaySelectedRunKey.value = firstKey
    await loadSelectedRunTimeline(firstKey, false)
  } else if (replayRuns.value.length === 0) {
    clearReplaySelection('ready')
  }
  syncDiagnostics()
}

async function refreshReplayRuns(): Promise<void> {
  if (!replayActive.value || !replayWorkflowId.value) return
  replaySnapshotMaxSeq.value = undefined
  replayRunsCursorSeq.value = undefined
  runtimeReader.invalidateScope('manual_refresh')
  await fetchReplayRuns(false)
}

async function enterReplay(workflowIdRaw?: string): Promise<void> {
  if (!isKnowledgeOceanRuntimeReplayEnabled()) return
  const targetWf = workflowIdRaw ?? (focusNode.value?.kind === 'workflow' ? focusNode.value.id : '')
  if (!targetWf) return
  const bareWfId = targetWf.startsWith('workflow:') ? targetWf.slice('workflow:'.length) : targetWf
  if (!replayActive.value && uiState.value) {
    savedStaticSnapshot = {
      camera: { ...uiState.value.camera },
      searchQuery: uiState.value.searchQuery,
      categoryFilter: uiState.value.categoryFilter,
      lockedNodeId: uiState.value.lockedNodeId,
      expandedProof: uiState.value.expandedProof ? { ...uiState.value.expandedProof } : null,
      includeUnverified: uiState.value.includeUnverified,
      impactDrawerTab: impactDrawerTab.value,
      previousAssetId: previousAssetId.value,
    }
  }
  scopeInvalidatedDuringReplay = false
  clearReplayData('enter-replay')
  replayActive.value = true
  replayWorkflowId.value = bareWfId
  controller?.pinNode(targetWf.startsWith('workflow:') ? targetWf : `workflow:${targetWf}`)
  await fetchReplayRuns(false)
}

function exitReplay(): void {
  if (!replayActive.value) return
  replayActive.value = false
  replayWorkflowId.value = ''
  clearReplayData('exit-replay')
  const snap = savedStaticSnapshot
  savedStaticSnapshot = null
  const wasInvalidated = scopeInvalidatedDuringReplay
  scopeInvalidatedDuringReplay = false
  if (snap && controller && !wasInvalidated) {
    controller.setSearchQuery(snap.searchQuery)
    controller.setCategoryFilter(snap.categoryFilter)
    controller.setIncludeUnverified(snap.includeUnverified)
    if (snap.lockedNodeId) controller.pinNode(snap.lockedNodeId)
    else controller.unpin()
    if (snap.expandedProof) controller.openProof(snap.expandedProof.linkId, snap.expandedProof.workflowId)
    impactDrawerTab.value = snap.impactDrawerTab
    previousAssetId.value = snap.previousAssetId
    controller.setCamera(snap.camera)
  } else if (wasInvalidated && controller) {
    controller.unpin()
    controller.resetCamera()
  }
  syncDiagnostics()
}

function onReplaySelectRun(key: string): void {
  stopReplayPlayback()
  replaySelectedRunKey.value = key
  if (replayCompareRunKey.value === key) {
    compareAbort?.abort()
    compareAbort = null
    compareRequestSeq += 1
    replayCompareRunKey.value = ''
    cachedRawCompareEvents = null
    replayCompareTimeline.value = null
  }
  void loadSelectedRunTimeline(key, false)
}

function onReplaySelectCompare(key: string): void {
  replayCompareRunKey.value = key
  void loadSelectedRunTimeline(key, true)
}

function onReplayScrub(idx: number): void {
  stopReplayPlayback('paused')
  if (!replayTimeline.value) return
  replayStepIndex.value = Math.max(0, Math.min(idx, Math.max(0, replayTimeline.value.steps.length - 1)))
}

function onReplayJumpFailure(): void {
  stopReplayPlayback('paused')
  if (!replayTimeline.value || replayTimeline.value.firstFailureStepIndex < 0) return
  replayStepIndex.value = replayTimeline.value.firstFailureStepIndex
}

function resetCompositionMemory(): void {
  compositionActive.value = false
  handoffReviewOpen.value = false
  compositionSessionSeq += 1
  compositionScopeToken.value = `ko-scope-${compositionSessionSeq}`
  emit('scope-invalidated')
  compositionSearchQuery.value = ''
  compositionCatalogFilter.value = 'all'
  compositionDraft.value = resetDraft()
  compositionSelectedCapId.value = null
  compositionSelectedStepId.value = null
  compositionSelectedOutputKey.value = null
  compositionHeldStepId.value = null
  compositionPreviewCandidate.value = null
  compositionNotice.value = ''
  compositionMoveError.value = ''
  compositionPendingRemove.value = null
  compositionExitConfirmTarget.value = null
  compositionCameraFocused.value = false
  compositionUserMovedCamera.value = false
  compositionSavedCameraBeforeFocus = null
  compositionProjection.value = { markers: [], links: [], brokenLinks: [] }
  savedCompositionSnapshot = null
  engine?.setCompositionOverlay(null)
}

function captureCompositionSnapshot(): void {
  if (savedCompositionSnapshot) return
  savedCompositionSnapshot = {
    sidebarTab: sidebarTab.value === 'capabilities' ? 'all' : sidebarTab.value,
    lockedNodeId: uiState.value?.lockedNodeId ?? null,
    searchQuery: uiState.value?.searchQuery ?? '',
    categoryFilter: uiState.value?.categoryFilter ?? '',
    assetKindFilter: assetKindFilter.value,
    assetSharedOnly: assetSharedOnly.value,
    assetCredibilityFilter: assetCredibilityFilter.value,
    assetChangedOnly: assetChangedOnly.value,
    sidebarScrollTop: sidebarRef.value?.scrollTop ?? 0,
    camera: uiState.value ? { ...uiState.value.camera } : { yaw: 0, pitch: 0, zoom: 1, panX: 0, panY: 0 },
    contentId: domainView.value?.manifest.contentId ?? '',
    viewMode: viewMode.value,
  }
}

function enterCompositionIfNeeded(): void {
  if (!compositionEnabled.value) return
  if (replayActive.value) exitReplay()
  if (!compositionActive.value) {
    captureCompositionSnapshot()
    compositionActive.value = true
  }
}

function exitComposition(): void {
  const snap = savedCompositionSnapshot
  const curContentId = domainView.value?.manifest.contentId ?? ''
  resetCompositionMemory()
  if (snap && controller) {
    sidebarTab.value = snap.sidebarTab === 'capabilities' ? 'all' : snap.sidebarTab
    if (!curContentId || snap.contentId === curContentId) {
      controller.setSearchQuery(snap.searchQuery)
      controller.setCategoryFilter(snap.categoryFilter)
      assetKindFilter.value = snap.assetKindFilter
      assetSharedOnly.value = snap.assetSharedOnly
      assetCredibilityFilter.value = snap.assetCredibilityFilter
      assetChangedOnly.value = snap.assetChangedOnly
      if (snap.lockedNodeId && domainView.value?.nodeById.has(snap.lockedNodeId)) {
        controller.pinNode(snap.lockedNodeId)
      } else {
        controller.unpin()
      }
      controller.setCamera(snap.camera)
      const scrollTop = snap.sidebarScrollTop
      requestAnimationFrame(() => {
        if (sidebarRef.value) sidebarRef.value.scrollTop = scrollTop
      })
    } else {
      controller.unpin()
    }
  } else {
    sidebarTab.value = 'all'
  }
  syncDiagnostics()
}

function isCompositionDirty(): boolean {
  return compositionActive.value && hasEffectiveCompositionContent(compositionDraft.value)
}

function requestExitComposition(target: 'composition' | 'workbench' | 'route'): void {
  if (isCompositionDirty()) {
    compositionExitConfirmTarget.value = target
    syncDiagnostics()
    return
  }
  if (target === 'workbench') {
    if (compositionActive.value) exitComposition()
    emit('back')
    return
  }
  exitComposition()
}

function confirmDiscardComposition(): void {
  const target = compositionExitConfirmTarget.value ?? 'composition'
  const routeTarget = pendingRouteTarget.value
  compositionExitConfirmTarget.value = null
  pendingRouteTarget.value = null
  if (target === 'workbench') {
    resetCompositionMemory()
    syncDiagnostics()
    emit('back')
    return
  }
  if (target === 'route' && routeTarget) {
    resetCompositionMemory()
    syncDiagnostics()
    location.hash = `#${routeTarget}`
    return
  }
  exitComposition()
}

function cancelExitComposition(): void {
  compositionExitConfirmTarget.value = null
  pendingRouteTarget.value = null
  syncDiagnostics()
}

function toggleCompositionFocusCamera(): void {
  if (!controller || !domainView.value || !uiState.value) return
  if (compositionCameraFocused.value && compositionSavedCameraBeforeFocus) {
    controller.setCamera(compositionSavedCameraBeforeFocus)
    compositionSavedCameraBeforeFocus = null
    compositionCameraFocused.value = false
    syncDiagnostics()
    return
  }
  const patch = computeCompositionFocusCameraPatch(compositionVisualOverlay.value, domainView.value)
  if (!patch) return
  compositionSavedCameraBeforeFocus = { ...uiState.value.camera }
  compositionCameraFocused.value = true
  compositionUserMovedCamera.value = false
  controller.setCamera(patch)
  syncDiagnostics()
}

function onCompositionInspect(capabilityId: string): void {
  enterCompositionIfNeeded()
  compositionSelectedStepId.value = null
  compositionSelectedOutputKey.value = null
  compositionSelectedCapId.value = capabilityId
  compositionPreviewCandidate.value = null
  syncDiagnostics()
}

function onCompositionAddCapability(capabilityId: string): void {
  if (!compositionCatalog.value) return
  enterCompositionIfNeeded()
  const entry = compositionCatalog.value.byCapabilityId.get(capabilityId)
  if (!entry) return
  const res = addDraftStep(compositionDraft.value, entry)
  if (!res.ok) {
    compositionNotice.value = res.message ?? '无法加入预演'
    return
  }
  compositionDraft.value = res.state
  compositionSelectedCapId.value = capabilityId
  compositionSelectedStepId.value = res.createdStepId ?? null
  compositionSelectedOutputKey.value = null
  compositionNotice.value = ''
  syncDiagnostics()
}

function onCompositionAddInput(input: DraftInputDeclaration): void {
  const res = addDraftInput(compositionDraft.value, input)
  if (!res.ok) {
    compositionNotice.value = res.message ?? '无法声明输入'
    return
  }
  compositionDraft.value = res.state
  compositionNotice.value = ''
  syncDiagnostics()
}

function onCompositionBindParam(stepId: string, parameterKey: string, binding: ParameterBinding): void {
  if (compositionCatalog.value) {
    const step = compositionDraft.value.steps.find(s => s.stepId === stepId)
    const entry = step ? compositionCatalog.value.byCapabilityId.get(step.capabilityId) : null
    if (entry) {
      const decision = evaluateTargetBinding({
        draft: compositionDraft.value,
        targetEntry: entry,
        targetStepId: stepId,
        parameterKey,
        binding,
        catalogIndex: compositionCatalog.value,
        checkOrderAndCycle: true,
      })
      if (!decision.allowed) {
        compositionNotice.value = decision.reason
        syncDiagnostics()
        return
      }
      if (decision.isSameBinding) {
        compositionNotice.value = ''
        syncDiagnostics()
        return
      }
    }
  }
  const res = bindStepParameter(compositionDraft.value, stepId, parameterKey, binding, {
    prevSelectedStepId: compositionSelectedStepId.value,
  })
  if (!res.ok) {
    compositionNotice.value = res.message ?? '无法绑定参数'
    return
  }
  compositionDraft.value = res.state
  compositionNotice.value = ''
  syncDiagnostics()
}

function onCompositionUnbindParam(stepId: string, parameterKey: string): void {
  const res = unbindStepParameter(compositionDraft.value, stepId, parameterKey)
  if (res.ok) compositionDraft.value = res.state
  syncDiagnostics()
}

function onCompositionSetOutputFields(stepId: string, outputKey: string, fields: string[]): void {
  const res = setStepDeclaredOutputFields(compositionDraft.value, stepId, outputKey, fields)
  if (res.ok) compositionDraft.value = res.state
  syncDiagnostics()
}

function onCompositionConnectCandidate(candidate: CandidateConnection): void {
  if (!compositionCatalog.value) return
  compositionMoveError.value = ''
  compositionPendingRemove.value = null
  const binding: ParameterBinding = {
    source: 'step',
    stepId: candidate.sourceStepId,
    path: candidate.outputKey,
  }
  if (!candidate.targetStepId) {
    const entry = compositionCatalog.value.byCapabilityId.get(candidate.targetCapabilityId)
    if (!entry) return
    const res = addStepAndBind(compositionDraft.value, entry, candidate.targetParameterKey, binding, {
      prevSelectedStepId: compositionSelectedStepId.value,
    })
    if (!res.ok || !res.createdStepId) {
      compositionNotice.value = res.message ?? '无法加入并连接步骤'
      return
    }
    compositionDraft.value = res.state
    compositionSelectedStepId.value = res.createdStepId
    compositionSelectedCapId.value = entry.capabilityId
    compositionSelectedOutputKey.value = null
    compositionPreviewCandidate.value = null
    compositionNotice.value = ''
    syncDiagnostics()
    return
  }
  const bound = bindStepParameter(
    compositionDraft.value,
    candidate.targetStepId,
    candidate.targetParameterKey,
    binding,
    { prevSelectedStepId: compositionSelectedStepId.value },
  )
  if (!bound.ok) {
    compositionNotice.value = bound.message ?? '无法建立连接'
    return
  }
  compositionDraft.value = bound.state
  compositionSelectedStepId.value = candidate.targetStepId
  compositionSelectedOutputKey.value = null
  compositionPreviewCandidate.value = null
  compositionNotice.value = ''
  syncDiagnostics()
}

function onCompositionSelectStep(stepId: string): void {
  compositionSelectedStepId.value = stepId
  const s = compositionDraft.value.steps.find(item => item.stepId === stepId)
  if (s) compositionSelectedCapId.value = s.capabilityId
  compositionSelectedOutputKey.value = null
  compositionPreviewCandidate.value = null
  compositionMoveError.value = ''
  syncDiagnostics()
}

function onCompositionMoveStep(stepId: string, targetIndex: number): void {
  const preview = previewMoveStep(compositionDraft.value, stepId, targetIndex)
  if (!preview.allowed) {
    compositionMoveError.value = preview.reason ?? '移动将破坏步骤依赖顺序，已保留原顺序。'
    syncDiagnostics()
    return
  }
  const res = moveDraftStep(compositionDraft.value, stepId, targetIndex, {
    prevSelectedStepId: compositionSelectedStepId.value,
  })
  if (!res.ok) {
    compositionMoveError.value = res.message ?? '移动失败，已保留原顺序。'
    syncDiagnostics()
    return
  }
  compositionMoveError.value = ''
  compositionDraft.value = res.state
  syncDiagnostics()
}

function onCompositionDuplicateStep(stepId: string): void {
  compositionMoveError.value = ''
  compositionPendingRemove.value = null
  const res = duplicateDraftStep(compositionDraft.value, stepId, {
    prevSelectedStepId: compositionSelectedStepId.value,
  })
  if (!res.ok) {
    compositionNotice.value = res.message ?? '无法复制步骤'
    return
  }
  compositionDraft.value = res.state
  compositionSelectedStepId.value = res.createdStepId ?? compositionSelectedStepId.value
  compositionNotice.value = ''
  syncDiagnostics()
}

function executeRemoveStep(stepId: string): void {
  const res = removeDraftStep(compositionDraft.value, stepId, {
    prevSelectedStepId: compositionSelectedStepId.value,
  })
  compositionPendingRemove.value = null
  if (!res.ok) return
  compositionDraft.value = res.state
  compositionMoveError.value = ''
  if (compositionSelectedStepId.value === stepId) {
    const nextId = res.selectedStepId ?? compositionDraft.value.steps[0]?.stepId ?? null
    compositionSelectedStepId.value = nextId
    const nextStep = nextId ? compositionDraft.value.steps.find(s => s.stepId === nextId) : null
    if (nextStep) compositionSelectedCapId.value = nextStep.capabilityId
  }
  if (compositionHeldStepId.value === stepId) compositionHeldStepId.value = null
  syncDiagnostics()
}

function onCompositionRemoveStep(stepId: string): void {
  const preview = previewRemoveStep(compositionDraft.value, stepId)
  if (preview.affectedConsumers.length > 0) {
    compositionPendingRemove.value = { stepId, preview }
    compositionMoveError.value = ''
    syncDiagnostics()
    return
  }
  executeRemoveStep(stepId)
}

function onCompositionConfirmRemove(stepId: string): void {
  executeRemoveStep(stepId)
}

function onCompositionCancelRemove(): void {
  compositionPendingRemove.value = null
  syncDiagnostics()
}

function onCompositionUndo(): void {
  compositionMoveError.value = ''
  compositionPendingRemove.value = null
  const res = undoDraft(compositionDraft.value)
  if (!res.ok) return
  compositionDraft.value = res.state
  const restoredId = res.selectedStepId ?? compositionDraft.value.steps[compositionDraft.value.steps.length - 1]?.stepId ?? null
  compositionSelectedStepId.value = restoredId && compositionDraft.value.steps.some(s => s.stepId === restoredId)
    ? restoredId
    : compositionDraft.value.steps[0]?.stepId ?? null
  const step = compositionSelectedStepId.value
    ? compositionDraft.value.steps.find(s => s.stepId === compositionSelectedStepId.value)
    : null
  if (step) compositionSelectedCapId.value = step.capabilityId
  compositionSelectedOutputKey.value = null
  compositionPreviewCandidate.value = null
  syncDiagnostics()
}

function onCompositionRedo(): void {
  compositionMoveError.value = ''
  compositionPendingRemove.value = null
  const res = redoDraft(compositionDraft.value)
  if (!res.ok) return
  compositionDraft.value = res.state
  const restoredId = res.selectedStepId ?? compositionDraft.value.steps[compositionDraft.value.steps.length - 1]?.stepId ?? null
  compositionSelectedStepId.value = restoredId && compositionDraft.value.steps.some(s => s.stepId === restoredId)
    ? restoredId
    : compositionDraft.value.steps[0]?.stepId ?? null
  const step = compositionSelectedStepId.value
    ? compositionDraft.value.steps.find(s => s.stepId === compositionSelectedStepId.value)
    : null
  if (step) compositionSelectedCapId.value = step.capabilityId
  compositionSelectedOutputKey.value = null
  compositionPreviewCandidate.value = null
  syncDiagnostics()
}

function handleAccountScopeInvalidation(reason: string): void {
  if (
    compositionActive.value ||
    compositionSearchQuery.value ||
    compositionDraft.value.steps.length > 0 ||
    compositionDraft.value.inputs.length > 0 ||
    savedCompositionSnapshot !== null
  ) {
    resetCompositionMemory()
  } else {
    handoffReviewOpen.value = false
    compositionSessionSeq += 1
    compositionScopeToken.value = `ko-scope-${compositionSessionSeq}`
    emit('scope-invalidated')
  }
  if (!replayActive.value) {
    runtimeReader.invalidateScope(reason)
    syncDiagnostics()
    return
  }
  scopeInvalidatedDuringReplay = true
  clearReplayData(reason)
  replayState.value = 'error'
  replayAccessState.value = 'unauthenticated'
  replayAccessReason.value = '账号已切换或授权失效，已立即停止回放并清空旧数据。'
  syncDiagnostics()
}

function syncDiagnostics(): void {
  const metrics = engine?.getMetrics() ?? {
    rendererState: useFallback2D.value ? 'fallback' : 'uninitialized',
    quality: qualityMode.value === 'fallback' ? 'eco' : qualityMode.value,
    drawCalls: 0,
    triangles: 0,
    fps: 0,
    p95FrameMs: 0,
    trackedResources: 0,
    renderedFrames: 0,
    rafCallbacks: 0,
  }
  const win = window as unknown as Record<string, unknown>
  win.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__ = {
    viewMode: viewMode.value,
    useFallback2D: useFallback2D.value,
    rendererState: metrics.rendererState,
    quality: metrics.quality,
    drawCalls: metrics.drawCalls,
    triangles: metrics.triangles,
    fps: metrics.fps,
    p95FrameMs: metrics.p95FrameMs,
    trackedResources: metrics.trackedResources,
    renderedFrames: metrics.renderedFrames,
    rafCallbacks: metrics.rafCallbacks,
    visibleLabelCount: visibleLabels.value.length,
    hiddenLabelCount: hiddenLabelCount.value,
    overlapLabelCount: overlapLabelCount.value,
    layoutSolveCount: uiState.value?.layoutSolveCount ?? 0,
    highlightMode: uiState.value?.highlight.mode ?? 'idle',
    focusId: uiState.value?.highlight.focusId ?? null,
    displayedLinkCount: uiState.value?.highlight.displayedLinkCount ?? 0,
    knownLinkCount: uiState.value?.highlight.knownLinkCount ?? 0,
    sourceCommit: domainView.value?.manifest.sourceCommit ?? '',
    contentId: domainView.value?.manifest.contentId ?? '',
    visibleNodeCount: domainView.value?.projection.visibleNodes.length ?? 0,
    displayLinkCount: domainView.value?.projection.displayLinks.length ?? 0,
    replayActive: replayActive.value,
    replayState: replayState.value,
    replayPlaying: replayPlaying.value,
    replayStepIndex: replayStepIndex.value,
    replayRunCount: replayRuns.value.length,
    replayRunsDone: replayRunsDone.value,
    replayAccessState: replayAccessState.value,
    replayEnabled: replayEnabled.value,
    reverseWorkflowIds: uiState.value?.highlight.reverseWorkflowIds ?? [],
    conditionalLinkCount: uiState.value?.highlight.conditionalLinkIds.length ?? 0,
    activeNodeIds: uiState.value?.highlight.activeNodeIds ?? [],
    pairedWorkflowId: uiState.value?.highlight.pairedWorkflowId ?? null,
    impactSummaryStatus: impactSummaryStatus.value,
    impactSummaryErrorCode: impactSummaryErrorCode.value,
    impactDrawerTab: impactDrawerTab.value,
    assetResultCount: sharedAssetRows.value.length,
    compositionEnabled: compositionEnabled.value,
    handoffEnabled: handoffEnabled.value,
    handoffReviewOpen: handoffReviewOpen.value,
    handoffReadiness: compositionHandoffReview.value?.canOpenTempEditor ? 'ready' : 'blocked',
    compositionScopeToken: compositionScopeToken.value,
    compositionActive: compositionActive.value,
    compositionState: compositionAssessment.value.state,
    compositionStepCount: compositionDraft.value.steps.length,
    compositionLinkCount: compositionVisualOverlay.value?.links.length ?? 0,
    compositionBrokenLinkCount: compositionVisualOverlay.value?.brokenLinks.length ?? 0,
    compositionHeldStepId: compositionHeldStepId.value,
    compositionHighlightedLinkIds: (compositionVisualOverlay.value?.links ?? [])
      .filter(l => l.isHighlighted)
      .map(l => l.id),
    compositionHighlightedStepIds: (compositionVisualOverlay.value?.steps ?? [])
      .filter(s => s.isHighlighted)
      .map(s => s.stepId),
    compositionDraftRevision: compositionDraft.value.revision,
    compositionCameraFocused: compositionCameraFocused.value,
    compositionDiagnosticCount: compositionAssessment.value.diagnostics.length,
    compositionErrorCodes: compositionAssessment.value.diagnostics.filter(d => d.level === 'error').map(d => d.code),
  }
}

function handleLabelsUpdated(result: LabelPlacementResult): void {
  visibleLabels.value = result.visibleLabels
  hiddenLabelCount.value = result.hiddenCount
  overlapLabelCount.value = result.overlapCount
  syncDiagnostics()
}

function handleCompositionProjectionUpdated(proj: CompositionScreenProjection): void {
  compositionProjection.value = proj
}

function disposeEngine(): void {
  if (engine) {
    engine.dispose()
    engine = null
  }
}

function initEngineIfReady(): void {
  if (useFallback2D.value || qualityMode.value === 'fallback') return
  if (!canvasRef.value || !domainView.value) return
  disposeEngine()
  const q: OceanQuality = qualityMode.value
  const next = new KnowledgeOceanExplorerEngine(canvasRef.value, {
    onStateChange: (state, reason) => {
      if (state === 'fallback' || state === 'context-lost') {
        webglFallbackReason.value = reason ?? state
        useFallback2D.value = true
      }
      syncDiagnostics()
    },
    onLabelsUpdated: handleLabelsUpdated,
    onCompositionProjectionUpdated: handleCompositionProjectionUpdated,
  })
  const ok = next.init(domainView.value, q)
  if (!ok) {
    next.dispose()
    useFallback2D.value = true
    webglFallbackReason.value = 'webgl-unavailable'
    syncDiagnostics()
    return
  }
  engine = next
  if (stageRef.value) {
    engine.resize(stageRef.value.clientWidth || 960, stageRef.value.clientHeight || 600)
  }
  if (uiState.value) {
    engine.setReducedMotion(uiState.value.reducedMotion)
    engine.setCameraState(uiState.value.camera)
    engine.setHighlight(uiState.value.highlight, searchMatchIds.value, uiState.value.includeUnverified)
  }
  if (replayActive.value && replayVisualOverlay.value) {
    engine.setRuntimeOverlay(replayVisualOverlay.value)
  }
  syncDiagnostics()
}

function applyLoadedBundle(bundle: OceanLayoutBundle): void {
  const nextView = createOceanDomainView(bundle)
  domainView.value = nextView
  if (!controller) {
    controller = createOceanInteractionController(bundle, {
      reducedMotion: Boolean(reducedMotionMq?.matches),
    })
    unsubscribeController = controller.subscribe(nextState => {
      uiState.value = nextState
      if (engine) {
        engine.setReducedMotion(nextState.reducedMotion)
        engine.setCameraState(nextState.camera)
        engine.setHighlight(nextState.highlight, searchMatchIds.value, nextState.includeUnverified)
      }
      syncDiagnostics()
    })
    uiState.value = controller.getState()
  } else {
    controller.loadBundle(bundle, { keepLockIfPresent: true })
    if (engine) engine.setDomainView(nextView)
  }
  initEngineIfReady()
  if (replayActive.value) {
    reprojectReplayForCurrentBundle()
  }
  syncDiagnostics()
}

function clearImpactSummaryState(
  nextStatus: 'idle' | 'loading' | 'ok' | 'not_provided' | 'mismatch' | 'invalid' = 'idle',
  errorMsg = '',
  errorCode = '',
): void {
  impactSummary.value = null
  impactSummaryStatus.value = nextStatus
  impactSummaryError.value = errorMsg
  impactSummaryErrorCode.value = errorCode
  expandedRegressionWfId.value = ''
  copyFeedback.value = ''
  assetChangedOnly.value = false
}

async function loadChangeSummaryForCurrentView(): Promise<void> {
  if (!changeSummaryEnabled.value || !lastLoadedPointer || !domainView.value) {
    clearImpactSummaryState('not_provided')
    syncDiagnostics()
    return
  }
  summaryAbort?.abort()
  const ac = new AbortController()
  summaryAbort = ac
  const seq = ++activeSummarySeq
  const expectedLoadSeq = activeLoadSeq
  const expectedView = viewMode.value
  const expectedContentId = lastLoadedPointer.contentId
  const expectedHeadCommit = domainView.value.projection.sourceCommit ?? ''
  clearImpactSummaryState('loading')
  syncDiagnostics()
  const res = await summaryLoader.loadImpactSummary(
    expectedView,
    lastLoadedPointer,
    domainView.value.projection.sourceDigest ?? '',
    { signal: ac.signal, expectedHeadCommit },
  )
  if (
    isDisposed ||
    seq !== activeSummarySeq ||
    expectedLoadSeq !== activeLoadSeq ||
    viewMode.value !== expectedView ||
    lastLoadedPointer?.contentId !== expectedContentId
  ) {
    return
  }
  if (res.status === 'aborted') return
  if (res.status === 'ok' && res.summary) {
    impactSummary.value = res.summary
    impactSummaryStatus.value = 'ok'
    impactSummaryError.value = ''
    impactSummaryErrorCode.value = ''
  } else if (res.status === 'not_provided') {
    clearImpactSummaryState('not_provided')
  } else if (res.status === 'mismatch') {
    clearImpactSummaryState('mismatch', res.errorMessage ?? '报告与当前图谱不匹配', res.errorCode ?? 'SUMMARY_HEAD_COMMIT_MISMATCH')
  } else {
    clearImpactSummaryState('invalid', res.errorMessage ?? '报告校验未通过', res.errorCode ?? 'SUMMARY_INVALID')
  }
  syncDiagnostics()
}

function setSidebarTab(next: 'all' | 'assets' | 'changes' | 'capabilities'): void {
  if (next === 'capabilities' && compositionEnabled.value && sidebarTab.value !== 'capabilities') {
    captureCompositionSnapshot()
  }
  sidebarTab.value = next
  if (next === 'changes' && impactSummaryStatus.value === 'idle') {
    void loadChangeSummaryForCurrentView()
  }
  if (next === 'capabilities' && compositionEnabled.value) {
    syncDiagnostics()
  }
}

function onSelectDrawerNode(nodeId: string): void {
  const curId = uiState.value?.lockedNodeId ?? focusNode.value?.id ?? null
  if (curId && curId !== nodeId) {
    previousAssetId.value = curId
  }
  controller?.pinNode(nodeId)
}

function onReturnPreviousAsset(): void {
  const prev = previousAssetId.value
  previousAssetId.value = null
  if (prev) controller?.pinNode(prev)
}

function isReasonNodeVisible(nodeId: string | undefined): boolean {
  return Boolean(nodeId && domainView.value?.nodeById.has(nodeId))
}

function onCopyRegressionSummary(): void {
  if (impactSummaryStatus.value !== 'ok' || !impactSummary.value) return
  const text = formatDesensitizedRegressionSummaryText(impactSummary.value)
  if (!text) return
  copySafeLocator(text)
}

async function loadOceanView(targetView: OceanViewMode, forceReload = false): Promise<void> {
  activeAbort?.abort()
  activeAbort = new AbortController()
  summaryAbort?.abort()
  summaryLoader.invalidate()
  activeSummarySeq += 1
  clearImpactSummaryState('idle')
  const seq = ++activeLoadSeq
  viewMode.value = targetView
  loading.value = true
  loadError.value = ''
  loadErrorCode.value = ''
  rolledBackFromNotice.value = ''

  const res = await loader.loadView(targetView, {
    signal: activeAbort.signal,
    forceReload,
  })
  if (isDisposed || seq !== activeLoadSeq) return
  loading.value = false

  if (!res.ok) {
    if (res.errorCode === 'ABORTED' || res.errorCode === 'STALE_REQUEST') return
    loadErrorCode.value = res.errorCode
    loadError.value = res.errorMessage
    lastLoadedPointer = null
    if (res.fallbackBundle) {
      const fbId = res.fallbackBundle.manifest.contentId ?? res.fallbackBundle.manifest.layoutDigest.slice(0, 12)
      rolledBackFromNotice.value = `已回退至同视图上一已验证代次（${fbId}）`
      applyLoadedBundle(res.fallbackBundle)
    }
    syncDiagnostics()
    return
  }

  lastLoadedPointer = res.pointer
  applyLoadedBundle(res.bundle)
  if (sidebarTab.value === 'changes') {
    void loadChangeSummaryForCurrentView()
  }
}

function retry3D(): void {
  webglFallbackReason.value = null
  useFallback2D.value = false
  if (qualityMode.value === 'fallback') qualityMode.value = 'balanced'
  requestAnimationFrame(() => initEngineIfReady())
}

function onQualityChange(event: Event): void {
  const val = (event.target as HTMLSelectElement).value as OceanQuality | 'fallback'
  qualityMode.value = val
  if (val === 'fallback') {
    disposeEngine()
    useFallback2D.value = true
    webglFallbackReason.value = 'manual-2d-mode'
  } else {
    useFallback2D.value = false
    webglFallbackReason.value = null
    if (engine) engine.setQuality(val)
    else requestAnimationFrame(() => initEngineIfReady())
  }
  syncDiagnostics()
}

function clearHoldTimer(): void {
  if (holdTimer !== null) {
    clearTimeout(holdTimer)
    holdTimer = null
  }
}

function clearSidebarHoldTimer(): void {
  if (sidebarHoldTimer !== null) {
    clearTimeout(sidebarHoldTimer)
    sidebarHoldTimer = null
  }
}

function resetSidebarHoldState(): void {
  clearSidebarHoldTimer()
  sidebarHoldPointerId = null
  sidebarHoldWorkflowId = null
  sidebarHoldTriggered = false
}

function focusCameraOnNode(nodeId: string): void {
  if (!controller || !engine) return
  const patch = engine.computeFocusCameraPatch(nodeId)
  if (patch) controller.setCamera(patch)
}

function clearFilters(): void {
  controller?.setSearchQuery('')
  controller?.setCategoryFilter('')
  assetKindFilter.value = ''
  assetSharedOnly.value = false
  assetCredibilityFilter.value = 'all'
  assetChangedOnly.value = false
}

function onStagePointerDown(ev: PointerEvent): void {
  if (!controller || !engine) return
  pickCandidates.value = []
  const canvas = canvasRef.value
  canvas?.setPointerCapture?.(ev.pointerId)
  const hit = engine.pickAtClientPoint(ev.clientX, ev.clientY)
  const cam = controller.getState().camera
  const isPan = ev.shiftKey || ev.button === 2
  pointerDownInfo = {
    pointerId: ev.pointerId,
    x: ev.clientX,
    y: ev.clientY,
    yaw: cam.yaw,
    pitch: cam.pitch,
    panX: cam.panX,
    panY: cam.panY,
    isPan,
    nodeId: isPan ? null : hit.primaryNodeId,
  }
  pointerMoved = 0
  clearHoldTimer()
  if (!isPan && hit.primaryNodeId && domainView.value?.nodeById.get(hit.primaryNodeId)?.kind === 'workflow') {
    const wfId = hit.primaryNodeId
    holdTimer = setTimeout(() => {
      holdTimer = null
      if (pointerMoved <= 6 && pointerDownInfo?.pointerId === ev.pointerId) {
        controller?.holdWorkflow(wfId, ev.pointerId)
      }
    }, 240)
  }
}

function onStagePointerMove(ev: PointerEvent): void {
  if (!controller || !engine) return
  if (pointerDownInfo && pointerDownInfo.pointerId === ev.pointerId) {
    const dx = ev.clientX - pointerDownInfo.x
    const dy = ev.clientY - pointerDownInfo.y
    pointerMoved = Math.hypot(dx, dy)
    if (pointerMoved > 6) {
      clearHoldTimer()
      if (compositionCameraFocused.value) {
        compositionCameraFocused.value = false
        compositionUserMovedCamera.value = true
      }
      if (pointerDownInfo.isPan) {
        controller.setCamera({
          panX: pointerDownInfo.panX - dx * 0.025,
          panY: pointerDownInfo.panY + dy * 0.025,
        })
      } else {
        controller.setCamera({
          yaw: pointerDownInfo.yaw - dx * 0.0055,
          pitch: pointerDownInfo.pitch + dy * 0.0045,
        })
      }
    }
    return
  }
  const hit = engine.pickAtClientPoint(ev.clientX, ev.clientY)
  controller.hover(hit.primaryNodeId)
}

function onStagePointerUp(ev: PointerEvent): void {
  if (!controller) return
  clearHoldTimer()
  if (sidebarHoldPointerId === ev.pointerId) {
    const heldWfId = sidebarHoldWorkflowId
    const wasTriggered = sidebarHoldTriggered
    resetSidebarHoldState()
    if (wasTriggered && heldWfId) {
      suppressNextWorkflowClickId = heldWfId
      setTimeout(() => {
        if (suppressNextWorkflowClickId === heldWfId) suppressNextWorkflowClickId = null
      }, 0)
      controller.releaseHold(ev.pointerId)
    }
    return
  }
  if (!pointerDownInfo || pointerDownInfo.pointerId !== ev.pointerId) {
    if (controller.getState().heldWorkflowId) {
      controller.releaseHold(ev.pointerId)
    }
    return
  }
  const info = pointerDownInfo
  const dist = pointerMoved
  pointerDownInfo = null
  pointerMoved = 0
  try {
    canvasRef.value?.releasePointerCapture?.(ev.pointerId)
  } catch {
    // ignore if already released
  }
  if (controller.getState().heldWorkflowId) {
    controller.releaseHold(ev.pointerId)
    return
  }
  if (info.nodeId && dist <= 6) {
    const pick = engine?.pickAtClientPoint(ev.clientX, ev.clientY)
    if (pick && pick.candidates.length > 1) {
      pickCandidates.value = pick.candidates
    }
    controller.clickNode(info.nodeId, { dragDistancePx: dist })
  }
}

function onStagePointerCancel(): void {
  clearHoldTimer()
  resetSidebarHoldState()
  pointerDownInfo = null
  pointerMoved = 0
  controller?.cancelTransient('pointercancel')
}

function onStageWheel(ev: WheelEvent): void {
  if (!controller) return
  ev.preventDefault()
  if (compositionCameraFocused.value) {
    compositionCameraFocused.value = false
    compositionUserMovedCamera.value = true
  }
  const factor = ev.deltaY < 0 ? 1.12 : 0.89
  controller.setCamera({ zoom: controller.getState().camera.zoom * factor })
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  if (target.closest?.('[role="dialog"], [role="alertdialog"]')) return true
  return false
}

function openHandoffReview(): void {
  handoffEnabled.value = isKnowledgeOceanHandoffEnabled()
  if (!handoffEnabled.value) {
    emit('handoff-gate-disabled')
    return
  }
  if (!compositionActive.value || compositionDraft.value.steps.length === 0) return
  emit('clear-handoff-error')
  handoffReviewOpen.value = true
  rightCollapsed.value = false
  const rev = compositionHandoffReview.value
  if (rev) {
    emit('review-context-change', {
      active: true,
      scopeToken: compositionScopeToken.value,
      sourceRevision: compositionDraft.value.revision ?? 0,
      graphContentId: domainView.value?.manifest.contentId ?? '',
      catalogSignature: rev.proposal.catalogSignature,
      rulesVersion: rev.proposal.rulesVersion,
      contentDigest: rev.proposal.contentDigest,
    })
  }
  syncDiagnostics()
}

function closeHandoffReview(): void {
  handoffReviewOpen.value = false
  compositionHeldStepId.value = null
  emit('review-context-change', null)
  syncDiagnostics()
}

function onHandoffRecheck(): void {
  const nextHandoff = isKnowledgeOceanHandoffEnabled()
  handoffEnabled.value = nextHandoff
  if (!nextHandoff) {
    handoffReviewOpen.value = false
    emit('handoff-gate-disabled')
    syncDiagnostics()
    return
  }
  emit('clear-handoff-error')
  const rev = compositionHandoffReview.value
  if (rev) {
    emit('review-context-change', {
      active: true,
      scopeToken: compositionScopeToken.value,
      sourceRevision: compositionDraft.value.revision ?? 0,
      graphContentId: domainView.value?.manifest.contentId ?? '',
      catalogSignature: rev.proposal.catalogSignature,
      rulesVersion: rev.proposal.rulesVersion,
      contentDigest: rev.proposal.contentDigest,
    })
  }
  syncDiagnostics()
}

function onHandoffLocate(payload: { stepId: string; parameterKey?: string }): void {
  onCompositionSelectStep(payload.stepId)
  compositionHeldStepId.value = payload.stepId
  syncDiagnostics()
}

function onHandoffSubmit(payload: { humanConfirmed: boolean; lastLocatedStepId?: string | null }): void {
  if (!compositionHandoffReview.value) return
  if (!isKnowledgeOceanHandoffEnabled()) {
    handoffEnabled.value = false
    handoffReviewOpen.value = false
    emit('handoff-gate-disabled')
    return
  }
  const selectedSourceStepId = payload.lastLocatedStepId ?? compositionSelectedStepId.value
  const proposal =
    selectedSourceStepId !== compositionHandoffReview.value.proposal.selectedSourceStepId
      ? { ...compositionHandoffReview.value.proposal, selectedSourceStepId }
      : compositionHandoffReview.value.proposal
  emit('request-handoff', {
    proposal,
    humanConfirmed: payload.humanConfirmed,
  })
}

function onWindowKeyDown(ev: KeyboardEvent): void {
  if (!props.active) return
  if (compositionActive.value && !isEditableEventTarget(ev.target)) {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z' && !ev.shiftKey) {
      ev.preventDefault()
      onCompositionUndo()
      return
    }
    if ((ev.ctrlKey || ev.metaKey) && (ev.key.toLowerCase() === 'y' || (ev.shiftKey && ev.key.toLowerCase() === 'z'))) {
      ev.preventDefault()
      onCompositionRedo()
      return
    }
  }
  if (ev.key === 'Escape') {
    if (handoffReviewOpen.value) {
      closeHandoffReview()
      return
    }
    if (compositionHeldStepId.value) {
      compositionHeldStepId.value = null
      syncDiagnostics()
      return
    }
    if (compositionPreviewCandidate.value) {
      compositionPreviewCandidate.value = null
      return
    }
    if (compositionExitConfirmTarget.value) {
      cancelExitComposition()
      return
    }
    if (compositionActive.value && isCompositionDirty()) {
      requestExitComposition('composition')
      return
    }
    if (uiState.value?.heldWorkflowId) {
      controller?.releaseHold()
      return
    }
    if (uiState.value?.expandedProof) {
      controller?.escape()
      return
    }
    if (pickCandidates.value.length > 0) {
      pickCandidates.value = []
      return
    }
    if (replayActive.value) {
      exitReplay()
      return
    }
    controller?.escape()
    return
  }
  if (!replayActive.value || isEditableEventTarget(ev.target)) return
  if (ev.code === 'Space') {
    ev.preventDefault()
    toggleReplayPlay()
  } else if (ev.key === 'ArrowLeft') {
    ev.preventDefault()
    onReplayScrub(replayStepIndex.value - 1)
  } else if (ev.key === 'ArrowRight') {
    ev.preventDefault()
    onReplayScrub(replayStepIndex.value + 1)
  } else if (ev.key === 'f' || ev.key === 'F') {
    ev.preventDefault()
    onReplayJumpFailure()
  }
}

function onWindowBlur(): void {
  clearHoldTimer()
  resetSidebarHoldState()
  pointerDownInfo = null
  compositionHeldStepId.value = null
  compositionPreviewCandidate.value = null
  controller?.cancelTransient('blur')
}

function onVisibilityChange(): void {
  if (document.hidden) {
    clearHoldTimer()
    resetSidebarHoldState()
    pointerDownInfo = null
    compositionHeldStepId.value = null
    compositionPreviewCandidate.value = null
    controller?.cancelTransient('hidden')
    if (replayPlaying.value) {
      stopReplayPlayback('paused')
    }
    engine?.pause()
  } else if (props.active) {
    engine?.resume()
  }
}

function onReducedMotionChange(ev: MediaQueryListEvent): void {
  controller?.setReducedMotion(ev.matches)
}

function onWorkflowPointerDown(wfId: string, ev: PointerEvent): void {
  if (ev.pointerType === 'mouse' && ev.button !== 0) return
  resetSidebarHoldState()
  sidebarHoldPointerId = ev.pointerId
  sidebarHoldWorkflowId = wfId
  sidebarHoldTriggered = false
  sidebarHoldTimer = setTimeout(() => {
    sidebarHoldTimer = null
    if (sidebarHoldPointerId === ev.pointerId && sidebarHoldWorkflowId === wfId) {
      sidebarHoldTriggered = true
      controller?.holdWorkflow(wfId, ev.pointerId)
    }
  }, 240)
}

function onWorkflowPointerUp(wfId: string, ev: PointerEvent): void {
  if (sidebarHoldPointerId !== ev.pointerId) {
    controller?.releaseHold(ev.pointerId)
    return
  }
  const wasTriggered = sidebarHoldTriggered
  resetSidebarHoldState()
  if (wasTriggered) {
    suppressNextWorkflowClickId = wfId
    setTimeout(() => {
      if (suppressNextWorkflowClickId === wfId) suppressNextWorkflowClickId = null
    }, 0)
    controller?.releaseHold(ev.pointerId)
  }
}

function onWorkflowClick(wfId: string): void {
  if (suppressNextWorkflowClickId === wfId) {
    suppressNextWorkflowClickId = null
    return
  }
  controller?.clickNode(wfId)
}

function onWorkflowKeyDown(wfId: string, ev: KeyboardEvent): void {
  if (ev.code === 'Space') {
    ev.preventDefault()
    controller?.holdWorkflow(wfId)
  } else if (ev.code === 'Enter') {
    ev.preventDefault()
    controller?.pinNode(wfId)
  }
}

function onWorkflowKeyUp(ev: KeyboardEvent): void {
  if (ev.code === 'Space') {
    ev.preventDefault()
    controller?.releaseHold()
  }
}

function copySafeLocator(text: string): void {
  if (!navigator.clipboard?.writeText) return
  void navigator.clipboard.writeText(text).then(() => {
    copyFeedback.value = '已复制安全定位'
    setTimeout(() => {
      copyFeedback.value = ''
    }, 1500)
  }).catch(() => {})
}

function nodeShortLabel(nodeId: string): string {
  const n = domainView.value?.nodeById.get(nodeId)
  return n ? domainView.value!.getNodeDisplayLabel(n) : nodeId
}

function onFallbackCameraDelta(patch: Partial<OceanCameraState>): void {
  if (compositionCameraFocused.value) {
    compositionCameraFocused.value = false
    compositionUserMovedCamera.value = true
  }
  controller?.setCamera(patch)
}

watch(() => [props.active, activeRoute.value], ([isActive, route], [prevActive]) => {
  if (prevActive === true && isActive === false && handoffReviewOpen.value) {
    handoffReviewOpen.value = false
    compositionHeldStepId.value = null
  }
  if (isActive && route !== '/workflow' && typeof route === 'string' && isCompositionDirty()) {
    pendingRouteTarget.value = route
    location.hash = '#/workflow'
    requestExitComposition('route')
    return
  }
  if (isActive && route === '/workflow') {
    engine?.resume()
  } else {
    clearHoldTimer()
    pointerDownInfo = null
    compositionHeldStepId.value = null
    compositionPreviewCandidate.value = null
    controller?.cancelTransient('route-hidden')
    engine?.pause()
  }
})

watch(searchMatchIds, ids => {
  if (engine && uiState.value) {
    engine.setHighlight(uiState.value.highlight, ids, uiState.value.includeUnverified)
  }
})

watch(replayVisualOverlay, overlay => {
  engine?.setRuntimeOverlay(overlay)
  syncDiagnostics()
})

watch(compositionVisualOverlay, overlay => {
  engine?.setCompositionOverlay(overlay)
  syncDiagnostics()
})

function syncGateState(evKey?: string | null): void {
  const nextComp = isKnowledgeOceanCompositionEnabled()
  const nextHandoff = isKnowledgeOceanHandoffEnabled()
  if (nextComp !== compositionEnabled.value) {
    compositionEnabled.value = nextComp
  }
  if (nextHandoff !== handoffEnabled.value) {
    handoffEnabled.value = nextHandoff
    if (!nextHandoff) {
      handoffReviewOpen.value = false
      emit('review-context-change', null)
      emit('handoff-gate-disabled')
    }
    syncDiagnostics()
  } else if (evKey && evKey.includes('knowledgeOcean.handoff') && !nextHandoff) {
    handoffReviewOpen.value = false
    emit('review-context-change', null)
    emit('handoff-gate-disabled')
    syncDiagnostics()
  }
}

watch(
  compositionHandoffReview,
  rev => {
    if (!rev || !handoffReviewOpen.value || !handoffEnabled.value || !compositionActive.value) {
      emit('review-context-change', null)
      return
    }
    emit('review-context-change', {
      active: true,
      scopeToken: compositionScopeToken.value,
      sourceRevision: compositionDraft.value.revision ?? 0,
      graphContentId: domainView.value?.manifest.contentId ?? '',
      catalogSignature: rev.proposal.catalogSignature,
      rulesVersion: rev.proposal.rulesVersion,
      contentDigest: rev.proposal.contentDigest,
    })
  },
  { immediate: true },
)

function onWindowStorage(ev: StorageEvent): void {
  syncGateState(ev.key)
}

onMounted(() => {
  reducedMotionMq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
  reducedMotionMq?.addEventListener?.('change', onReducedMotionChange)
  window.addEventListener('keydown', onWindowKeyDown)
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('pointerup', onStagePointerUp)
  window.addEventListener('storage', onWindowStorage)
  unsubscribeGateChange = subscribeKnowledgeOceanGateChange(() => syncGateState())
  document.addEventListener('visibilitychange', onVisibilityChange)

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    storageChangeListener = (changes, area) => {
      if (area === 'local' && TELEMETRY_SCOPE_EPOCH_STORAGE_KEY in changes) {
        handleAccountScopeInvalidation('storage_scope_epoch_changed')
      }
    }
    chrome.storage.onChanged.addListener(storageChangeListener as Parameters<typeof chrome.storage.onChanged.addListener>[0])
  }

  if (stageRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (!stageRef.value || !engine) return
      const w = stageRef.value.clientWidth
      const h = stageRef.value.clientHeight
      if (w <= 0 || h <= 0) return
      engine.resize(w, h)
    })
    resizeObserver.observe(stageRef.value)
  }

  // Test hook ONLY included in explicit E2E builds / dev / unit test mode.
  const win = window as unknown as Record<string, unknown>
  if (E2E_TEST_HOOKS_ENABLED) {
    win.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__ = {
      simulateContextLoss: () => {
        engine?.simulateContextLoss()
        useFallback2D.value = true
        webglFallbackReason.value = 'simulated-webgl-context-lost'
        syncDiagnostics()
      },
      getMetrics: () => engine?.getMetrics() ?? null,
      getControllerState: () => {
        const s = controller?.getState()
        if (!s) return null
        return {
          heldWorkflowId: s.heldWorkflowId,
          lockedNodeId: s.lockedNodeId,
          layoutSolveCount: s.layoutSolveCount,
          highlight: s.highlight,
        }
      },
      holdWorkflow: (wfId: string) => controller?.holdWorkflow(wfId),
      releaseHold: () => controller?.releaseHold(),
      pinNode: (id: string) => controller?.pinNode(id),
      configureReplayReaderForTest: (cfg: {
        store?: ReplayStoreAdapter
        getIdentitySnapshot?: () => RunIdentitySnapshot | null
        getOrganizationId?: () => string | null
      }) => {
        clearReplayData('test-reconfigure')
        runtimeReader = createOceanRuntimeReader(cfg)
        replayEnabled.value = isKnowledgeOceanRuntimeReplayEnabled()
      },
      invalidateReplayScopeForTest: (reason = 'account_switched') => handleAccountScopeInvalidation(reason),
      enterReplayForTest: (wfId?: string) => enterReplay(wfId),
      exitReplayForTest: () => exitReplay(),
      getReplayState: () => ({
        active: replayActive.value,
        replayState: replayState.value,
        workflowId: replayWorkflowId.value,
        accessState: replayAccessState.value,
        accessReason: replayAccessReason.value,
        runCount: replayRuns.value.length,
        runsDone: replayRunsDone.value,
        runsTruncated: replayRunsTruncated.value,
        pagingError: replayPagingError.value,
        scannedCount: replayScannedCount.value,
        selectedRunKey: replaySelectedRunKey.value,
        compareRunKey: replayCompareRunKey.value,
        stepIndex: replayStepIndex.value,
        playing: replayPlaying.value,
        runStatus: replayTimeline.value?.runStatus ?? null,
        missingTerminal: replayTimeline.value?.missingTerminal ?? false,
        conflictingTerminals: replayTimeline.value?.conflictingTerminals ?? false,
        firstFailureStepIndex: replayTimeline.value?.firstFailureStepIndex ?? -1,
        unmappedCount: replayTimeline.value?.unmappedCount ?? 0,
        versionUnknownCount: replayTimeline.value?.versionUnknownCount ?? 0,
        orphanSpanCount: replayTimeline.value?.orphanSpanCount ?? 0,
        clockAnomalyCount: replayTimeline.value?.clockAnomalies?.length ?? 0,
        observedNodeIds: replayFrame.value?.observedNodeIds ?? [],
        failedNodeIds: replayFrame.value?.failedNodeIds ?? [],
        unknownNodeIds: replayFrame.value?.unknownNodeIds ?? [],
        comparisonAvailable: Boolean(replayComparison.value),
      }),
      getComparisonState: () => replayComparison.value,
      refreshReplayEnabled: () => {
        replayEnabled.value = isKnowledgeOceanRuntimeReplayEnabled()
        if (!replayEnabled.value && replayActive.value) exitReplay()
        return replayEnabled.value
      },
      loadRawBundleForTest: async (raw: unknown) => {
        const res = await loader.validateRawBundle(raw)
        if (!res.ok) {
          loadErrorCode.value = res.code
          loadError.value = res.message
          return { ok: false, code: res.code }
        }
        applyLoadedBundle(res.bundle)
        return { ok: true }
      },
    }
  }

  void loadOceanView('business')
})

onBeforeUnmount(() => {
  isDisposed = true
  activeAbort?.abort()
  summaryAbort?.abort()
  summaryLoader.invalidate()
  resetCompositionMemory()
  clearReplayData('unmount')
  if (storageChangeListener && typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.removeListener(storageChangeListener as Parameters<typeof chrome.storage.onChanged.removeListener>[0])
    storageChangeListener = null
  }
  clearHoldTimer()
  resetSidebarHoldState()
  resizeObserver?.disconnect()
  resizeObserver = null
  reducedMotionMq?.removeEventListener?.('change', onReducedMotionChange)
  window.removeEventListener('keydown', onWindowKeyDown)
  window.removeEventListener('blur', onWindowBlur)
  window.removeEventListener('pointerup', onStagePointerUp)
  window.removeEventListener('storage', onWindowStorage)
  unsubscribeGateChange?.()
  unsubscribeGateChange = null
  document.removeEventListener('visibilitychange', onVisibilityChange)
  unsubscribeController?.()
  unsubscribeController = null
  disposeEngine()
  const win = window as unknown as Record<string, unknown>
  delete win.__PATMAIL_KNOWLEDGE_OCEAN_DIAG__
  if (E2E_TEST_HOOKS_ENABLED) {
    delete win.__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__
  }
})
</script>

<template>
  <div
    class="ko-explorer-root"
    :class="{ 'is-left-collapsed': leftCollapsed, 'is-right-collapsed': rightCollapsed }"
    data-testid="ko-explorer-root"
  >
    <!-- Compact Top Bar -->
    <header class="ko-topbar">
      <div class="ko-topbar-left">
        <button
          type="button"
          class="ko-btn ko-btn-back"
          data-testid="ko-back-workbench"
          @click="requestExitComposition('workbench')"
        >返回工作台</button>
        <strong class="ko-title">知识海洋探索</strong>
        <span class="ko-static-badge" data-testid="ko-static-badge">
          静态代码依赖 · 只读
          <template v-if="domainView">
            · {{ domainView.manifest.sourceCommit.slice(0, 8) }} · {{ domainView.projection.visibleNodes.length }} 节点
          </template>
        </span>
      </div>
      <div class="ko-topbar-right">
        <button
          type="button"
          class="ko-btn"
          :class="{ 'is-active': viewMode === 'business' }"
          data-testid="ko-view-business"
          @click="loadOceanView('business')"
        >业务视图</button>
        <button
          type="button"
          class="ko-btn"
          :class="{ 'is-active': viewMode === 'engineering' }"
          data-testid="ko-view-engineering"
          @click="loadOceanView('engineering')"
        >工程视图</button>
        <input
          type="search"
          class="ko-search"
          data-testid="ko-explorer-search"
          aria-label="搜索工作流或资产"
          placeholder="搜索工作流、资产或 ID…"
          :value="uiState?.searchQuery ?? ''"
          @input="controller?.setSearchQuery(($event.target as HTMLInputElement).value)"
        />
        <select
          class="ko-select"
          data-testid="ko-quality-select"
          aria-label="渲染画质"
          :value="qualityMode"
          @change="onQualityChange"
        >
          <option value="cinema">流畅画质</option>
          <option value="balanced">均衡画质</option>
          <option value="eco">节能模式</option>
          <option value="fallback">2D 兼容</option>
        </select>
        <button
          type="button"
          class="ko-btn"
          data-testid="ko-toggle-unverified"
          :class="{ 'is-active': uiState?.includeUnverified }"
          :aria-pressed="Boolean(uiState?.includeUnverified)"
          @click="controller?.setIncludeUnverified(!uiState?.includeUnverified)"
        >待核验层</button>
        <button
          type="button"
          class="ko-btn"
          data-testid="ko-reset-camera"
          @click="controller?.resetCamera()"
        >重置视角</button>
        <button
          type="button"
          class="ko-btn ko-btn-sm"
          data-testid="ko-toggle-left"
          :aria-expanded="!leftCollapsed"
          @click="leftCollapsed = !leftCollapsed"
        >
          {{ leftCollapsed ? '展开左栏' : '收起左栏' }}
        </button>
        <button
          type="button"
          class="ko-btn ko-btn-sm"
          data-testid="ko-toggle-right"
          :aria-expanded="!rightCollapsed"
          @click="rightCollapsed = !rightCollapsed"
        >
          {{ rightCollapsed ? '展开证据' : '收起证据' }}
        </button>
      </div>
    </header>

    <!-- Left Sidebar -->
    <aside v-show="!leftCollapsed" ref="sidebarRef" class="ko-sidebar" data-testid="ko-sidebar">
      <div v-if="replayActive" class="ko-card" data-testid="ko-sidebar-replay-runs">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:4px;">
          <div class="ko-section-label" style="margin:0;">授权运行记录（仅本机）</div>
          <button type="button" class="ko-btn ko-btn-sm" :disabled="replayLoading" @click="refreshReplayRuns">刷新</button>
        </div>
        <div v-if="replayRuns.length" class="ko-replay-run-list">
          <button
            v-for="r in replayRuns"
            :key="runKeyOf(r)"
            type="button"
            class="ko-replay-run-item"
            :class="{ 'is-active': replaySelectedRunKey === runKeyOf(r) }"
            :data-testid="`ko-sidebar-run-${r.runId}`"
            @click="onReplaySelectRun(runKeyOf(r))"
          >
            <div style="display:flex;justify-content:space-between;gap:4px;">
              <strong>{{ r.runId.length > 14 ? `${r.runId.slice(0, 12)}…` : r.runId }}</strong>
              <span style="display:flex;gap:3px;">
                <span :class="runCompletenessBadge(r).cls">{{ runCompletenessBadge(r).text }}</span>
                <span :class="r.hasFailure || r.status === 'failed' ? 'ko-badge-err' : r.status === 'success' || r.status === 'no_op' ? 'ko-badge-ok' : 'ko-badge-cond'">
                  {{ RUN_STATUS_LABELS[r.status] ?? r.status }}
                </span>
              </span>
            </div>
            <div style="font-size:10px;color:#93b4ec;">
              {{ formatRunStartedAt(r.startedAt) }} · 耗时 {{ formatRunDuration(r) }}
            </div>
            <div style="font-size:10px;color:#93b4ec;">
              {{ r.extensionVersion ? `v${r.extensionVersion}` : '无版本' }} · {{ r.installationId.slice(0, 8) }} · {{ r.eventCount }}事件
            </div>
          </button>
        </div>
        <div v-else-if="replayAccessState === 'authorized' && !replayRunsDone" style="font-size:11px;color:#fde68a;display:flex;flex-direction:column;gap:4px;">
          <span>已扫描近期 {{ replayScannedCount }} 条记录，暂未命中</span>
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            data-testid="ko-sidebar-load-more"
            :disabled="replayLoading"
            @click="fetchReplayRuns(true)"
          >继续查找更早记录</button>
        </div>
        <div v-else style="font-size:11px;color:#94a3b8;">
          {{ replayAccessState !== 'authorized' ? replayAccessReason : replayPagingError || (replayLoading ? '正在扫描…' : '暂无记录') }}
        </div>
      </div>

      <div v-if="releaseLocateResolution" class="ko-card" data-testid="ocean-release-locate-banner" role="status" style="border-color:#0f766e;margin-bottom:6px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <strong>{{ releaseLocateResolution.target.label }}</strong>
          <button type="button" class="ko-btn ko-btn-sm" data-testid="ocean-release-locate-exit" @click="exitReleaseLocate">退出候选定位</button>
        </div>
        <div style="font-size:11px;margin-top:4px;">
          已定位 {{ releaseLocateResolution.matched.length }} 项候选能力节点（仅用于审核核验，非执行授权）
        </div>
        <ul v-if="releaseLocateResolution.matched.length" style="margin:4px 0 0 14px;padding:0;font-size:11px;">
          <li v-for="m in releaseLocateResolution.matched" :key="m.stepId">
            <button type="button" class="ko-btn ko-btn-sm" @click="controller?.clickNode(m.nodeId)">
              {{ m.stepTitle }} · {{ m.capabilityId }}@v{{ m.version }}
            </button>
            <span style="margin-left:4px;opacity:0.85;">[{{ m.status }}]</span>
          </li>
        </ul>
        <div v-if="releaseLocateResolution.missing.length" data-testid="ocean-release-locate-missing" style="font-size:11px;color:#b45309;margin-top:4px;">
          当前版本无对应资产：{{ releaseLocateResolution.missing.map(ms => `${ms.stepTitle}(${ms.ref})`).join('、') }}
        </div>
      </div>

      <div v-if="trialLocateResolution" class="ko-card" data-testid="ocean-trial-path-banner" role="status" style="border-color:#7c3aed;margin-bottom:6px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <strong>{{ trialLocateResolution.target.label }}</strong>
          <button type="button" class="ko-btn ko-btn-sm" data-testid="ocean-trial-path-exit" @click="exitTrialLocate">退出试运行高亮</button>
        </div>
        <div style="font-size:11px;margin-top:4px;">
          已高亮 {{ trialLocateResolution.matched.length }} 项沙箱能力节点（独立于生产运行回放）
        </div>
        <ul v-if="trialLocateResolution.matched.length" style="margin:4px 0 0 14px;padding:0;font-size:11px;">
          <li v-for="m in trialLocateResolution.matched" :key="m.ref">
            <button type="button" class="ko-btn ko-btn-sm" @click="controller?.clickNode(m.nodeId)">
              {{ m.stepTitle ? `${m.stepTitle} · ` : '' }}{{ m.capabilityId }}@v{{ m.version }}
            </button>
            <span v-if="m.status" style="margin-left:4px;opacity:0.85;">[{{ m.status }}]</span>
          </li>
        </ul>
        <div v-if="trialLocateResolution.missing.length" data-testid="ocean-trial-path-missing" style="font-size:11px;color:#b45309;margin-top:4px;">
          当前版本无对应资产：{{ trialLocateResolution.missing.map(ms => ms.stepTitle ? `${ms.stepTitle}(${ms.ref})` : ms.ref).join('、') }}
        </div>
      </div>

      <div v-if="designLocateResolution" class="ko-card" data-testid="ko-design-locate-banner" role="status" style="border-color:#2563eb;margin-bottom:6px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <strong>设计路径 · {{ designLocateResolution.target.title }} (v{{ designLocateResolution.target.version }})</strong>
          <button type="button" class="ko-btn ko-btn-sm" data-testid="ko-design-locate-exit" @click="exitDesignLocate">退出定位</button>
        </div>
        <div style="font-size:11px;margin-top:4px;">
          已定位 {{ designLocateResolution.matched.length }} 项能力（仅表示设计依赖，非运行链路）
        </div>
        <ul v-if="designLocateResolution.matched.length" style="margin:4px 0 0 14px;padding:0;font-size:11px;">
          <li v-for="m in designLocateResolution.matched" :key="m.stepId">
            <button type="button" class="ko-btn ko-btn-sm" @click="controller?.clickNode(m.nodeId)">{{ m.title }}</button>
            <span style="opacity:0.75;margin-left:4px;">{{ m.capabilityId }}</span>
          </li>
        </ul>
        <div v-if="designLocateResolution.missing.length" data-testid="ko-design-locate-missing" style="font-size:11px;color:#b45309;margin-top:4px;">
          以下能力未在当前图谱中定位：
          <ul style="margin:2px 0 0 14px;padding:0;">
            <li v-for="ms in designLocateResolution.missing" :key="ms.stepId">
              {{ ms.title }}（{{ ms.capabilityId }}）：{{ ms.reason }}
            </li>
          </ul>
        </div>
      </div>

      <div v-if="impactAnalysisEnabled" class="ko-chip-row" role="tablist" aria-label="侧栏浏览模式" style="margin-bottom:4px;">
        <button
          type="button"
          role="tab"
          class="ko-chip"
          :class="{ 'is-active': sidebarTab === 'all' }"
          :aria-selected="sidebarTab === 'all'"
          data-testid="ko-sidebar-tab-all"
          @click="setSidebarTab('all')"
        >全部</button>
        <button
          type="button"
          role="tab"
          class="ko-chip"
          :class="{ 'is-active': sidebarTab === 'assets' }"
          :aria-selected="sidebarTab === 'assets'"
          data-testid="ko-sidebar-tab-assets"
          @click="setSidebarTab('assets')"
        >资产</button>
        <button
          v-if="changeSummaryEnabled"
          type="button"
          role="tab"
          class="ko-chip"
          :class="{ 'is-active': sidebarTab === 'changes' }"
          :aria-selected="sidebarTab === 'changes'"
          data-testid="ko-sidebar-tab-changes"
          @click="setSidebarTab('changes')"
        >本次变更</button>
        <button
          v-if="compositionEnabled"
          type="button"
          role="tab"
          class="ko-chip"
          :class="{ 'is-active': sidebarTab === 'capabilities' }"
          :aria-selected="sidebarTab === 'capabilities'"
          data-testid="ko-sidebar-tab-capabilities"
          @click="setSidebarTab('capabilities')"
        >能力</button>
      </div>

      <KnowledgeOceanCapabilityCatalog
        v-if="compositionEnabled && sidebarTab === 'capabilities' && compositionCatalog"
        v-model:search-query="compositionSearchQuery"
        v-model:filter-mode="compositionCatalogFilter"
        :entries="compositionCatalog.entries"
        :selected-capability-id="compositionSelectedCapId"
        @inspect="onCompositionInspect"
        @add="onCompositionAddCapability"
        @clear-search="compositionSearchQuery = ''"
      />

      <div v-show="sidebarTab !== 'changes' && sidebarTab !== 'capabilities'" v-if="domainView && domainView.categories.length" class="ko-section-label">业务分区</div>
      <div v-show="sidebarTab !== 'capabilities'" v-if="domainView" class="ko-chip-row">
        <button
          type="button"
          class="ko-chip"
          :class="{ 'is-active': !uiState?.categoryFilter }"
          @click="controller?.setCategoryFilter('')"
        >全部</button>
        <button
          v-for="cat in domainView.categories"
          :key="cat"
          type="button"
          class="ko-chip"
          :data-testid="`ko-cat-${cat}`"
          :class="{ 'is-active': uiState?.categoryFilter === cat }"
          @click="controller?.setCategoryFilter(cat)"
        >{{ categoryLabel(cat) }}</button>
      </div>

      <div v-show="sidebarTab === 'all'" class="ko-section-label">工作流（{{ workflowRows.length }} · 按住预览 / 点击固定）</div>
      <div v-show="sidebarTab === 'all'" class="ko-list" data-testid="ko-workflow-list">
        <div
          v-for="wf in workflowRows"
          :key="wf.id"
          class="ko-list-row"
          :class="{
            'is-active': uiState?.lockedNodeId === wf.id,
            'is-held': uiState?.heldWorkflowId === wf.id,
          }"
        >
          <button
            type="button"
            class="ko-row-main"
            :data-testid="`ko-wf-${wf.id.replace(/^workflow:/, '')}`"
            @pointerdown="onWorkflowPointerDown(wf.id, $event)"
            @pointerup="onWorkflowPointerUp(wf.id, $event)"
            @pointercancel="onStagePointerCancel()"
            @click="onWorkflowClick(wf.id)"
            @keydown="onWorkflowKeyDown(wf.id, $event)"
            @keyup="onWorkflowKeyUp"
          >{{ wf.label }}</button>
          <button
            type="button"
            class="ko-pin-btn"
            :class="{ 'is-pinned': uiState?.lockedNodeId === wf.id }"
            :data-testid="`ko-pin-${wf.id.replace(/^workflow:/, '')}`"
            @click.stop="uiState?.lockedNodeId === wf.id ? controller?.unpin() : controller?.pinNode(wf.id)"
          >{{ uiState?.lockedNodeId === wf.id ? '取消' : '固定' }}</button>
        </div>
        <p v-if="!loading && workflowRows.length === 0" class="ko-notice-banner">无匹配工作流</p>
      </div>

      <div v-show="sidebarTab !== 'changes' && sidebarTab !== 'capabilities'" class="ko-section-label">共享资产（点击反查引用工作流）</div>
      <div v-if="sidebarTab === 'assets' && impactAnalysisEnabled" class="ko-asset-filters" data-testid="ko-asset-filters">
        <select v-model="assetKindFilter" class="ko-select ko-select-sm" data-testid="ko-asset-kind-filter" aria-label="资产类型筛选">
          <option value="">全部类型</option>
          <option v-for="k in assetKindOptions" :key="k" :value="k">{{ KIND_LABELS[k] ?? k }}</option>
        </select>
        <select v-model="assetCredibilityFilter" class="ko-select ko-select-sm" data-testid="ko-asset-credibility-filter" aria-label="可信度筛选">
          <option value="all">全部等级</option>
          <option value="confirmed">仅确定</option>
          <option value="conditional">含条件</option>
        </select>
        <label class="ko-filter-check">
          <input v-model="assetSharedOnly" type="checkbox" data-testid="ko-asset-shared-only" />
          仅共享(≥2)
        </label>
        <label v-if="impactSummary" class="ko-filter-check">
          <input v-model="assetChangedOnly" type="checkbox" data-testid="ko-asset-changed-only" />
          仅变更
        </label>
      </div>
      <div v-show="sidebarTab !== 'changes' && sidebarTab !== 'capabilities'" class="ko-list" data-testid="ko-asset-list">
        <div
          v-for="asset in sharedAssetRows"
          :key="asset.id"
          class="ko-list-row"
          :class="{ 'is-active': uiState?.lockedNodeId === asset.id }"
        >
          <button
            type="button"
            class="ko-row-main"
            :data-testid="`ko-asset-${asset.id}`"
            @click="controller?.clickNode(asset.id)"
          >{{ asset.disambiguatedLabel }}</button>
          <span v-if="asset.isChanged" class="ko-badge-cond" style="font-size:9px;">变</span>
          <span class="ko-chip" style="pointer-events:none;font-size:10px;">
            {{ asset.reverseWorkflowCount }}
          </span>
        </div>
        <div v-if="!loading && sharedAssetRows.length === 0" class="ko-notice-banner">
          <div>无匹配资产</div>
          <button type="button" class="ko-btn ko-btn-sm" style="margin-top:4px;" @click="clearFilters">清除筛选</button>
        </div>
      </div>

      <div v-if="sidebarTab === 'changes'" class="ko-card" data-testid="ko-changes-panel">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:4px;">
          <div class="ko-section-label" style="margin:0;">本次变更回归建议</div>
          <button
            v-if="impactSummaryStatus === 'ok' && impactSummary"
            type="button"
            class="ko-btn ko-btn-sm"
            data-testid="ko-copy-regression-summary"
            @click="onCopyRegressionSummary"
          >复制脱敏建议</button>
        </div>
        <div v-if="impactSummaryStatus === 'loading'" class="ko-notice-banner" data-testid="ko-changes-loading" role="status">
          正在核验来源…
        </div>
        <div v-else-if="impactSummaryStatus === 'mismatch'" class="ko-error-banner" data-testid="ko-changes-mismatch" role="alert">
          <div><strong>报告与当前图谱不匹配</strong></div>
          <div>{{ impactSummaryError }}</div>
          <div style="font-size:10px;color:#cbd5e1;margin-top:4px;">已拦截展示与复制；静态反查与二维/三维视图仍可正常使用。</div>
        </div>
        <div v-else-if="impactSummaryStatus === 'invalid'" class="ko-error-banner" data-testid="ko-changes-invalid" role="alert">
          <div><strong>报告校验未通过</strong></div>
          <div>{{ impactSummaryError }}</div>
          <div style="font-size:10px;color:#cbd5e1;margin-top:4px;">已拦截展示与复制；静态反查与二维/三维视图仍可正常使用。</div>
        </div>
        <div v-else-if="impactSummaryStatus !== 'ok' || !impactSummary" class="ko-notice-banner" data-testid="ko-changes-not-provided">
          未提供对照快照，当前仍可进行静态反查与复用检索。
        </div>
        <div v-else class="ko-list" data-testid="ko-regression-list">
          <div style="font-size:10px;color:#93b4ec;">
            基线 {{ (impactSummary.baseCommit ?? 'none').slice(0, 8) }} → {{ (impactSummary.headCommit ?? 'none').slice(0, 8) }}
            · {{ impactSummary.totalChangedFiles }} 文件
          </div>
          <div
            v-if="impactSummary.coverageStatus === 'partial' || impactSummary.gaps.length > 0"
            class="ko-cap-banner"
            data-testid="ko-changes-partial-banner"
            role="status"
          >
            <div><strong>覆盖有限，仍需人工核对</strong></div>
            <div v-for="(gap, gIdx) in impactSummary.gaps.slice(0, 6)" :key="gIdx" style="font-size:10px;margin-top:2px;">• {{ gap }}</div>
          </div>
          <div v-if="impactSummary.byWorkflow.length === 0" class="ko-notice-banner" data-testid="ko-changes-empty">
            <div><strong>当前范围未发现可证实的工作流</strong></div>
            <div style="font-size:10px;margin-top:4px;">空静态结果不代表无需回归，请结合比较范围与覆盖说明人工核对。</div>
          </div>
          <div v-for="row in impactSummary.byWorkflow" :key="row.workflowId" class="ko-card" style="padding:6px;">
            <button
              type="button"
              class="ko-link-btn ko-regression-row-btn"
              :aria-expanded="expandedRegressionWfId === row.workflowId"
              @click="expandedRegressionWfId = expandedRegressionWfId === row.workflowId ? '' : row.workflowId"
            >
              <span class="ko-regression-row-title">{{ row.label }}</span>
              <span class="ko-regression-row-meta">
                <span class="ko-badge-cond">{{ formatPriorityLabelZh(row.priority) }}</span>
                <span class="ko-badge-count">
                  {{ row.reasonCount > row.reasons.length ? `已显示 ${row.reasons.length} / ${row.reasonCount} 条` : `${row.reasonCount} 条原因` }}
                </span>
              </span>
            </button>
            <div v-if="expandedRegressionWfId === row.workflowId" style="margin-top:4px;font-size:10px;">
              <div>测试状态：{{ row.testStatus }}</div>
              <div
                v-if="row.reasonCount > row.reasons.length"
                class="ko-cap-banner"
                data-testid="ko-reason-truncated-notice"
                style="margin:4px 0;font-size:10px;"
              >
                已显示 {{ row.reasons.length }} / {{ row.reasonCount }} 条原因，其余 {{ row.reasonCount - row.reasons.length }} 条请运行 ocean:impact 查看完整报告。
              </div>
              <div v-for="r in row.reasons" :key="r.seedId" style="margin-top:3px;">
                <div>{{ formatReasonLabelZh(r) }}</div>
                <div class="ko-mono ko-regression-reason-path" style="color:#93b4ec;">
                  <span v-if="r.kind === 'edge_removed' || r.side === 'base_only'" data-testid="ko-reason-base-only">
                    旧版已删除调用点（仅旧版存在）· {{ r.edgeId ?? r.nodeId ?? r.seedId }}
                  </span>
                  <button
                    v-else-if="isReasonNodeVisible(r.nodeId)"
                    type="button"
                    class="ko-inline-node"
                    @click="controller?.pinNode(r.nodeId!)"
                  >{{ r.nodeId }}</button>
                  <span v-else data-testid="ko-reason-node-missing">
                    {{ r.filePath ?? r.edgeId ?? r.nodeId ?? r.seedId }}（不在当前视图可见节点内）
                  </span>
                </div>
              </div>
              <details style="margin-top:4px;color:#94a3b8;">
                <summary>技术明细</summary>
                <div class="ko-mono">优先级代码：{{ row.priority }} · {{ row.workflowId }}</div>
              </details>
            </div>
          </div>
          <div v-if="copyFeedback" style="color:#86efac;font-size:10px;">{{ copyFeedback }}</div>
        </div>
      </div>

      <div v-if="uiState?.includeUnverified && domainView" class="ko-card" data-testid="ko-unverified-panel">
        <span class="ko-badge-unv">待核验 / 未绑定层</span>
        <div>未绑定能力：{{ domainView.projection.unboundCapabilities.length }} 项</div>
        <div>未核验候选边：{{ domainView.projection.unverifiedLinks.length }} 条</div>
      </div>
    </aside>

    <!-- Center 3D / 2D Stage -->
    <main ref="stageRef" class="ko-stage" data-testid="ko-stage">
      <div v-if="loading" class="ko-loading-overlay" role="status">正在校验并加载知识海洋静态依赖包…</div>
      <div
        v-else-if="loadError && !domainView"
        class="ko-loading-overlay"
        data-testid="ko-stage-load-error"
        role="alert"
      >
        <div class="ko-card" style="max-width:420px;gap:8px;">
          <strong>加载失败（{{ loadErrorCode }}）</strong>
          <div>{{ loadError }}</div>
          <div style="display:flex;gap:8px;">
            <button type="button" class="ko-btn ko-btn-sm" @click="loadOceanView(viewMode, true)">重试加载</button>
            <button type="button" class="ko-btn ko-btn-sm ko-btn-back" @click="requestExitComposition('workbench')">返回工作台</button>
          </div>
        </div>
      </div>
      <div
        v-else-if="!loadError && domainView && domainView.projection.visibleNodes.length === 0"
        class="ko-loading-overlay"
        data-testid="ko-empty-bundle"
        role="status"
      >当前静态快照为空（0 个可见节点）</div>

      <KnowledgeOceanFallback2D
        v-if="useFallback2D && domainView && uiState"
        :domain-view="domainView"
        :highlight="uiState.highlight"
        :camera="uiState.camera"
        :search-match-ids="searchMatchIds"
        :include-unverified="uiState.includeUnverified"
        :runtime-overlay="replayVisualOverlay"
        :composition-overlay="compositionVisualOverlay"
        :reason="webglFallbackReason"
        :webgl-available="true"
        @retry3d="retry3D"
        @node-click="(id, dist) => controller?.clickNode(id, { dragDistancePx: dist })"
        @node-hover="id => controller?.hover(id)"
        @camera-delta="onFallbackCameraDelta"
        @labels-updated="handleLabelsUpdated"
        @composition-projection-updated="handleCompositionProjectionUpdated"
      />
      <canvas
        v-else
        ref="canvasRef"
        class="ko-canvas"
        data-testid="ko-explorer-canvas"
        tabindex="0"
        aria-label="知识海洋三维依赖视图"
        @pointerdown="onStagePointerDown"
        @pointermove="onStagePointerMove"
        @pointerup="onStagePointerUp"
        @pointercancel="onStagePointerCancel"
        @lostpointercapture="onStagePointerCancel"
        @contextmenu.prevent
        @wheel="onStageWheel"
      />

      <!-- Pure-text screen-space label overlay (zero v-html) -->
      <div class="ko-label-layer" aria-hidden="true">
        <div
          v-for="lbl in visibleLabels"
          :key="lbl.nodeId"
          class="ko-label"
          :class="{
            'is-workflow': lbl.kind === 'workflow',
            'is-category': lbl.kind === 'category',
            'is-focus': lbl.isFocus,
            'is-locked': lbl.isLocked,
          }"
          :style="{ left: `${lbl.x}px`, top: `${lbl.y}px` }"
        >{{ lbl.text }}</div>
      </div>

      <!-- Dense-area pick candidate list -->
      <div v-if="pickCandidates.length > 1" class="ko-candidate-picker" data-testid="ko-candidate-picker">
        <div class="ko-section-label">密集区域候选（{{ pickCandidates.length }}）</div>
        <button
          v-for="c in pickCandidates"
          :key="c.nodeId"
          type="button"
          class="ko-link-btn"
          @click="controller?.clickNode(c.nodeId); pickCandidates = []"
        >{{ nodeShortLabel(c.nodeId) }}</button>
      </div>

      <KnowledgeOceanReplayBar
        v-if="replayActive"
        :workflow-id="replayWorkflowId"
        :replay-state="replayState"
        :access-state="replayAccessState"
        :access-reason="replayAccessReason"
        :loading="replayLoading"
        :runs="replayRuns"
        :runs-done="replayRunsDone"
        :runs-truncated="replayRunsTruncated"
        :partially-expired="replayRunsPartiallyExpired"
        :paging-error="replayPagingError"
        :scanned-count="replayScannedCount"
        :pages-scanned="replayPagesScanned"
        :selected-run-key="replaySelectedRunKey"
        :compare-run-key="replayCompareRunKey"
        :timeline="replayTimeline"
        :step-index="replayStepIndex"
        :current-step="replayFrame?.currentStep ?? null"
        :gap-before-current-ms="replayFrame?.gapBeforeCurrentMs ?? 0"
        :playing="replayPlaying"
        :speed="replaySpeed"
        @select-run="onReplaySelectRun"
        @select-compare="onReplaySelectCompare"
        @load-more-runs="fetchReplayRuns(true)"
        @retry-more="fetchReplayRuns(true)"
        @refresh="refreshReplayRuns"
        @toggle-play="toggleReplayPlay"
        @prev="onReplayScrub(replayStepIndex - 1)"
        @next="onReplayScrub(replayStepIndex + 1)"
        @scrub="onReplayScrub"
        @set-speed="s => { replaySpeed = s; if (replayPlaying) { stopReplayPlayback(); replayPlaying = true; replayState = 'playing'; scheduleReplayTick() } }"
        @jump-failure="onReplayJumpFailure"
        @exit="exitReplay"
      />

      <!-- Shared 2D/3D Composition Preview Step Marker Layer (priority over ordinary labels) -->
      <div
        v-if="compositionEnabled && compositionActive && !replayActive && compositionVisualOverlay?.active"
        class="ko-composition-marker-layer"
        data-testid="ko-composition-marker-layer"
      >
        <svg class="ko-composition-svg" aria-hidden="true">
          <defs>
            <marker id="ko-comp-arrow-ok" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#34d399" />
            </marker>
            <marker id="ko-comp-arrow-review" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#fbbf24" />
            </marker>
            <marker id="ko-comp-arrow-err" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#f87171" />
            </marker>
            <marker id="ko-comp-arrow-preview" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#7dd3fc" />
            </marker>
          </defs>
          <!-- Leader lines connecting offset markers to their real graph anchors -->
          <line
            v-for="m in compositionProjection.markers"
            :key="`ldr-${m.stepId}`"
            :x1="m.anchorX"
            :y1="m.anchorY"
            :x2="m.x"
            :y2="m.y"
            stroke="rgba(148, 163, 184, 0.55)"
            stroke-width="1.2"
            stroke-dasharray="3 3"
          />
          <!-- Directional arcs (solid confirmed, dashed preview/review) -->
          <path
            v-for="l in compositionProjection.links"
            :key="`arc-${l.id}`"
            :d="`M ${l.x1} ${l.y1} Q ${l.cx} ${l.cy} ${l.x2} ${l.y2}`"
            fill="none"
            :stroke="l.color"
            :stroke-width="l.isHighlighted ? 2.4 : 1.4"
            :stroke-dasharray="l.dashed ? '6 4' : undefined"
            :stroke-opacity="l.isHighlighted ? 0.92 : 0.2"
            :marker-end="l.color === '#f87171' ? 'url(#ko-comp-arrow-err)' : l.color === '#fbbf24' ? 'url(#ko-comp-arrow-review)' : l.color === '#7dd3fc' ? 'url(#ko-comp-arrow-preview)' : 'url(#ko-comp-arrow-ok)'"
          />
        </svg>
        <button
          v-for="m in compositionProjection.markers"
          :key="m.stepId"
          type="button"
          class="ko-composition-marker"
          :class="{
            'is-selected': m.isSelected,
            'is-held': m.isHeld,
            'is-review': m.status === 'review',
            'is-error': m.status === 'error',
            'is-blocked': m.status === 'blocked',
            'is-dimmed': !m.isHighlighted,
          }"
          :style="{ left: `${m.x}px`, top: `${m.y}px` }"
          :data-testid="`ko-composition-marker-${m.stepId}`"
          :data-step-order="m.order"
          :data-highlighted="String(m.isHighlighted)"
          @click="onCompositionSelectStep(m.stepId)"
          @pointerdown="compositionHeldStepId = m.stepId; syncDiagnostics()"
          @pointerup="compositionHeldStepId = null; syncDiagnostics()"
          @pointercancel="compositionHeldStepId = null; syncDiagnostics()"
          @lostpointercapture="compositionHeldStepId = null; syncDiagnostics()"
          @blur="compositionHeldStepId = null; syncDiagnostics()"
          @keydown.space.prevent="compositionHeldStepId = m.stepId; syncDiagnostics()"
          @keyup.space.prevent="compositionHeldStepId = null; syncDiagnostics()"
        >
          <span class="ko-composition-marker-num">{{ m.order }}</span>
          <span>{{ m.title }}</span>
          <span v-if="m.status === 'error' || m.status === 'blocked'" style="color:#fca5a5;">×</span>
          <span v-else-if="m.status === 'review'" style="color:#fde68a;">?</span>
        </button>
        <div
          v-for="bl in compositionProjection.brokenLinks"
          :key="`brk-${bl.id}`"
          class="ko-composition-broken-tag"
          :style="{ left: `${bl.x}px`, top: `${bl.y}px` }"
          :data-testid="`ko-composition-broken-${bl.toStepId}`"
        >× 失去来源</div>
      </div>

      <!-- Unified Dirty-Draft Exit Confirmation (topbar back, step bar exit, Esc, route leave) -->
      <div
        v-if="compositionExitConfirmTarget"
        class="ko-composition-exit-modal"
        data-testid="ko-composition-exit-confirm"
        role="alertdialog"
        aria-label="确认放弃未保存的预演草稿"
      >
        <div>当前有未保存的内存预演草稿（刷新后不会保留），确认放弃并{{ compositionExitConfirmTarget === 'workbench' ? '返回工作台' : '结束预演' }}？</div>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button
            type="button"
            class="ko-btn ko-btn-sm"
            data-testid="ko-composition-confirm-discard"
            @click="confirmDiscardComposition"
          >放弃预演</button>
          <button
            type="button"
            class="ko-btn ko-btn-sm is-active"
            data-testid="ko-composition-continue-edit"
            @click="cancelExitComposition"
          >继续编辑</button>
        </div>
      </div>

      <KnowledgeOceanCompositionBar
        v-if="compositionEnabled && compositionActive && !replayActive"
        :draft="compositionDraft"
        :assessment="compositionAssessment"
        :overlay-steps="compositionVisualOverlay?.steps ?? []"
        :selected-step-id="compositionSelectedStepId"
        :held-step-id="compositionHeldStepId"
        :camera-focused="compositionCameraFocused"
        :handoff-enabled="handoffEnabled"
        :move-error="compositionMoveError"
        :pending-remove="compositionPendingRemove"
        @select-step="onCompositionSelectStep"
        @hold-step="id => { compositionHeldStepId = id; syncDiagnostics() }"
        @release-step="() => { compositionHeldStepId = null; syncDiagnostics() }"
        @move-step="onCompositionMoveStep"
        @duplicate-step="onCompositionDuplicateStep"
        @remove-step="onCompositionRemoveStep"
        @confirm-remove="onCompositionConfirmRemove"
        @cancel-remove="onCompositionCancelRemove"
        @clear-move-error="compositionMoveError = ''"
        @toggle-focus="toggleCompositionFocusCamera"
        @open-handoff="openHandoffReview"
        @undo="onCompositionUndo"
        @redo="onCompositionRedo"
        @exit="requestExitComposition('composition')"
      />

      <div v-show="!replayActive" class="ko-hud-bottom">
        <span>拖拽旋转 · Shift/右键平移 · 滚轮缩放 · 短按锁定 · 长按临时光路 · 实线: 确定依赖 · 虚线: 条件依赖 · Esc 退出</span>
        <span v-if="hiddenLabelCount > 0">已折叠 {{ hiddenLabelCount }} 个重叠标签</span>
      </div>
    </main>

    <!-- Right Evidence Inspector -->
    <aside v-show="!rightCollapsed" class="ko-inspector" data-testid="ko-inspector">
      <div v-if="loadError" class="ko-error-banner" data-testid="ko-load-error" role="alert">
        <div><strong>加载/校验失败（{{ loadErrorCode }}）</strong></div>
        <div>{{ loadError }}</div>
        <div v-if="rolledBackFromNotice" style="margin-top:4px;color:#fde68a;">{{ rolledBackFromNotice }}</div>
        <div style="display:flex;gap:6px;margin-top:6px;">
          <button type="button" class="ko-btn ko-btn-sm" @click="loadOceanView(viewMode, true)">重试加载</button>
          <button type="button" class="ko-btn ko-btn-sm ko-btn-back" @click="requestExitComposition('workbench')">返回工作台</button>
        </div>
      </div>

      <div v-if="uiState?.notice" class="ko-notice-banner">{{ uiState.notice }}</div>

      <div v-if="lockedNodeHiddenByFilter" class="ko-cap-banner" data-testid="ko-locked-hidden-banner" role="status">
        <div>当前锁定目标已被搜索/分类筛选隐藏</div>
        <button type="button" class="ko-btn ko-btn-sm" style="margin-top:4px;" data-testid="ko-clear-filters" @click="clearFilters">
          清除筛选
        </button>
      </div>

      <div v-if="compositionNotice" class="ko-error-banner" role="alert">{{ compositionNotice }}</div>

      <KnowledgeOceanHandoffReview
        v-if="handoffEnabled && handoffReviewOpen && compositionHandoffReview"
        :review="compositionHandoffReview"
        :busy="props.handoffBusy"
        :submit-error="props.handoffSubmitError"
        @close="closeHandoffReview"
        @recheck="onHandoffRecheck"
        @locate="onHandoffLocate"
        @submit="onHandoffSubmit"
      />

      <KnowledgeOceanCompositionInspector
        v-else-if="compositionEnabled && compositionActive && compositionCatalog"
        :catalog-index="compositionCatalog"
        :draft="compositionDraft"
        :assessment="compositionAssessment"
        :selected-capability="compositionSelectedCapability"
        :selected-step="compositionSelectedStep"
        :selected-output-key="compositionSelectedOutputKey"
        :view-mode="viewMode"
        @select-output="k => { compositionSelectedOutputKey = k }"
        @preview-candidate="c => { compositionPreviewCandidate = c }"
        @add-input="onCompositionAddInput"
        @bind-param="onCompositionBindParam"
        @unbind-param="onCompositionUnbindParam"
        @set-output-fields="onCompositionSetOutputFields"
        @connect-candidate="onCompositionConnectCandidate"
        @add-capability="onCompositionAddCapability"
        @select-step="onCompositionSelectStep"
      />

      <template v-else-if="focusNode && uiState && domainView">
        <div class="ko-card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <strong style="font-size:13px;">{{ focusNode.label }}</strong>
            <span class="ko-badge-ok">{{ KIND_LABELS[focusNode.kind] ?? focusNode.kind }}</span>
          </div>
          <div class="ko-mono">{{ focusNode.id }}</div>
          <div style="color:#9db4e6;font-size:11px;">
            分区：{{ categoryLabel(focusNode.categoryId) }} · 状态：{{ uiState.highlight.mode === 'held' ? '临时聚焦' : uiState.highlight.mode === 'locked' ? '已锁定' : '悬停预览' }}
            · 仅静态代码依赖
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:2px;">
            <button
              v-if="replayEnabled && focusNode.kind === 'workflow'"
              type="button"
              class="ko-btn ko-btn-sm"
              :class="{ 'is-active': replayActive }"
              data-testid="ko-enter-replay"
              @click="replayActive ? exitReplay() : enterReplay(focusNode.id)"
            >{{ replayActive ? '退出回放' : '运行回放' }}</button>
            <button type="button" class="ko-btn ko-btn-sm" data-testid="ko-focus-camera" @click="focusCameraOnNode(focusNode.id)">
              定位视角
            </button>
            <button v-if="uiState.lockedNodeId" type="button" class="ko-btn ko-btn-sm" @click="controller?.unpin()">
              解除锁定 (Esc)
            </button>
            <button
              v-if="previousAssetId && !activeAssetImpactDetail"
              type="button"
              class="ko-btn ko-btn-sm"
              data-testid="ko-return-prev-asset"
              @click="onReturnPreviousAsset"
            >← 返回原资产</button>
          </div>
        </div>

        <!-- Phase 14.3 Runtime Evidence (strictly current workflow + current run) -->
        <div v-if="replayActive" class="ko-card" data-testid="ko-runtime-evidence-panel">
          <div class="ko-section-label" style="margin:0;">本次运行证据（仅当前工作流与本次运行）</div>
          <template v-if="replayTimeline">
            <div style="font-size:11px;color:#cbd5e1;">
              状态：<strong>{{ replayTimeline.runStatusLabel }}</strong>
              <template v-if="replayTimeline.extensionVersion"> · v{{ replayTimeline.extensionVersion }}</template>
              · 终端：{{ replayTimeline.terminalIds.map(t => t.slice(0, 8)).join(', ') }}
            </div>
            <div style="font-size:11px;color:#93b4ec;">
              已映射 {{ replayTimeline.mappedCount }} · 无法映射 {{ replayTimeline.unmappedCount }} · 重试 {{ replayTimeline.retryCount }} · 失败 {{ replayTimeline.failedCount }}
            </div>
            <div v-if="unmappedReasonSummary.length" style="font-size:10px;color:#fde68a;display:flex;flex-wrap:wrap;gap:4px;" data-testid="ko-unmapped-reason-summary">
              <span v-for="item in unmappedReasonSummary" :key="item.reason" class="ko-badge-cond">
                {{ item.label }}: {{ item.count }}
              </span>
            </div>
            <div v-if="replayTimelinePreviewSteps.length" style="display:flex;flex-direction:column;gap:2px;max-height:140px;overflow:auto;margin-top:4px;" data-testid="ko-runtime-step-timeline">
              <button
                v-for="s in replayTimelinePreviewSteps"
                :key="s.eventId"
                type="button"
                class="ko-link-btn"
                :class="{ 'is-active': replayStepIndex === s.index }"
                style="padding:3px 6px;font-size:10px;display:flex;justify-content:space-between;gap:4px;"
                @click="onReplayScrub(s.index)"
              >
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                  #{{ s.index + 1 }} {{ s.phaseLabel }} · {{ s.eventType }}
                </span>
                <span :class="s.phaseKind === 'failed' ? 'ko-badge-err' : s.mapping !== 'direct' ? 'ko-badge-cond' : 'ko-badge-ok'">
                  {{ s.mapping === 'direct' ? s.outcomeStatus : s.mapping }}
                </span>
              </button>
              <div v-if="replayTimeline.steps.length > 40" style="font-size:10px;color:#94a3b8;">
                仅展示前 40 / {{ replayTimeline.steps.length }} 步
              </div>
            </div>
            <div v-if="focusedRuntimeEvidence.length" style="display:flex;flex-direction:column;gap:4px;margin-top:4px;">
              <div
                v-for="ev in focusedRuntimeEvidence"
                :key="ev.eventId"
                class="ko-card"
                style="background:rgba(9,18,38,0.75);font-size:11px;"
              >
                <div style="display:flex;justify-content:space-between;gap:4px;">
                  <span>{{ ev.phaseLabel }} · {{ ev.eventType }}</span>
                  <span :class="ev.phaseKind === 'failed' ? 'ko-badge-err' : 'ko-badge-ok'">{{ ev.outcomeStatus }}</span>
                </div>
                <div class="ko-mono">{{ ev.occurredAt }} · 映射:{{ ev.mappingBasis }}</div>
                <div v-if="ev.errorCategory || ev.errorCode" style="color:#fca5a5;">
                  错误类别：{{ ev.errorCategory || 'UNKNOWN' }}<template v-if="ev.errorCode">（{{ ev.errorCode }}）</template>
                </div>
                <div style="color:#94a3b8;">尝试：{{ ev.attemptId }} · 终端：{{ ev.installationId.slice(0, 8) }}</div>
              </div>
            </div>
            <div v-else class="ko-notice-banner" style="font-size:11px;">
              当前选中节点在本次运行截止当前步骤尚无已映射事件证据。
            </div>
          </template>
          <div v-else class="ko-notice-banner" style="font-size:11px;">
            {{ replayAccessState !== 'authorized' ? replayAccessReason : '暂无可回放记录' }}
          </div>
        </div>

        <!-- Phase 14.3 Run Comparison (step-aligned, never array index) -->
        <div v-if="replayActive && replayComparison" class="ko-card" data-testid="ko-replay-comparison-panel">
          <div class="ko-section-label" style="margin:0;">运行对比（按稳定步骤对齐）</div>
          <div style="font-size:11px;display:flex;flex-direction:column;gap:2px;">
            <div>版本：{{ replayComparison.extensionVersion.base ?? '无' }} vs {{ replayComparison.extensionVersion.other ?? '无' }}</div>
            <div>完整性：A {{ formatCompletenessTags(replayComparison.completeness.base) }} · B {{ formatCompletenessTags(replayComparison.completeness.other) }}</div>
            <div>样本/状态：{{ replayComparison.eventCount.base }} ({{ replayComparison.runStatus.base }}) vs {{ replayComparison.eventCount.other }} ({{ replayComparison.runStatus.other }})</div>
            <div>可映射比例：{{ Math.round(replayComparison.mappableRatio.base * 100) }}% vs {{ Math.round(replayComparison.mappableRatio.other * 100) }}%</div>
            <div>耗时：{{ replayComparison.durationMs.comparable ? `${replayComparison.durationMs.base}ms vs ${replayComparison.durationMs.other}ms（差值 ${replayComparison.durationMs.deltaMs}ms）` : '缺少完整起止耗时' }}</div>
            <div>失败/重试/未映射：{{ replayComparison.failedCount.base }}/{{ replayComparison.retryCount.base }}/{{ replayComparison.unmappedCount.base }} vs {{ replayComparison.failedCount.other }}/{{ replayComparison.retryCount.other }}/{{ replayComparison.unmappedCount.other }}</div>
            <div v-if="replayComparison.firstDifference" style="color:#fde68a;">
              首次差异：{{ replayComparison.firstDifference.stepKey }}（{{ replayComparison.firstDifference.kind }}）
            </div>
            <div>共同步骤：{{ replayComparison.commonSteps.length }} · 仅 A 观测到：{{ replayComparison.onlyInBase.length }} · 仅 B 观测到：{{ replayComparison.onlyInOther.length }}</div>
            <div v-if="replayComparison.onlyInBase.length" style="margin-top:4px;font-size:10px;color:#bae6fd;">
              <div style="font-weight:600;">仅 A 观测到</div>
              <div v-for="s in replayComparison.onlyInBase.slice(0, 12)" :key="s.alignKey" class="ko-mono">
                {{ s.stepKey }} · {{ s.outcomeStatus }}
              </div>
              <div v-if="replayComparison.onlyInBase.length > 12" style="color:#94a3b8;">
                …其余 {{ replayComparison.onlyInBase.length - 12 }} 项
              </div>
            </div>
            <div v-if="replayComparison.onlyInOther.length" style="margin-top:4px;font-size:10px;color:#fde68a;">
              <div style="font-weight:600;">仅 B 观测到</div>
              <div v-for="s in replayComparison.onlyInOther.slice(0, 12)" :key="s.alignKey" class="ko-mono">
                {{ s.stepKey }} · {{ s.outcomeStatus }}
              </div>
              <div v-if="replayComparison.onlyInOther.length > 12" style="color:#94a3b8;">
                …其余 {{ replayComparison.onlyInOther.length - 12 }} 项
              </div>
            </div>
            <div v-if="replayComparison.commonSteps.length" style="margin-top:4px;font-size:10px;color:#cbd5e1;">
              <div style="font-weight:600;">共同步骤</div>
              <div v-for="s in replayComparison.commonSteps.slice(0, 12)" :key="s.alignKey" class="ko-mono">
                {{ s.stepKey }} · {{ s.baseStatus }}/{{ s.otherStatus }} · {{ s.baseDurationMs ?? '未知' }}ms/{{ s.otherDurationMs ?? '未知' }}ms
              </div>
              <div v-if="replayComparison.commonSteps.length > 12" style="color:#94a3b8;">
                …其余 {{ replayComparison.commonSteps.length - 12 }} 项
              </div>
            </div>
          </div>
          <div style="font-size:10px;color:#94a3b8;">{{ replayComparison.causationDisclaimer }}</div>
        </div>

        <div v-if="uiState.highlight.capped" class="ko-cap-banner" data-testid="ko-cap-banner">
          当前展示 {{ uiState.highlight.displayedLinkCount }} / 已知 {{ uiState.highlight.knownLinkCount }}（已按高亮上限裁剪）
        </div>

        <!-- Distinct metric units (never summed across units) -->
        <div v-if="focusMetrics.length" class="ko-card">
          <div class="ko-section-label" style="margin:0;">关联计量（独立单位，不混加）</div>
          <div v-for="m in focusMetrics" :key="m.id" style="font-size:11px;">
            {{ m.label }} <span class="ko-mono">{{ m.unit || 'item' }}</span>
          </div>
        </div>

        <!-- Phase 14.4 Asset Impact & Reuse Drawer (3 tabs: scope / evidence / reuse) -->
        <KnowledgeOceanImpactDrawer
          v-if="activeAssetImpactDetail"
          v-model:active-tab="impactDrawerTab"
          :detail="activeAssetImpactDetail"
          :paired-workflow-id="uiState.highlight.pairedWorkflowId ?? null"
          :previous-asset-id="previousAssetId"
          :displayed-link-count="uiState.highlight.displayedLinkCount"
          :known-link-count="uiState.highlight.knownLinkCount"
          :capped="uiState.highlight.capped"
          @hold-workflow="wfId => controller?.holdWorkflow(wfId)"
          @release-hold="controller?.releaseHold()"
          @select-node="onSelectDrawerNode"
          @return-prev="onReturnPreviousAsset"
          @copy-locator="copySafeLocator"
          @expand-more="loadOceanView('engineering')"
        />

        <!-- Reverse workflow impact (legacy summary cards preserved when drawer is disabled) -->
        <template v-if="uiState.highlight.direction === 'reverse' && !activeAssetImpactDetail">
          <div class="ko-section-label">引用工作流（{{ uiState.highlight.reverseWorkflowIds.length }}）</div>
          <div v-for="wfId in uiState.highlight.reverseWorkflowIds" :key="wfId" class="ko-card">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
              <span>{{ nodeShortLabel(wfId) }}</span>
              <button
                v-if="uiState.highlight.outOfBudgetWorkflowIds.includes(wfId)"
                type="button"
                class="ko-btn ko-btn-sm"
                :data-testid="`ko-expand-oob-${wfId}|${uiState.highlight.focusId}`"
                @click="controller?.toggleOobKey(`${wfId}|${uiState.highlight.focusId}`)"
              >{{ uiState.expandedOobKeys.includes(`${wfId}|${uiState.highlight.focusId}`) ? '收起路径' : '展开范围外路径' }}</button>
            </div>
            <div
              v-if="uiState.expandedOobKeys.includes(`${wfId}|${uiState.highlight.focusId}`)"
              class="ko-mono"
              :data-testid="`ko-oob-proof-${wfId}|${uiState.highlight.focusId}`"
            >
              <template v-if="domainView.projection.outOfBudgetPaths[`${wfId}|${uiState.highlight.focusId}`]">
                等级：{{ domainView.projection.outOfBudgetPaths[`${wfId}|${uiState.highlight.focusId}`].resolution }} ·
                边链：{{ domainView.projection.outOfBudgetPaths[`${wfId}|${uiState.highlight.focusId}`].sourceEdgeIds.join(' -> ') }}
              </template>
              <template v-else>当前可信路径未超过预置展开上限。</template>
            </div>
          </div>
        </template>

        <!-- Highlighted directed links -->
        <div class="ko-section-label">
          {{ replayActive ? '代码依据（静态关系）' : '高亮关系' }}（{{ uiState.highlight.displayedLinkCount }} / {{ uiState.highlight.knownLinkCount }}）
        </div>
        <div class="ko-list">
          <button
            v-for="link in uiState.highlight.highlightedLinks"
            :key="link.id"
            type="button"
            class="ko-link-btn"
            :data-testid="`ko-link-${link.id}`"
            @click="controller?.openProof(link.id, link.ownerWorkflowId)"
          >
            <div style="display:flex;justify-content:space-between;gap:4px;">
              <span>{{ nodeShortLabel(link.source) }} → {{ nodeShortLabel(link.target) }}</span>
              <span :class="link.isConditional ? 'ko-badge-cond' : 'ko-badge-ok'">
                {{ link.isMeasurement ? '计量' : link.isConditional ? '条件' : '确定' }}
              </span>
            </div>
            <div style="color:#93b4ec;font-size:10px;margin-top:2px;">
              所有者等级：{{ link.ownerGrade }} · 段等级：{{ link.segmentGrade }}
              <template v-if="link.hiddenNodeCount > 0"> · 折叠 {{ link.hiddenNodeCount }} 步</template>
            </div>
          </button>
        </div>

        <!-- Current-owner proof chain -->
        <div v-if="activeExpandedOwnerProof" class="ko-card" data-testid="ko-owner-proof-panel">
          <div class="ko-section-label" style="margin:0;">当前所有者证据链</div>
          <div v-if="activeExpandedOwnerProof.status === 'verified' && activeExpandedOwnerProof.proof">
            <div>等级：{{ activeExpandedOwnerProof.entry?.grade }}（根路径：{{ activeExpandedOwnerProof.entry?.rootPathGrade }} / 当前段：{{ activeExpandedOwnerProof.entry?.segmentGrade }}）</div>
            <div class="ko-mono" style="margin-top:4px;">
              {{ activeExpandedOwnerProof.proof.sourceEdgeIds.join(' -> ') }}
            </div>
            <div
              v-for="ev in activeExpandedOwnerProof.evidence"
              :key="ev.id"
              class="ko-card"
              style="margin-top:6px;background:rgba(10,20,42,0.7);"
            >
              <div class="ko-mono">{{ ev.repoRelativePath }}:{{ ev.lineStart }}-{{ ev.lineEnd }}</div>
              <div style="color:#cbd5e1;font-size:11px;">符号：{{ ev.symbol || '（无）' }}</div>
              <button
                type="button"
                class="ko-btn ko-btn-sm"
                @click="copySafeLocator(`${ev.repoRelativePath}:${ev.lineStart}-${ev.lineEnd} ${ev.symbol}`)"
              >复制安全定位</button>
            </div>
            <div v-if="copyFeedback" style="color:#86efac;font-size:11px;margin-top:4px;">{{ copyFeedback }}</div>
          </div>
          <div v-else class="ko-notice-banner">
            未提供当前所有者可验证证明（状态：{{ activeExpandedOwnerProof.status }}），不会借用其他工作流证明。
          </div>
        </div>
      </template>

      <template v-else-if="domainView">
        <div class="ko-card">
          <strong>探索概览</strong>
          <div>视图：{{ viewMode === 'business' ? '业务依赖视图' : '工程全量视图' }}</div>
          <div>可见节点：{{ domainView.projection.visibleNodes.length }}</div>
          <div>可信展示关系：{{ domainView.projection.displayLinks.length }}</div>
          <div>待核验候选：{{ domainView.projection.unverifiedLinks.length }}</div>
          <div v-if="viewMode === 'engineering'">归属边（membership）：{{ domainView.projection.membershipLinks.length }}</div>
          <div style="color:#9db4e6;font-size:11px;margin-top:4px;">
            点击或固定任意工作流可点亮真实下游依赖；点击任意共享资产可反查所有已知引用工作流。
          </div>
        </div>
      </template>
    </aside>
  </div>
</template>
