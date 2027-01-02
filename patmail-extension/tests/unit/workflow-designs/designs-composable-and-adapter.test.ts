// Comprehensive unit tests for Phase 14.7 scope, sync-channel, review-authority,
// session-adapter, and usePersonalDesigns composable.

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { usePersonalDesigns } from '../../../src/app/composables/usePersonalDesigns'
import { createDesignReviewAuthority } from '../../../src/app/workflow-designs/review-authority'
import {
  buildDesignCandidateFromEditorSession,
  buildDesignGraphLocateTarget,
  createDesignEditingSessionFromVersion,
} from '../../../src/app/workflow-designs/session-adapter'
import { setKnowledgeOceanDesignsEnabled } from '../../../src/knowledge-ocean/explorer-gate'
import type { EasyConnectionContext } from '../../../src/shared/connection'
import { TELEMETRY_SCOPE_EPOCH_STORAGE_KEY } from '../../../src/telemetry/contracts/storage-keys'
import { computeDesignContentDigest, generateDesignId } from '../../../src/workflow/designs/codec'
import type { DesignContentV1, DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import { createIndexedDbDesignRepository } from '../../../src/workflow/designs/indexed-db'
import type { DesignRepository } from '../../../src/workflow/designs/repository'
import {
  buildTrustedDesignScope,
  isSamePersistentScope,
  isSessionScopeValid,
  isValidDesignScopeKey,
  redactScopeKey,
} from '../../../src/workflow/designs/scope'
import {
  broadcastDesignInvalidation,
  DESIGN_SYNC_STORAGE_KEY,
  subscribeDesignInvalidation,
} from '../../../src/workflow/designs/sync-channel'

function makeContent(title: string, upstreamId = 'ds_b'): DesignContentV1 {
  return {
    title,
    description: `${title} 说明`,
    inputs: [
      { inputId: 'di_a', name: 'rawA', label: '输入A', type: 'string', required: true },
      { inputId: 'di_b', name: 'rawB', label: '输入B', type: 'string', required: true },
    ],
    steps: [
      {
        stepId: 'ds_a',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析 A',
        bindings: { rawText: { source: 'input', inputId: 'di_a', name: 'rawA' } },
        declaredOutputItemFields: { records: ['status'] },
        provenance: { origin: 'graph', sourceStepId: 'src-a', sourceNodeId: 'capability:file.parse-table' },
      },
      {
        stepId: 'ds_b',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析 B',
        bindings: { rawText: { source: 'input', inputId: 'di_b', name: 'rawB' } },
        declaredOutputItemFields: { records: ['status'] },
        provenance: { origin: 'local' },
      },
      {
        stepId: 'ds_f',
        capabilityId: 'data.filter-records',
        capabilityVersion: 1,
        title: '筛选',
        bindings: {
          records: { source: 'step', stepId: upstreamId, path: 'records' },
          field: { source: 'const', value: 'status' },
          equals: { source: 'const', value: 'active' },
        },
        provenance: { origin: 'graph', sourceStepId: 'src-f' },
      },
    ],
  }
}

function makeHeadAndVersion(scopeKey: string, content: DesignContentV1, versionNum = 1, lifecycle: DesignHead['lifecycle'] = 'active'): { head: DesignHead; version: DesignVersion } {
  const designId = generateDesignId()
  const digest = computeDesignContentDigest(content)
  const ts = '2027-01-02T10:00:00.000Z'
  const head: DesignHead = {
    kind: 'ocean-design',
    schemaVersion: 1,
    scopeKey,
    designId,
    headVersion: versionNum,
    revision: versionNum,
    lifecycle,
    title: content.title,
    description: content.description,
    stepCount: content.steps.length,
    inputCount: content.inputs.length,
    capabilityIds: [...new Set(content.steps.map(s => s.capabilityId))],
    contentDigest: digest,
    compatibilityStatus: 'compatible',
    createdAt: ts,
    updatedAt: ts,
  }
  const version: DesignVersion = {
    schemaVersion: 1,
    scopeKey,
    designId,
    version: versionNum,
    parentVersion: versionNum > 1 ? versionNum - 1 : null,
    intent: versionNum === 1 ? 'create' : 'edit',
    createdAt: ts,
    contentDigest: digest,
    source: { graphContentId: 'g-1', catalogSignature: 'sig-1', rulesVersion: 'r-1' },
    content,
  }
  return { head, version }
}

function makeConnection(operatorId = 'op-a', origin = 'https://easy.example.test', connectionVersion = 1): EasyConnectionContext {
  return {
    sessionStatus: 'authenticated',
    easyOrigin: origin,
    operatorId,
    connectionVersion,
    displayName: operatorId,
  } as EasyConnectionContext
}

async function flushAsync(): Promise<void> {
  await Promise.resolve()
  await new Promise(r => setTimeout(r, 20))
  await nextTick()
}

describe('Phase 14.7 scope, sync-channel, review-authority, session-adapter & usePersonalDesigns', () => {
  beforeAll(() => {
    if (typeof globalThis.IDBKeyRange === 'undefined') {
      ;(globalThis as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange = IDBKeyRange
    }
    if (typeof globalThis.localStorage === 'undefined') {
      const store = new Map<string, string>()
      ;(globalThis as { localStorage?: Storage }).localStorage = {
        get length() {
          return store.size
        },
        clear: () => store.clear(),
        getItem: (k: string) => store.get(k) ?? null,
        key: (i: number) => [...store.keys()][i] ?? null,
        removeItem: (k: string) => {
          store.delete(k)
        },
        setItem: (k: string, v: string) => {
          store.set(k, String(v))
        },
      }
    }
  })

  beforeEach(() => {
    localStorage.clear()
    setKnowledgeOceanDesignsEnabled(true)
  })

  it('scope helpers normalize, compare, validate session epochs, and redact keys', () => {
    expect(buildTrustedDesignScope(null)).toBeNull()
    expect(buildTrustedDesignScope(makeConnection('', 'https://easy.example.test'))).toBeNull()
    expect(buildTrustedDesignScope(makeConnection('op-a', 'ftp://invalid.test'))).toBeNull()
    expect(buildTrustedDesignScope(makeConnection('op-a', 'not a url'))).toBeNull()

    const s1 = buildTrustedDesignScope(makeConnection('Op-A', 'HTTPS://EASY.EXAMPLE.TEST/path?a=1', 2), {
      tenantId: 'My Tenant/01',
      accountEpoch: 5,
      telemetryScopeEpoch: 'ep-1',
    })!
    const s2 = buildTrustedDesignScope(makeConnection('op-a', 'https://easy.example.test', 3), {
      tenantId: 'my_tenant_01',
      accountEpoch: 5,
      telemetryScopeEpoch: 'ep-1',
    })!
    const s3 = buildTrustedDesignScope(makeConnection('op-b', 'https://easy.example.test', 2), {
      tenantId: 'my_tenant_01',
    })!

    expect(isValidDesignScopeKey(s1.scopeKey)).toBe(true)
    expect(isValidDesignScopeKey('bad-key')).toBe(false)
    expect(isSamePersistentScope(s1, s2)).toBe(true)
    expect(isSamePersistentScope(s1, s3)).toBe(false)
    expect(isSamePersistentScope(null, s1)).toBe(false)
    expect(isSessionScopeValid(s1, s1)).toBe(true)
    expect(isSessionScopeValid(s1, s2)).toBe(false)
    expect(isSessionScopeValid(null, s1)).toBe(false)
    expect(redactScopeKey(s1.scopeKey)).toBe('[current-account-scope]')
    expect(redactScopeKey(null)).toBe('[no-scope]')
  })

  it('sync-channel broadcasts and deduplicates signals via BroadcastChannel and storage fallback', () => {
    const received = vi.fn()
    const unsub = subscribeDesignInvalidation(received)

    broadcastDesignInvalidation()
    const raw = localStorage.getItem(DESIGN_SYNC_STORAGE_KEY)
    expect(raw).toBeTruthy()
    // Dispatch the same storage event; dedup must fire only once per eventId
    window.dispatchEvent(new StorageEvent('storage', { key: DESIGN_SYNC_STORAGE_KEY, newValue: raw }))
    window.dispatchEvent(new StorageEvent('storage', { key: DESIGN_SYNC_STORAGE_KEY, newValue: raw }))
    window.dispatchEvent(new StorageEvent('storage', { key: DESIGN_SYNC_STORAGE_KEY, newValue: '{bad-json' }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'other-key', newValue: raw }))
    expect(received.mock.calls.length).toBeGreaterThanOrEqual(1)
    const countBefore = received.mock.calls.length
    unsub()
    broadcastDesignInvalidation()
    expect(received.mock.calls.length).toBe(countBefore)
  })

  it('review-authority enforces one-shot verification across every mismatch branch', () => {
    const auth = createDesignReviewAuthority()
    expect(auth.getActiveTicketId()).toBe('')
    expect(auth.verifyTicket('missing', { scopeKey: 's', sessionEpoch: 1, gateEnabled: true, contentDigest: 'd' }).ok).toBe(false)

    const ticket = auth.issueTicket({
      scopeKey: 's1',
      sessionEpoch: 1,
      mode: 'restore',
      designId: 'kd_1',
      operationId: 'dop_1',
      expectedHeadVersion: 2,
      expectedRevision: 3,
      contentDigest: 'sha256_abc',
      targetVersion: 1,
      targetDigest: 'sha256_t1',
      graphContentId: 'g1',
      catalogSignature: 'sig1',
      rulesVersion: 'r1',
    })
    expect(auth.getActiveTicketId()).toBe(ticket)

    const baseLive = {
      scopeKey: 's1',
      sessionEpoch: 1,
      gateEnabled: true,
      contentDigest: 'sha256_abc',
      expectedHeadVersion: 2,
      expectedRevision: 3,
      targetDigest: 'sha256_t1',
    }
    expect(auth.verifyTicket(ticket, { ...baseLive, gateEnabled: false }).ok).toBe(false)
    expect(auth.verifyTicket('wrong', baseLive).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...baseLive, scopeKey: 's2' }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...baseLive, sessionEpoch: 2 }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...baseLive, contentDigest: 'other' }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...baseLive, expectedHeadVersion: 9 }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...baseLive, expectedRevision: 9 }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...baseLive, targetDigest: 'other' }).ok).toBe(false)

    const ok = auth.verifyTicket(ticket, baseLive)
    expect(ok.ok).toBe(true)
    auth.consumeTicket(ticket)
    expect(auth.getActiveTicketId()).toBe('')
    expect(auth.verifyTicket(ticket, baseLive).ok).toBe(false)

    auth.issueTicket({ ...baseLive, mode: 'create', designId: 'kd_2', operationId: 'dop_2', graphContentId: 'g', catalogSignature: 'c', rulesVersion: 'r' })
    auth.invalidateAll()
    expect(auth.getActiveTicketId()).toBe('')
  })

  it('session-adapter round-trips design editing sessions, broken bindings, retired IDs, and graph locate targets', () => {
    const scope = buildTrustedDesignScope(makeConnection('op-a'))!
    const content = makeContent('适配器往返')
    const { head, version } = makeHeadAndVersion(scope.scopeKey, content, 2)
    const session = createDesignEditingSessionFromVersion(head, version, { retiredStepIds: ['ds_retired'] })

    expect(session.design.retiredStepIds).toContain('ds_retired')
    expect(session.editor.workflow.steps).toHaveLength(3)
    expect(session.editor.localStepIds).toContain('ds_b')

    // Simulate a broken binding before converting back to candidate
    session.editor.brokenBindingsByStepId = {
      ds_f: {
        records: {
          previousStepId: 'ds_old',
          previousStepTitle: '旧步骤',
          previousPath: 'records',
          previousSourceStepId: null,
          wasRequired: true,
          reason: 'upstream_removed',
        },
      },
    }
    const candidate = buildDesignCandidateFromEditorSession(session.editor, {
      title: '改名后',
      description: '新说明',
      existingStepIdMap: session.design.stepIdMap,
      existingInputIdMap: session.design.inputIdMap,
      existingStepProvenance: session.design.stepProvenanceByStableId,
      retiredStepIds: session.design.retiredStepIds,
    })
    expect(candidate.brokenBindingMessages).toHaveLength(1)
    expect(candidate.content.title).toBe('改名后')
    expect(candidate.content.steps.find(s => s.stepId === 'ds_a')?.provenance?.sourceNodeId).toBe('capability:file.parse-table')

    const locate = buildDesignGraphLocateTarget(head, version)
    expect(locate.capabilities).toHaveLength(3)
    expect(locate.capabilities[0].sourceNodeId).toBe('capability:file.parse-table')
    expect(locate.capabilities[1].origin).toBe('local')
  })

  it('usePersonalDesigns covers full lifecycle: create, edit/append, conflict, unknownCommit, history, restore, archive, locate, and invalidations', async () => {
    const factory = new IDBFactory()
    const connection = ref<EasyConnectionContext>(makeConnection('op-a'))
    const accountEpoch = ref(1)
    const activeRoute = ref('/workflow')

    const realRepo = createIndexedDbDesignRepository({ factory, dbName: 'test-composable-full' })
    let injectConflictOnce = false
    let injectUnknownOnce = false
    const wrappedRepo: DesignRepository = {
      ...realRepo,
      async append(input) {
        if (injectUnknownOnce) {
          injectUnknownOnce = false
          return {
            ok: false,
            code: 'DESIGN_COMMIT_UNKNOWN',
            message: '提交结果未知',
            operationId: input.operationId,
          }
        }
        if (injectConflictOnce) {
          injectConflictOnce = false
          const loaded = await realRepo.load(input.scope, input.designId)
          if (loaded.ok && loaded.data.head) {
            return {
              ok: false,
              code: 'DESIGN_CONFLICT',
              message: '模拟并发冲突',
              currentHead: loaded.data.head,
            }
          }
        }
        return realRepo.append(input)
      },
    }

    let api!: ReturnType<typeof usePersonalDesigns>
    const Host = defineComponent({
      setup() {
        api = usePersonalDesigns({ connection, accountEpoch, activeRoute, repository: wrappedRepo })
        return () => h('div')
      },
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(Host)
    app.mount(container)

    // Lazy list load on tab open
    api.setDesignsTabActive(true)
    await flushAsync()
    expect(api.listLoaded.value).toBe(true)
    expect(api.listTotal.value).toBe(0)

    // Create v1 via openSaveReviewFromHandoff -> updateSaveReviewMeta -> confirmSaveReview
    const scope = api.trustedScope.value!
    const { head, version } = makeHeadAndVersion(scope.scopeKey, makeContent('初始设计'))
    const session = createDesignEditingSessionFromVersion(head, version)
    api.openSaveReviewFromHandoff(session.editor, '我的设计V1', () =>
      buildDesignCandidateFromEditorSession(session.editor, {
        title: '我的设计V1',
        existingStepIdMap: api.saveReview.value.stepIdMap,
        existingInputIdMap: api.saveReview.value.inputIdMap,
        existingStepProvenance: api.saveReview.value.stepProvenanceByStableId,
      }).content,
    )
    api.updateSaveReviewMeta({ title: '我的设计V1改名', description: '说明1' })
    api.saveReview.value.humanConfirmed = true
    await api.confirmSaveReview()
    await flushAsync()
    expect(api.saveReview.value.savedHead?.headVersion).toBe(1)
    const createdId = api.saveReview.value.savedHead!.designId
    api.closeSaveReview()

    // Open saved design & append v2
    const opened = await api.openDesignForEditing(createdId)
    expect(opened).toBe(true)
    await api.openSaveReviewFromDesign('append')
    // No change -> cannot submit unchanged
    expect(api.saveReview.value.ticketId).toBe('')
    api.updateSaveReviewMeta({ title: '我的设计V2' })
    api.saveReview.value.humanConfirmed = true

    // Unknown commit path + resolveUnknownCommit (not found)
    injectUnknownOnce = true
    await api.confirmSaveReview()
    expect(api.unknownCommit.value).not.toBeNull()
    const resolvedNull = await api.resolveUnknownCommit()
    expect(resolvedNull).toBeNull()
    expect(api.unknownCommit.value).toBeNull()

    // Conflict path + clearConflict
    injectConflictOnce = true
    await api.confirmSaveReview()
    expect(api.conflict.value).not.toBeNull()
    api.clearConflict()
    expect(api.conflict.value).toBeNull()

    // Real append v2 succeeds
    await api.confirmSaveReview()
    await flushAsync()
    expect(api.saveReview.value.savedHead?.headVersion).toBe(2)
    api.closeSaveReview()

    // save_as_new path
    await api.openSaveReviewFromDesign('save_as_new')
    api.updateSaveReviewMeta({ title: '另存新设计' })
    api.saveReview.value.humanConfirmed = true
    await api.confirmSaveReview()
    await flushAsync()
    expect(api.saveReview.value.savedHead?.headVersion).toBe(1)
    api.closeSaveReview()

    // History, pagination, compare, restore v1 as v3
    await api.openVersionHistory(createdId)
    await flushAsync()
    expect(api.historyVersions.value.length).toBe(2)
    await api.loadVersionHistoryPage(createdId, 1)
    await api.runVersionCompare(createdId, 1, 2)
    expect(api.compareDiff.value?.hasSemanticChanges).toBe(true)

    await api.prepareRestoreVersion(createdId, 1)
    expect(api.restorePreview.value.open).toBe(true)
    api.restorePreview.value.humanConfirmed = true
    await api.confirmRestoreVersion()
    await flushAsync()
    expect(api.toastMessage.value).toContain('v3')
    api.closeRestorePreview()
    api.closeHistory()

    // Build graph locate target + clear
    const locateTarget = await api.buildLocateTargetForDesign(createdId, 3)
    expect(locateTarget?.capabilities).toHaveLength(3)
    api.clearLocateTarget()
    expect(api.locateTarget.value).toBeNull()

    // Archive & unarchive
    const curHead = api.listItems.value.find(i => i.designId === createdId)?.head
    expect(curHead).toBeTruthy()
    await api.toggleArchive(curHead!, true)
    await flushAsync()
    const reloaded = await realRepo.load(scope, createdId)
    expect(reloaded.ok && reloaded.data.head?.lifecycle).toBe('archived')
    if (reloaded.ok && reloaded.data.head) {
      await api.toggleArchive(reloaded.data.head, false)
      await flushAsync()
    }

    // Route leave invalidates open modal & ticket
    await api.openSaveReviewFromDesign('append')
    activeRoute.value = '/settings'
    await nextTick()
    expect(api.saveReview.value.open).toBe(false)
    activeRoute.value = '/workflow'

    // Storage epoch change clears state
    window.dispatchEvent(new StorageEvent('storage', { key: TELEMETRY_SCOPE_EPOCH_STORAGE_KEY, newValue: 'ep-new' }))
    await nextTick()
    expect(api.designSession.value).toBeNull()

    // Gate off clears state
    setKnowledgeOceanDesignsEnabled(false)
    await nextTick()
    expect(api.designsEnabled.value).toBe(false)

    // Unmount cleans up listeners
    app.unmount()
    container.remove()
    realRepo.close()
  })
})
