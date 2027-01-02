// Reactive application composable for Phase 14.7 Personal Workflow Designs.
// Strictly scoped by authenticated EASY connection (`buildTrustedDesignScope`).
// Never falls back to local:default, never touches ordinary catalog or recovery snapshots.

import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from 'vue'
import {
  isKnowledgeOceanDesignsEnabled,
  subscribeKnowledgeOceanGateChange,
} from '../../knowledge-ocean/explorer-gate'
import { TELEMETRY_SCOPE_EPOCH_STORAGE_KEY } from '../../telemetry/contracts/storage-keys'
import type { EasyConnectionContext } from '../../shared/connection'
import {
  computeDesignContentDigest,
  generateDesignId,
  generateOperationId,
} from '../../workflow/designs/codec'
import type {
  DesignContentV1,
  DesignHead,
  DesignLifecycle,
  DesignReceipt,
  DesignSourceProvenance,
  DesignValidationResult,
} from '../../workflow/designs/contracts'
import { diffDesignContents, type DesignDiffResult } from '../../workflow/designs/diff'
import { createIndexedDbDesignRepository } from '../../workflow/designs/indexed-db'
import type {
  DesignHeadListItem,
  DesignRepository,
  DesignVersionSummary,
} from '../../workflow/designs/repository'
import { buildTrustedDesignScope, isSessionScopeValid, type TrustedDesignScope } from '../../workflow/designs/scope'
import { broadcastDesignInvalidation, subscribeDesignInvalidation } from '../../workflow/designs/sync-channel'
import { getAuthoritativeDesignCatalog, validateDesignContent } from '../../workflow/designs/validation'
import type { HandoffMappedSession } from '../workflow-handoff/validate-and-map-handoff'
import { createDesignReviewAuthority, type DesignReviewMode } from '../workflow-designs/review-authority'
import {
  buildDesignCandidateFromEditorSession,
  buildDesignGraphLocateTarget,
  createDesignEditingSessionFromVersion,
  type DesignEditingSession,
  type DesignGraphLocateTarget,
} from '../workflow-designs/session-adapter'

export interface UsePersonalDesignsOptions {
  connection: Ref<EasyConnectionContext>
  accountEpoch?: Ref<number>
  activeRoute?: Ref<string>
  repository?: DesignRepository
}

export interface SaveReviewState {
  open: boolean
  mode: DesignReviewMode
  designId: string
  operationId: string
  ticketId: string
  title: string
  description: string
  expectedHeadVersion: number | null
  expectedRevision: number | null
  source: DesignSourceProvenance
  baseContent: DesignContentV1 | null
  candidate: DesignContentV1 | null
  validation: DesignValidationResult | null
  diff: DesignDiffResult | null
  humanConfirmed: boolean
  submitting: boolean
  error: string
  savedHead: DesignHead | null
  savedStatus: 'committed' | 'unchanged' | null
  stepIdMap: Record<string, string>
  inputIdMap: Record<string, string>
  stepProvenanceByStableId: Record<string, DesignContentV1['steps'][number]['provenance']>
  origin: 'handoff' | 'design'
}

export interface RestorePreviewState {
  open: boolean
  designId: string
  operationId: string
  ticketId: string
  targetVersion: number
  targetDigest: string
  currentHeadVersion: number
  currentRevision: number
  diff: DesignDiffResult | null
  validation: DesignValidationResult | null
  humanConfirmed: boolean
  submitting: boolean
  error: string
}

export interface ConflictState {
  designId: string
  currentHead: DesignHead
  localContent: DesignContentV1
  diff: DesignDiffResult | null
  message: string
}

export interface UnknownCommitState {
  operationId: string
  designId: string
  message: string
}

function readTelemetryScopeEpoch(): string {
  try {
    if (typeof globalThis.localStorage === 'undefined') return ''
    return globalThis.localStorage.getItem(TELEMETRY_SCOPE_EPOCH_STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

export function usePersonalDesigns(options: UsePersonalDesignsOptions) {
  const designsEnabled = ref(isKnowledgeOceanDesignsEnabled())
  const telemetryEpoch = ref(readTelemetryScopeEpoch())
  const scopeEpoch = ref(1)

  const trustedScope = computed<TrustedDesignScope | null>(() => {
    if (!designsEnabled.value) return null
    return buildTrustedDesignScope(options.connection.value, {
      accountEpoch: options.accountEpoch?.value ?? 0,
      authEpoch: scopeEpoch.value,
      telemetryScopeEpoch: telemetryEpoch.value,
    })
  })

  const repo =
    options.repository ??
    createIndexedDbDesignRepository({
      validateScopeStillActive: expected =>
        designsEnabled.value && isSessionScopeValid(expected, trustedScope.value),
    })

  const authority = createDesignReviewAuthority()

  // List state
  const listItems = shallowRef<readonly DesignHeadListItem[]>([])
  const listTotal = ref(0)
  const listPage = ref(1)
  const listPageSize = ref(20)
  const listHasMore = ref(false)
  const listLifecycle = ref<DesignLifecycle>('active')
  const listSearch = ref('')
  const listLoading = ref(false)
  const listError = ref('')
  const listLoaded = ref(false)

  // Active design editing session (strictly in-memory, never enters desk snapshot)
  const designSession = shallowRef<DesignEditingSession | null>(null)
  const designDirty = ref(false)
  const designNotice = ref('')
  const designExitConfirmOpen = ref(false)

  // Save review modal state
  const saveReview = ref<SaveReviewState>({
    open: false,
    mode: 'create',
    designId: '',
    operationId: '',
    ticketId: '',
    title: '',
    description: '',
    expectedHeadVersion: null,
    expectedRevision: null,
    source: { graphContentId: '', catalogSignature: '', rulesVersion: '' },
    baseContent: null,
    candidate: null,
    validation: null,
    diff: null,
    humanConfirmed: false,
    submitting: false,
    error: '',
    savedHead: null,
    savedStatus: null,
    stepIdMap: {},
    inputIdMap: {},
    stepProvenanceByStableId: {},
    origin: 'handoff',
  })

  // History & diff drawer state
  const historyOpen = ref(false)
  const historyHead = shallowRef<DesignHead | null>(null)
  const historyVersions = shallowRef<readonly DesignVersionSummary[]>([])
  const historyTotal = ref(0)
  const historyPage = ref(1)
  const historyHasMore = ref(false)
  const historyLoading = ref(false)
  const historyError = ref('')
  const compareFromVersion = ref<number | null>(null)
  const compareToVersion = ref<number | null>(null)
  const compareDiff = shallowRef<DesignDiffResult | null>(null)
  const compareLoading = ref(false)
  const compareError = ref('')

  // Restore preview modal state
  const restorePreview = ref<RestorePreviewState>({
    open: false,
    designId: '',
    operationId: '',
    ticketId: '',
    targetVersion: 0,
    targetDigest: '',
    currentHeadVersion: 0,
    currentRevision: 0,
    diff: null,
    validation: null,
    humanConfirmed: false,
    submitting: false,
    error: '',
  })

  // Conflict / unknown commit state
  const conflict = shallowRef<ConflictState | null>(null)
  const unknownCommit = shallowRef<UnknownCommitState | null>(null)
  const toastMessage = ref('')
  const locateTarget = shallowRef<DesignGraphLocateTarget | null>(null)

  let listSeq = 0
  let historySeq = 0
  let compareSeq = 0
  let loadSeq = 0
  let pendingInvalidation = false
  let designsTabActive = false
  let titleEditedInModal = false
  let descEditedInModal = false
  let liveContentResolver: (() => DesignContentV1 | null) | null = null
  let unsubscribeGate: (() => void) | null = null
  let unsubscribeSync: (() => void) | null = null
  let csListener: ((changes: Record<string, unknown>, area: string) => void) | null = null

  function clearAllState(reason = ''): void {
    scopeEpoch.value += 1
    authority.invalidateAll()
    listItems.value = []
    listTotal.value = 0
    listHasMore.value = false
    listLoading.value = false
    listLoaded.value = false
    listError.value = ''
    designSession.value = null
    designDirty.value = false
    designExitConfirmOpen.value = false
    designNotice.value = ''
    saveReview.value = {
      ...saveReview.value,
      open: false,
      ticketId: '',
      baseContent: null,
      candidate: null,
      validation: null,
      diff: null,
      humanConfirmed: false,
      submitting: false,
      error: '',
      savedHead: null,
      savedStatus: null,
    }
    titleEditedInModal = false
    descEditedInModal = false
    liveContentResolver = null
    historyOpen.value = false
    historyHead.value = null
    historyVersions.value = []
    historyTotal.value = 0
    historyError.value = ''
    compareDiff.value = null
    compareError.value = ''
    restorePreview.value = {
      ...restorePreview.value,
      open: false,
      ticketId: '',
      diff: null,
      validation: null,
      humanConfirmed: false,
      submitting: false,
      error: '',
    }
    conflict.value = null
    unknownCommit.value = null
    toastMessage.value = reason
    locateTarget.value = null
  }

  function isCurrent(epoch: number, scopeKey: string): boolean {
    const cur = trustedScope.value
    return epoch === scopeEpoch.value && Boolean(cur && cur.scopeKey === scopeKey) && designsEnabled.value
  }

  async function refreshList(resetPage = false): Promise<void> {
    const scope = trustedScope.value
    if (!scope) {
      listItems.value = []
      listTotal.value = 0
      listHasMore.value = false
      listLoaded.value = false
      return
    }
    if (resetPage) listPage.value = 1
    const epoch = scopeEpoch.value
    const seq = ++listSeq
    listLoading.value = true
    listError.value = ''
    try {
      const res = await repo.list(scope, {
        lifecycle: listLifecycle.value,
        search: listSearch.value,
        page: listPage.value,
        pageSize: listPageSize.value,
      })
      if (!isCurrent(epoch, scope.scopeKey) || seq !== listSeq) return
      if (!res.ok) {
        listError.value = res.message
        return
      }
      listItems.value = res.data.items
      listTotal.value = res.data.total
      listHasMore.value = res.data.hasMore
      listLoaded.value = true
    } finally {
      if (epoch === scopeEpoch.value && seq === listSeq) {
        listLoading.value = false
      }
    }
  }

  function openSaveReviewFromHandoff(
    editor: HandoffMappedSession,
    titleOverride?: string,
    getLiveContent?: () => DesignContentV1 | null,
  ): void {
    const scope = trustedScope.value
    if (!scope) {
      toastMessage.value = '请先登录有效的知易通账号后再保存设计。'
      return
    }
    const built = buildDesignCandidateFromEditorSession(editor, {
      title: titleOverride ?? editor.workflow.label,
    })
    const catalogIndex = getAuthoritativeDesignCatalog()
    const validation = validateDesignContent(built.content, {
      catalogIndex,
      requireZeroReview: true,
      brokenBindingCount: built.brokenBindingMessages.length,
      brokenBindingMessages: built.brokenBindingMessages,
    })
    const designId = generateDesignId()
    const operationId = generateOperationId()
    const source: DesignSourceProvenance = {
      graphContentId: editor.graphContentId,
      catalogSignature: catalogIndex.registrySignature,
      rulesVersion: catalogIndex.rulesVersion,
    }
    liveContentResolver = getLiveContent ?? null
    titleEditedInModal = false
    descEditedInModal = false
    const ticketId =
      validation.canSave && validation.contentDigest
        ? authority.issueTicket({
            scopeKey: scope.scopeKey,
            sessionEpoch: scopeEpoch.value,
            mode: 'create',
            designId,
            operationId,
            expectedHeadVersion: null,
            expectedRevision: null,
            contentDigest: validation.contentDigest,
            graphContentId: source.graphContentId,
            catalogSignature: source.catalogSignature,
            rulesVersion: source.rulesVersion,
          })
        : ''
    saveReview.value = {
      open: true,
      mode: 'create',
      designId,
      operationId,
      ticketId,
      title: built.content.title,
      description: built.content.description ?? '',
      expectedHeadVersion: null,
      expectedRevision: null,
      source,
      baseContent: null,
      candidate: validation.normalizedContent ?? built.content,
      validation,
      diff: null,
      humanConfirmed: false,
      submitting: false,
      error: '',
      savedHead: null,
      savedStatus: null,
      stepIdMap: built.stepIdMap,
      inputIdMap: built.inputIdMap,
      stepProvenanceByStableId: built.stepProvenanceByStableId,
      origin: 'handoff',
    }
  }

  async function openSaveReviewFromDesign(
    mode: 'append' | 'save_as_new' = 'append',
    getLiveContent?: () => DesignContentV1 | null,
  ): Promise<void> {
    const scope = trustedScope.value
    const ds = designSession.value
    if (!scope || !ds) return
    const epoch = scopeEpoch.value
    const built = buildDesignCandidateFromEditorSession(ds.editor, {
      title: ds.editor.workflow.label,
      description: ds.design.description,
      existingStepIdMap: ds.design.stepIdMap,
      existingInputIdMap: ds.design.inputIdMap,
      existingStepProvenance: ds.design.stepProvenanceByStableId,
      retiredStepIds: ds.design.retiredStepIds,
    })
    const catalogIndex = getAuthoritativeDesignCatalog()
    const validation = validateDesignContent(built.content, {
      catalogIndex,
      requireZeroReview: true,
      brokenBindingCount: built.brokenBindingMessages.length,
      brokenBindingMessages: built.brokenBindingMessages,
    })

    let baseContent: DesignContentV1 | null = null
    let diff: DesignDiffResult | null = null
    if (mode === 'append') {
      const baseRes = await repo.readVersion(scope, ds.design.designId, ds.design.baseVersion)
      if (!isCurrent(epoch, scope.scopeKey)) return
      if (baseRes.ok) {
        baseContent = baseRes.data.content
        diff = diffDesignContents(baseRes.data.content, validation.normalizedContent ?? built.content, {
          fromVersion: ds.design.baseVersion,
          fromLabel: `v${ds.design.baseVersion}`,
          toLabel: `v${ds.design.baseVersion + 1}`,
        })
      }
    }

    const designId = mode === 'save_as_new' ? generateDesignId() : ds.design.designId
    const operationId = generateOperationId()
    const source: DesignSourceProvenance = {
      graphContentId: ds.design.originalSource.graphContentId,
      catalogSignature: catalogIndex.registrySignature,
      rulesVersion: catalogIndex.rulesVersion,
    }
    liveContentResolver = getLiveContent ?? null
    titleEditedInModal = false
    descEditedInModal = false
    const hasChanges = mode === 'save_as_new' || !diff || diff.hasSemanticChanges
    const ticketId =
      validation.canSave && validation.contentDigest && hasChanges
        ? authority.issueTicket({
            scopeKey: scope.scopeKey,
            sessionEpoch: scopeEpoch.value,
            mode,
            designId,
            operationId,
            expectedHeadVersion: mode === 'save_as_new' ? null : ds.design.baseVersion,
            expectedRevision: mode === 'save_as_new' ? null : ds.design.baseRevision,
            contentDigest: validation.contentDigest,
            graphContentId: source.graphContentId,
            catalogSignature: source.catalogSignature,
            rulesVersion: source.rulesVersion,
          })
        : ''

    saveReview.value = {
      open: true,
      mode,
      designId,
      operationId,
      ticketId,
      title: built.content.title,
      description: built.content.description ?? '',
      expectedHeadVersion: mode === 'save_as_new' ? null : ds.design.baseVersion,
      expectedRevision: mode === 'save_as_new' ? null : ds.design.baseRevision,
      source,
      baseContent,
      candidate: validation.normalizedContent ?? built.content,
      validation,
      diff,
      humanConfirmed: false,
      submitting: false,
      error: '',
      savedHead: null,
      savedStatus: null,
      stepIdMap: built.stepIdMap,
      inputIdMap: built.inputIdMap,
      stepProvenanceByStableId: built.stepProvenanceByStableId,
      origin: 'design',
    }
  }

  function updateSaveReviewMeta(patch: { title?: string; description?: string }): void {
    const sr = saveReview.value
    if (!sr.open || sr.submitting || sr.savedHead) return
    const scope = trustedScope.value
    if (!scope || !sr.candidate) return

    const nextTitle = patch.title !== undefined ? patch.title : sr.title
    const nextDesc = patch.description !== undefined ? patch.description : sr.description
    if (patch.title !== undefined) titleEditedInModal = true
    if (patch.description !== undefined) descEditedInModal = true
    const nextCandidate: DesignContentV1 = {
      ...sr.candidate,
      title: nextTitle,
      ...(nextDesc.trim() ? { description: nextDesc.trim() } : { description: undefined }),
    }
    const validation = validateDesignContent(nextCandidate, { requireZeroReview: true })
    const diff =
      sr.mode === 'append' && sr.baseContent
        ? diffDesignContents(sr.baseContent, validation.normalizedContent ?? nextCandidate, {
            fromVersion: sr.expectedHeadVersion ?? 1,
            fromLabel: `v${sr.expectedHeadVersion ?? 1}`,
            toLabel: `v${(sr.expectedHeadVersion ?? 1) + 1}`,
          })
        : sr.diff
    const hasChanges = sr.mode !== 'append' || !diff || diff.hasSemanticChanges
    // Changing title or description invalidates the previous review confirmation
    authority.invalidateAll()
    const ticketId =
      validation.canSave && validation.contentDigest && hasChanges
        ? authority.issueTicket({
            scopeKey: scope.scopeKey,
            sessionEpoch: scopeEpoch.value,
            mode: sr.mode,
            designId: sr.designId,
            operationId: sr.operationId,
            expectedHeadVersion: sr.expectedHeadVersion,
            expectedRevision: sr.expectedRevision,
            contentDigest: validation.contentDigest,
            graphContentId: sr.source.graphContentId,
            catalogSignature: sr.source.catalogSignature,
            rulesVersion: sr.source.rulesVersion,
          })
        : ''
    saveReview.value = {
      ...sr,
      title: nextTitle,
      description: nextDesc,
      candidate: validation.normalizedContent ?? nextCandidate,
      validation,
      diff,
      ticketId,
      humanConfirmed: false,
      error: '',
    }
  }

  function closeSaveReview(): void {
    authority.invalidateAll()
    liveContentResolver = null
    titleEditedInModal = false
    descEditedInModal = false
    saveReview.value = {
      ...saveReview.value,
      open: false,
      ticketId: '',
      baseContent: null,
      humanConfirmed: false,
      submitting: false,
      error: '',
    }
  }

  async function confirmSaveReview(): Promise<void> {
    const sr = saveReview.value
    const scope = trustedScope.value
    if (!sr.open || sr.submitting || sr.savedHead) return
    if (!scope) {
      saveReview.value = { ...sr, error: '当前账号会话已失效，无法保存设计。' }
      return
    }
    if (!sr.humanConfirmed) {
      saveReview.value = { ...sr, error: '请先勾选确认保存范围与设计内容。' }
      return
    }
    if (!sr.candidate) {
      saveReview.value = { ...sr, error: '没有可保存的设计内容。' }
      return
    }

    // Re-validate live candidate before committing
    const recheck = validateDesignContent(sr.candidate, { requireZeroReview: true })
    if (!recheck.ok || !recheck.normalizedContent || !recheck.contentDigest) {
      saveReview.value = {
        ...sr,
        validation: recheck,
        humanConfirmed: false,
        error: recheck.blockingItems[0]?.message ?? recheck.reviewItems[0]?.message ?? '设计校验未通过。',
      }
      return
    }

    // Check live editor drift against the reviewed snapshot before committing
    if (liveContentResolver) {
      const liveRaw = liveContentResolver()
      if (!liveRaw) {
        saveReview.value = { ...sr, humanConfirmed: false, error: '设计已变化，请重新确认。' }
        return
      }
      const liveWithMeta: DesignContentV1 = {
        ...liveRaw,
        title: titleEditedInModal ? sr.title : liveRaw.title,
        ...(descEditedInModal
          ? sr.description.trim()
            ? { description: sr.description.trim() }
            : { description: undefined }
          : liveRaw.description
            ? { description: liveRaw.description }
            : { description: undefined }),
      }
      const liveDigest = computeDesignContentDigest(liveWithMeta)
      if (liveDigest !== recheck.contentDigest) {
        authority.invalidateAll()
        saveReview.value = {
          ...sr,
          ticketId: '',
          humanConfirmed: false,
          error: '设计已变化，请重新确认。',
        }
        return
      }
    }

    const epoch = scopeEpoch.value
    const catalogIndex = getAuthoritativeDesignCatalog()
    const verify = authority.verifyTicket(sr.ticketId, {
      scopeKey: scope.scopeKey,
      sessionEpoch: epoch,
      gateEnabled: designsEnabled.value,
      contentDigest: recheck.contentDigest,
      expectedMode: sr.mode,
      expectedHeadVersion: sr.expectedHeadVersion,
      expectedRevision: sr.expectedRevision,
      graphContentId: sr.source.graphContentId,
      catalogSignature: catalogIndex.registrySignature,
      rulesVersion: catalogIndex.rulesVersion,
    })
    if (!verify.ok) {
      saveReview.value = { ...sr, humanConfirmed: false, error: verify.reason }
      return
    }

    const verificationBasis = {
      verifiedAt: new Date().toISOString(),
      graphContentId: sr.source.graphContentId,
      catalogSignature: catalogIndex.registrySignature,
      rulesVersion: catalogIndex.rulesVersion,
    }
    saveReview.value = { ...sr, submitting: true, error: '' }

    try {
      const res =
        sr.mode === 'create' || sr.mode === 'save_as_new'
          ? await repo.create({
              scope,
              operationId: sr.operationId,
              designId: sr.designId,
              content: recheck.normalizedContent,
              source: sr.source,
              verificationBasis,
            })
          : await repo.append({
              scope,
              operationId: sr.operationId,
              designId: sr.designId,
              expectedHeadVersion: sr.expectedHeadVersion ?? 1,
              expectedRevision: sr.expectedRevision ?? 1,
              content: recheck.normalizedContent,
              source: sr.source,
              verificationBasis,
            })

      if (!isCurrent(epoch, scope.scopeKey)) return

      if (!res.ok) {
        if (res.code === 'DESIGN_CONFLICT' && res.currentHead) {
          const latestVer = await repo.readVersion(scope, sr.designId, res.currentHead.headVersion)
          if (!isCurrent(epoch, scope.scopeKey)) return
          const conflictDiff = latestVer.ok
            ? diffDesignContents(latestVer.data.content, recheck.normalizedContent, {
                fromVersion: res.currentHead.headVersion,
                fromLabel: `最新 v${res.currentHead.headVersion}`,
                toLabel: '本地待保存',
              })
            : null
          conflict.value = {
            designId: sr.designId,
            currentHead: res.currentHead,
            localContent: recheck.normalizedContent,
            diff: conflictDiff,
            message: res.message,
          }
          saveReview.value = { ...sr, submitting: false, error: res.message }
          return
        }
        if (res.code === 'DESIGN_COMMIT_UNKNOWN') {
          unknownCommit.value = {
            operationId: sr.operationId,
            designId: sr.designId,
            message: res.message,
          }
        }
        saveReview.value = { ...sr, submitting: false, error: res.message }
        return
      }

      authority.consumeTicket(sr.ticketId)
      broadcastDesignInvalidation()
      // R01: On idempotent replay where another tab already advanced the head, never replace editor state with stale head/version.
      if (res.data.staleHead && res.data.currentHead) {
        saveReview.value = {
          ...sr,
          submitting: false,
          savedHead: null,
          savedStatus: null,
          error: `原操作已提交为 v${res.data.head.headVersion}，但其他页面已更新至 v${res.data.currentHead.headVersion}，请加载最新版。`,
        }
        conflict.value = {
          designId: sr.designId,
          currentHead: res.data.currentHead,
          localContent: recheck.normalizedContent,
          diff: null,
          message: `原操作已提交为 v${res.data.head.headVersion}，当前最新为 v${res.data.currentHead.headVersion}。`,
        }
        void refreshList()
        return
      }
      saveReview.value = {
        ...sr,
        submitting: false,
        savedHead: res.data.head,
        savedStatus: res.data.status,
        error: '',
      }
      conflict.value = null
      unknownCommit.value = null

      // If editing an existing saved design, rebuild session from the committed canonical version so new steps get ds_* IDs
      if (sr.origin === 'design' && designSession.value && sr.mode === 'append') {
        if (res.data.version) {
          designSession.value = createDesignEditingSessionFromVersion(res.data.head, res.data.version)
        } else {
          const ds = designSession.value
          designSession.value = {
            ...ds,
            design: {
              ...ds.design,
              baseVersion: res.data.head.headVersion,
              baseRevision: res.data.head.revision,
              baseContentDigest: res.data.head.contentDigest,
              stepIdMap: sr.stepIdMap,
              inputIdMap: sr.inputIdMap,
              stepProvenanceByStableId: sr.stepProvenanceByStableId,
              description: sr.description,
            },
            editor: {
              ...ds.editor,
              workflow: {
                ...ds.editor.workflow,
                label: res.data.head.title,
              },
            },
          }
        }
        designDirty.value = false
      }

      toastMessage.value =
        res.data.status === 'unchanged'
          ? '内容未变化，未新增空版本。'
          : `已保存为 v${res.data.head.headVersion}`
      void refreshList()
    } catch (err) {
      if (!isCurrent(epoch, scope.scopeKey)) return
      const msg = err instanceof Error ? err.message : '保存失败，当前编辑仍保留在内存中。'
      saveReview.value = { ...sr, submitting: false, error: msg }
    }
  }

  async function resolveUnknownCommit(): Promise<DesignReceipt | null> {
    const scope = trustedScope.value
    const unk = unknownCommit.value
    if (!scope || !unk) return null
    const epoch = scopeEpoch.value
    const res = await repo.resolveReceipt(scope, unk.operationId)
    if (!isCurrent(epoch, scope.scopeKey)) return null
    if (!res.ok) {
      toastMessage.value = res.message
      return null
    }
    if (res.data) {
      unknownCommit.value = null
      toastMessage.value = `已确认操作已提交（v${res.data.headVersion}），不会重复写入。`
      void refreshList()
    } else {
      unknownCommit.value = null
      toastMessage.value = '未查到该操作的提交记录，可重新确认后重试。'
    }
    return res.data
  }

  async function openDesignForEditing(designId: string, version?: number): Promise<boolean> {
    const scope = trustedScope.value
    if (!scope) {
      toastMessage.value = '请先登录有效的知易通账号。'
      return false
    }
    const epoch = scopeEpoch.value
    const seq = ++loadSeq
    const res = await repo.load(scope, designId, version)
    if (!isCurrent(epoch, scope.scopeKey) || seq !== loadSeq) return false
    if (!res.ok) {
      toastMessage.value = res.message
      return false
    }
    if (!res.data.head || !res.data.version || res.data.health.status !== 'ok') {
      toastMessage.value =
        res.data.health.status === 'ok' ? '无法读取该设计记录。' : res.data.health.reason
      return false
    }
    designSession.value = createDesignEditingSessionFromVersion(res.data.head, res.data.version)
    designDirty.value = false
    designExitConfirmOpen.value = false
    designNotice.value = ''
    conflict.value = null
    return true
  }

  async function loadVersionHistoryPage(designId: string, page: number): Promise<void> {
    const scope = trustedScope.value
    if (!scope || page < 1) return
    const epoch = scopeEpoch.value
    const seq = ++historySeq
    historyLoading.value = true
    historyError.value = ''
    const verPage = await repo.listVersions(scope, designId, { page, pageSize: 20 })
    if (!isCurrent(epoch, scope.scopeKey) || seq !== historySeq) return
    historyLoading.value = false
    if (!verPage.ok) {
      historyError.value = verPage.message
      return
    }
    historyVersions.value = verPage.data.items
    historyTotal.value = verPage.data.total
    historyPage.value = verPage.data.page
    historyHasMore.value = verPage.data.hasMore
  }

  async function openVersionHistory(designId: string): Promise<void> {
    const scope = trustedScope.value
    if (!scope) return
    const epoch = scopeEpoch.value
    const seq = ++historySeq
    historyOpen.value = true
    historyLoading.value = true
    historyError.value = ''
    compareDiff.value = null
    compareError.value = ''

    const [loaded, verPage] = await Promise.all([
      repo.load(scope, designId),
      repo.listVersions(scope, designId, { page: 1, pageSize: 20 }),
    ])
    if (!isCurrent(epoch, scope.scopeKey) || seq !== historySeq) return
    historyLoading.value = false
    if (!loaded.ok) {
      historyError.value = loaded.message
      return
    }
    if (!verPage.ok) {
      historyError.value = verPage.message
      return
    }
    historyHead.value = loaded.data.head
    historyVersions.value = verPage.data.items
    historyTotal.value = verPage.data.total
    historyPage.value = verPage.data.page
    historyHasMore.value = verPage.data.hasMore

    if (verPage.data.items.length >= 2) {
      const toV = verPage.data.items[0].version
      const fromV = verPage.data.items[1].version
      compareFromVersion.value = fromV
      compareToVersion.value = toV
      void runVersionCompare(designId, fromV, toV)
    } else if (verPage.data.items.length === 1) {
      compareFromVersion.value = verPage.data.items[0].version
      compareToVersion.value = verPage.data.items[0].version
    }
  }

  async function runVersionCompare(designId: string, fromVersion: number, toVersion: number): Promise<void> {
    const scope = trustedScope.value
    if (!scope) return
    const epoch = scopeEpoch.value
    const seq = ++compareSeq
    compareFromVersion.value = fromVersion
    compareToVersion.value = toVersion
    compareLoading.value = true
    compareError.value = ''
    const res = await repo.compare(scope, designId, fromVersion, toVersion)
    if (!isCurrent(epoch, scope.scopeKey) || seq !== compareSeq) return
    compareLoading.value = false
    if (!res.ok) {
      compareError.value = res.message
      compareDiff.value = null
      return
    }
    compareDiff.value = res.data
  }

  async function prepareRestoreVersion(designId: string, targetVersion: number): Promise<void> {
    const scope = trustedScope.value
    if (!scope) return
    const epoch = scopeEpoch.value
    const [headRes, targetRes] = await Promise.all([
      repo.load(scope, designId),
      repo.readVersion(scope, designId, targetVersion),
    ])
    if (!isCurrent(epoch, scope.scopeKey)) return
    if (!headRes.ok || !headRes.data.head || !headRes.data.version) {
      toastMessage.value = headRes.ok ? '设计头或当前版本不可用。' : headRes.message
      return
    }
    if (!targetRes.ok) {
      toastMessage.value = targetRes.message
      return
    }
    const head = headRes.data.head
    const currentVer = headRes.data.version
    const targetVer = targetRes.data
    const validation = validateDesignContent(targetVer.content, { requireZeroReview: true })
    const diff = diffDesignContents(currentVer.content, targetVer.content, {
      fromVersion: currentVer.version,
      toVersion: head.headVersion + 1,
      fromLabel: `当前 v${currentVer.version}`,
      toLabel: `恢复后 v${head.headVersion + 1}（来自 v${targetVer.version}）`,
    })
    const operationId = generateOperationId()
    const ticketId = validation.canSave
      ? authority.issueTicket({
          scopeKey: scope.scopeKey,
          sessionEpoch: scopeEpoch.value,
          mode: 'restore',
          designId,
          operationId,
          expectedHeadVersion: head.headVersion,
          expectedRevision: head.revision,
          contentDigest: targetVer.contentDigest,
          targetVersion: targetVer.version,
          targetDigest: targetVer.contentDigest,
          graphContentId: targetVer.source.graphContentId,
          catalogSignature: targetVer.source.catalogSignature,
          rulesVersion: targetVer.source.rulesVersion,
        })
      : ''

    restorePreview.value = {
      open: true,
      designId,
      operationId,
      ticketId,
      targetVersion: targetVer.version,
      targetDigest: targetVer.contentDigest,
      currentHeadVersion: head.headVersion,
      currentRevision: head.revision,
      diff,
      validation,
      humanConfirmed: false,
      submitting: false,
      error: '',
    }
  }

  async function confirmRestoreVersion(): Promise<void> {
    const scope = trustedScope.value
    const rp = restorePreview.value
    if (!scope || !rp.open || rp.submitting) return
    if (!rp.humanConfirmed) {
      restorePreview.value = { ...rp, error: '请先勾选确认恢复操作。' }
      return
    }
    const epoch = scopeEpoch.value
    const catalogIndex = getAuthoritativeDesignCatalog()
    const verify = authority.verifyTicket(rp.ticketId, {
      scopeKey: scope.scopeKey,
      sessionEpoch: epoch,
      gateEnabled: designsEnabled.value,
      contentDigest: rp.targetDigest,
      expectedMode: 'restore',
      expectedHeadVersion: rp.currentHeadVersion,
      expectedRevision: rp.currentRevision,
      targetDigest: rp.targetDigest,
      catalogSignature: catalogIndex.registrySignature,
      rulesVersion: catalogIndex.rulesVersion,
    })
    if (!verify.ok) {
      restorePreview.value = { ...rp, humanConfirmed: false, error: verify.reason }
      return
    }
    restorePreview.value = { ...rp, submitting: true, error: '' }
    const res = await repo.restore({
      scope,
      operationId: rp.operationId,
      designId: rp.designId,
      expectedHeadVersion: rp.currentHeadVersion,
      expectedRevision: rp.currentRevision,
      targetVersion: rp.targetVersion,
      expectedTargetDigest: rp.targetDigest,
      verificationBasis: {
        verifiedAt: new Date().toISOString(),
        graphContentId: verify.context.graphContentId,
        catalogSignature: catalogIndex.registrySignature,
        rulesVersion: catalogIndex.rulesVersion,
      },
    })
    if (!isCurrent(epoch, scope.scopeKey)) return
    if (!res.ok) {
      restorePreview.value = { ...rp, submitting: false, error: res.message }
      return
    }
    authority.consumeTicket(rp.ticketId)
    broadcastDesignInvalidation()
    restorePreview.value = { ...rp, open: false, submitting: false, humanConfirmed: false, error: '' }
    toastMessage.value = `已从 v${rp.targetVersion} 恢复为 v${res.data.head.headVersion}（v${rp.currentHeadVersion} 已保留）`
    if (designSession.value && designSession.value.design.designId === rp.designId && res.data.version) {
      designSession.value = createDesignEditingSessionFromVersion(res.data.head, res.data.version)
      designDirty.value = false
    }
    void refreshList()
    if (historyOpen.value && historyHead.value?.designId === rp.designId) {
      void openVersionHistory(rp.designId)
    }
  }

  async function toggleArchive(head: DesignHead, archive: boolean): Promise<void> {
    const scope = trustedScope.value
    if (!scope) return
    const epoch = scopeEpoch.value
    const operationId = generateOperationId()
    const res = archive
      ? await repo.archive({ scope, operationId, designId: head.designId, expectedRevision: head.revision })
      : await repo.unarchive({ scope, operationId, designId: head.designId, expectedRevision: head.revision })
    if (!isCurrent(epoch, scope.scopeKey)) return
    if (!res.ok) {
      toastMessage.value = res.message
      return
    }
    broadcastDesignInvalidation()
    toastMessage.value = archive ? `已归档「${head.title}」` : `已取消归档「${head.title}」`
    if (designSession.value && designSession.value.design.designId === head.designId) {
      designSession.value = {
        ...designSession.value,
        design: {
          ...designSession.value.design,
          baseRevision: res.data.head.revision,
          lifecycle: res.data.head.lifecycle,
        },
      }
    }
    void refreshList()
  }

  async function buildLocateTargetForDesign(designId: string, version?: number): Promise<DesignGraphLocateTarget | null> {
    const scope = trustedScope.value
    if (!scope) return null
    const epoch = scopeEpoch.value
    const res = await repo.load(scope, designId, version)
    if (!isCurrent(epoch, scope.scopeKey) || !res.ok || !res.data.head || !res.data.version) {
      return null
    }
    const target = buildDesignGraphLocateTarget(res.data.head, res.data.version)
    locateTarget.value = target
    return target
  }

  // Watch scope / gate / route invalidations (clear on ANY identity/epoch change; lazy-load only when designs tab active)
  watch(
    () => [
      designsEnabled.value,
      trustedScope.value?.scopeKey ?? '',
      options.connection.value.connectionVersion,
      options.accountEpoch?.value ?? 0,
      telemetryEpoch.value,
    ],
    ([enabled, nextKey, nextConnVer, nextAcctEpoch, nextTelEpoch], [prevEnabled, prevKey, prevConnVer, prevAcctEpoch, prevTelEpoch]) => {
      if (
        !enabled ||
        prevEnabled !== enabled ||
        nextKey !== prevKey ||
        nextConnVer !== prevConnVer ||
        nextAcctEpoch !== prevAcctEpoch ||
        nextTelEpoch !== prevTelEpoch
      ) {
        clearAllState('')
        if (enabled && nextKey && designsTabActive) {
          void refreshList(true)
        }
      }
    },
    { flush: 'sync' },
  )

  if (options.activeRoute) {
    watch(options.activeRoute, (next, prev) => {
      if (prev === '/workflow' && next !== '/workflow') {
        authority.invalidateAll()
        if (saveReview.value.open) {
          saveReview.value = { ...saveReview.value, open: false, humanConfirmed: false }
        }
        if (restorePreview.value.open) {
          restorePreview.value = { ...restorePreview.value, open: false, humanConfirmed: false }
        }
      }
    })
  }

  const onStorage = (ev: StorageEvent) => {
    if (ev.key === TELEMETRY_SCOPE_EPOCH_STORAGE_KEY) {
      telemetryEpoch.value = ev.newValue ?? ''
      clearAllState('')
    } else if (ev.key && ev.key.includes('knowledgeOcean')) {
      designsEnabled.value = isKnowledgeOceanDesignsEnabled()
      if (!designsEnabled.value) clearAllState('')
    }
  }

  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible' && pendingInvalidation) {
      pendingInvalidation = false
      if (trustedScope.value && listLoaded.value) {
        void refreshList()
      }
    }
  }

  onMounted(() => {
    unsubscribeGate = subscribeKnowledgeOceanGateChange(() => {
      const next = isKnowledgeOceanDesignsEnabled()
      designsEnabled.value = next
      if (!next) clearAllState('')
    })
    unsubscribeSync = subscribeDesignInvalidation(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        pendingInvalidation = true
        return
      }
      if (trustedScope.value && listLoaded.value) {
        void refreshList()
      }
    })
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', onStorage)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
      try {
        const res: unknown = chrome.storage.local.get(TELEMETRY_SCOPE_EPOCH_STORAGE_KEY)
        if (res && typeof (res as { then?: unknown }).then === 'function') {
          void (res as Promise<Record<string, unknown>>)
            .then(data => {
              const raw = data?.[TELEMETRY_SCOPE_EPOCH_STORAGE_KEY]
              const nextEpoch =
                typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean'
                  ? String(raw)
                  : ''
              if (nextEpoch !== telemetryEpoch.value) {
                telemetryEpoch.value = nextEpoch
                clearAllState('')
              }
            })
            .catch(() => undefined)
        }
      } catch {
        // Ignore storage read errors in restricted contexts
      }
    }
    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      csListener = (changes, area) => {
        if (area === 'local' && TELEMETRY_SCOPE_EPOCH_STORAGE_KEY in changes) {
          const ch = changes[TELEMETRY_SCOPE_EPOCH_STORAGE_KEY] as { newValue?: unknown } | undefined
          const nv = ch?.newValue
          telemetryEpoch.value =
            typeof nv === 'string' || typeof nv === 'number' || typeof nv === 'boolean' ? String(nv) : ''
          clearAllState('')
        }
      }
      chrome.storage.onChanged.addListener(csListener)
    }
  })

  onBeforeUnmount(() => {
    clearAllState('')
    unsubscribeGate?.()
    unsubscribeSync?.()
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage)
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility)
    }
    if (csListener && typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      chrome.storage.onChanged.removeListener(csListener)
    }
  })

  return {
    designsEnabled,
    trustedScope,
    scopeEpoch,
    telemetryEpoch,
    repository: repo,
    listItems,
    listTotal,
    listPage,
    listPageSize,
    listHasMore,
    listLifecycle,
    listSearch,
    listLoading,
    listError,
    listLoaded,
    designSession,
    designDirty,
    designNotice,
    designExitConfirmOpen,
    saveReview,
    historyOpen,
    historyHead,
    historyVersions,
    historyTotal,
    historyPage,
    historyHasMore,
    historyLoading,
    historyError,
    compareFromVersion,
    compareToVersion,
    compareDiff,
    compareLoading,
    compareError,
    restorePreview,
    conflict,
    unknownCommit,
    toastMessage,
    locateTarget,
    refreshList,
    openSaveReviewFromHandoff,
    openSaveReviewFromDesign,
    updateSaveReviewMeta,
    closeSaveReview,
    confirmSaveReview,
    resolveUnknownCommit,
    openDesignForEditing,
    openVersionHistory,
    loadVersionHistoryPage,
    runVersionCompare,
    prepareRestoreVersion,
    confirmRestoreVersion,
    toggleArchive,
    buildLocateTargetForDesign,
    clearAllState,
    setDesignsTabActive(active: boolean) {
      designsTabActive = active
      if (active && trustedScope.value && !listLoaded.value) {
        void refreshList(true)
      }
    },
    closeHistory: () => {
      historyOpen.value = false
    },
    closeRestorePreview: () => {
      authority.invalidateAll()
      restorePreview.value = { ...restorePreview.value, open: false, humanConfirmed: false, error: '' }
    },
    clearConflict: () => {
      conflict.value = null
    },
    clearLocateTarget: () => {
      locateTarget.value = null
    },
    setDesignSession(next: DesignEditingSession | null) {
      designSession.value = next
    },
  }
}

export type UsePersonalDesignsReturn = ReturnType<typeof usePersonalDesigns>
