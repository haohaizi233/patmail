// Phase 15.0 extension composable for Enterprise Release Approval & Synthetic Authorization.
// Strictly memory-only client token; zero localStorage/chrome.storage/IDB persistence of credentials.
// Independent monotonic request fences discard all stale responses on close, A->B switch, or gate disable.

import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import {
  isKnowledgeOceanEnterpriseApprovalEnabled,
  isKnowledgeOceanProductionExecutionEnabled,
  isKnowledgeOceanSyntheticAuthEnabled,
  subscribeKnowledgeOceanGateChange,
} from '../../knowledge-ocean/explorer-gate'
import type { DesignVersion } from '../../workflow/designs/contracts'
import type { TrustedDesignScope } from '../../workflow/designs/scope'
import {
  buildApprovalArtifactFromDesign,
  type ArtifactValidationResult,
} from '../../workflow/enterprise-control/artifact'
import type {
  EnterpriseAuthorizationReceipt,
  EnterpriseCapabilitiesResponse,
  EnterpriseSubmissionSummary,
} from '../../workflow/enterprise-control/contracts'
import type { ReleaseHead } from '../../workflow/releases/contracts'
import {
  createEnterpriseSubmission,
  EnterpriseControlApiError,
  fetchEnterpriseCapabilities,
  listEnterpriseSubmissions,
  redeemSyntheticEnterpriseAuthorization,
  withdrawEnterpriseSubmission,
} from './api-client'

export interface UseEnterpriseReleaseControlOptions {
  readonly trustedScope: Ref<TrustedDesignScope | null>
  readonly scopeEpoch: Ref<number>
  readonly telemetryEpoch: Ref<string>
  readonly activeRoute: Ref<string>
}

export function useEnterpriseReleaseControl(options: UseEnterpriseReleaseControlOptions) {
  const enterpriseApprovalEnabled = ref(isKnowledgeOceanEnterpriseApprovalEnabled())
  const syntheticAuthEnabled = ref(isKnowledgeOceanSyntheticAuthEnabled())
  const productionExecutionEnabled = computed<false>(() => isKnowledgeOceanProductionExecutionEnabled())

  // Memory-only credentials & origin (NEVER persisted anywhere!)
  const serverBaseUrl = ref('')
  const memoryClientToken = shallowRef<string | null>(null)
  const defaultDepartmentId = ref('dept-ip')

  const drawerOpen = ref(false)
  const activeReleaseHead = shallowRef<ReleaseHead | null>(null)
  const artifactPreview = shallowRef<ArtifactValidationResult | null>(null)

  const capabilities = shallowRef<EnterpriseCapabilitiesResponse | null>(null)
  const submissions = shallowRef<readonly EnterpriseSubmissionSummary[]>([])
  const lastReceipt = shallowRef<EnterpriseAuthorizationReceipt | null>(null)

  const loadingList = ref(false)
  const submitting = ref(false)
  const redeeming = ref(false)
  const errorMessage = ref('')
  const statusMessage = ref('')

  // Monotonic fencing counters
  let sessionGen = 0
  let listSeq = 0
  let submitSeq = 0
  let redeemSeq = 0
  const controllers = new Map<string, AbortController>()

  function abortKey(key: string): void {
    const prev = controllers.get(key)
    if (prev) {
      prev.abort()
      controllers.delete(key)
    }
  }

  function abortAll(): void {
    for (const c of controllers.values()) c.abort()
    controllers.clear()
  }

  function resetAllState(clearToken: boolean): void {
    abortAll()
    sessionGen += 1
    listSeq += 1
    submitSeq += 1
    redeemSeq += 1
    drawerOpen.value = false
    activeReleaseHead.value = null
    artifactPreview.value = null
    capabilities.value = null
    submissions.value = []
    lastReceipt.value = null
    loadingList.value = false
    submitting.value = false
    redeeming.value = false
    errorMessage.value = ''
    statusMessage.value = ''
    if (clearToken) {
      memoryClientToken.value = null
    }
  }

  function configureSession(cfg: {
    baseUrl: string
    clientToken: string | null
    departmentId?: string
  }): void {
    serverBaseUrl.value = cfg.baseUrl.trim()
    memoryClientToken.value = cfg.clientToken
    if (cfg.departmentId) defaultDepartmentId.value = cfg.departmentId
  }

  function syncGates(): void {
    const nextApproval = isKnowledgeOceanEnterpriseApprovalEnabled()
    const nextSynth = isKnowledgeOceanSyntheticAuthEnabled()
    enterpriseApprovalEnabled.value = nextApproval
    syntheticAuthEnabled.value = nextSynth
    if (!nextApproval) {
      resetAllState(true)
    }
  }

  const unsubscribeGate = subscribeKnowledgeOceanGateChange(syncGates)

  watch(
    () => [
      options.trustedScope.value?.scopeKey ?? '',
      options.trustedScope.value?.connectionVersion ?? 0,
      options.scopeEpoch.value,
      options.telemetryEpoch.value,
      options.activeRoute.value,
    ] as const,
    () => {
      resetAllState(true)
    },
  )

  onBeforeUnmount(() => {
    unsubscribeGate()
    resetAllState(true)
  })

  function openDrawerForRelease(head: ReleaseHead, designVersion: DesignVersion | null): void {
    if (!enterpriseApprovalEnabled.value) return
    errorMessage.value = ''
    statusMessage.value = ''
    lastReceipt.value = null
    activeReleaseHead.value = head
    if (designVersion) {
      artifactPreview.value = buildApprovalArtifactFromDesign(designVersion.content, {
        artifactId: `art_${head.releaseId.replace(/^kr_/, '').slice(0, 24)}`,
        graphContentId: head.graphContentId,
        catalogSignature: head.catalogSignature,
        rulesVersion: head.rulesVersion,
      })
    } else {
      artifactPreview.value = { ok: false, reason: 'missing_design_version_for_preview' }
    }
    drawerOpen.value = true
  }

  function closeDrawer(): void {
    abortAll()
    sessionGen += 1
    drawerOpen.value = false
    activeReleaseHead.value = null
    artifactPreview.value = null
    errorMessage.value = ''
    statusMessage.value = ''
    loadingList.value = false
    submitting.value = false
    redeeming.value = false
  }

  async function refreshStatus(): Promise<void> {
    if (!enterpriseApprovalEnabled.value || !memoryClientToken.value || !serverBaseUrl.value) return
    const gen = sessionGen
    const seq = ++listSeq
    abortKey('list')
    const ctrl = new AbortController()
    controllers.set('list', ctrl)
    loadingList.value = true
    errorMessage.value = ''
    try {
      const [caps, list] = await Promise.all([
        fetchEnterpriseCapabilities(serverBaseUrl.value, memoryClientToken.value, ctrl.signal),
        listEnterpriseSubmissions(serverBaseUrl.value, memoryClientToken.value, { page: 1, pageSize: 20 }, ctrl.signal),
      ])
      if (gen !== sessionGen || seq !== listSeq) return
      capabilities.value = caps
      submissions.value = list.items
    } catch (err) {
      if (gen !== sessionGen || seq !== listSeq) return
      if (err instanceof EnterpriseControlApiError && err.code === 'ABORTED') return
      capabilities.value = null
      errorMessage.value = err instanceof Error ? err.message : '暂时无法核验组织审批状态。'
    } finally {
      if (gen === sessionGen && seq === listSeq) {
        loadingList.value = false
        controllers.delete('list')
      }
    }
  }

  async function submitForApproval(input: {
    departmentId: string
    idempotencyKey?: string
    artifactIdOverride?: string
    artifactDigestOverride?: string
  }): Promise<EnterpriseSubmissionSummary | null> {
    if (!enterpriseApprovalEnabled.value || !memoryClientToken.value || !serverBaseUrl.value) {
      errorMessage.value = '组织审批门禁未开启或缺少控制面会话。'
      return null
    }
    const head = activeReleaseHead.value
    if (!head) {
      errorMessage.value = '未选择有效的发布候选。'
      return null
    }
    const preview = artifactPreview.value
    const artifactId = input.artifactIdOverride ?? (preview?.ok ? preview.artifact.artifactId : `art_${head.releaseId.replace(/^kr_/, '').slice(0, 24)}`)
    const artifactDigest = input.artifactDigestOverride ?? (preview?.ok ? preview.artifactDigest : `ec-artifact:${'0'.repeat(64)}`)
    const gen = sessionGen
    const seq = ++submitSeq
    abortKey('submit')
    const ctrl = new AbortController()
    controllers.set('submit', ctrl)
    submitting.value = true
    errorMessage.value = ''
    statusMessage.value = ''
    try {
      const created = await createEnterpriseSubmission(
        serverBaseUrl.value,
        memoryClientToken.value,
        {
          idempotencyKey: input.idempotencyKey ?? `ecsub_${head.releaseId}_v${head.headCandidateVersion}_r${head.revision}`,
          departmentId: input.departmentId || defaultDepartmentId.value,
          sourceReleaseId: head.releaseId,
          sourceCandidateVersion: head.headCandidateVersion,
          sourceCandidateRevision: head.revision,
          sourceDesignId: head.designId,
          sourceDesignVersion: head.designVersion,
          sourceDesignRevision: head.designRevision,
          sourceDesignContentDigest: head.designContentDigest,
          frozenPlanDigest: head.frozenPlanDigest,
          evidenceDigest: head.latestCandidateDigest,
          artifactId,
          artifactDigest,
          evidenceTier: preview?.ok ? 'server_verified_artifact' : 'client_reported_synthetic',
        },
        ctrl.signal,
      )
      if (gen !== sessionGen || seq !== submitSeq) return null
      submissions.value = [created, ...submissions.value.filter(s => s.submissionId !== created.submissionId)]
      statusMessage.value = `已提交组织审批申请 ${created.submissionId}（证据级别：${created.evidenceTier} · 未授权执行）`
      return created
    } catch (err) {
      if (gen !== sessionGen || seq !== submitSeq) return null
      if (err instanceof EnterpriseControlApiError && err.code === 'ABORTED') return null
      errorMessage.value = err instanceof Error ? err.message : '提交组织审批失败。'
      return null
    } finally {
      if (gen === sessionGen && seq === submitSeq) {
        submitting.value = false
        controllers.delete('submit')
      }
    }
  }

  async function withdrawSubmission(submissionId: string, expectedRevision: number): Promise<boolean> {
    if (!enterpriseApprovalEnabled.value || !memoryClientToken.value || !serverBaseUrl.value) return false
    const gen = sessionGen
    const seq = ++submitSeq
    try {
      const updated = await withdrawEnterpriseSubmission(
        serverBaseUrl.value,
        memoryClientToken.value,
        submissionId,
        expectedRevision,
        `ecwd_${submissionId}_r${expectedRevision}`,
      )
      if (gen !== sessionGen || seq !== submitSeq) return false
      submissions.value = submissions.value.map(s => (s.submissionId === updated.submissionId ? updated : s))
      statusMessage.value = `已撤回申请 ${updated.submissionId}`
      return true
    } catch (err) {
      if (gen !== sessionGen || seq !== submitSeq) return false
      errorMessage.value = err instanceof Error ? err.message : '撤回失败。'
      return false
    }
  }

  async function redeemSyntheticToken(input: {
    token: string
    installationId: string
    operationId?: string
  }): Promise<EnterpriseAuthorizationReceipt | null> {
    if (!syntheticAuthEnabled.value || !memoryClientToken.value || !serverBaseUrl.value) {
      errorMessage.value = '合成授权验证门禁未开启或缺少会话。'
      return null
    }
    const gen = sessionGen
    const seq = ++redeemSeq
    abortKey('redeem')
    const ctrl = new AbortController()
    controllers.set('redeem', ctrl)
    redeeming.value = true
    errorMessage.value = ''
    statusMessage.value = ''
    try {
      const receipt = await redeemSyntheticEnterpriseAuthorization(
        serverBaseUrl.value,
        memoryClientToken.value,
        {
          operationId: input.operationId ?? `ecred_${Date.now()}`,
          token: input.token.trim(),
          installationId: input.installationId.trim(),
        },
        ctrl.signal,
      )
      if (gen !== sessionGen || seq !== redeemSeq) return null
      lastReceipt.value = receipt
      statusMessage.value = '已完成一次性合成授权验证（未触发任何真实执行器）。'
      return receipt
    } catch (err) {
      if (gen !== sessionGen || seq !== redeemSeq) return null
      if (err instanceof EnterpriseControlApiError && err.code === 'ABORTED') return null
      errorMessage.value = err instanceof Error ? err.message : '合成授权验证失败。'
      return null
    } finally {
      if (gen === sessionGen && seq === redeemSeq) {
        redeeming.value = false
        controllers.delete('redeem')
      }
    }
  }

  return {
    enterpriseApprovalEnabled,
    syntheticAuthEnabled,
    productionExecutionEnabled,
    serverBaseUrl,
    defaultDepartmentId,
    drawerOpen,
    activeReleaseHead,
    artifactPreview,
    capabilities,
    submissions,
    lastReceipt,
    loadingList,
    submitting,
    redeeming,
    errorMessage,
    statusMessage,
    configureSession,
    openDrawerForRelease,
    closeDrawer,
    refreshStatus,
    submitForApproval,
    withdrawSubmission,
    redeemSyntheticToken,
  }
}
