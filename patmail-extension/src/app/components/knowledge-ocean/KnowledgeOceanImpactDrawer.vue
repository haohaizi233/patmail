<script setup lang="ts">
import { ref, watch } from 'vue'
import type { AssetImpactDetail } from '../../../knowledge-ocean/ocean-impact-view.mjs'

const props = defineProps<{
  detail: AssetImpactDetail
  pairedWorkflowId?: string | null
  previousAssetId?: string | null
  displayedLinkCount: number
  knownLinkCount: number
  capped: boolean
  activeTab?: 'scope' | 'evidence' | 'reuse'
}>()

const emit = defineEmits<{
  'update:activeTab': [tab: 'scope' | 'evidence' | 'reuse']
  'hold-workflow': [workflowId: string]
  'release-hold': []
  'select-node': [nodeId: string]
  'return-prev': []
  'copy-locator': [text: string]
  'expand-more': []
}>()

const tab = ref<'scope' | 'evidence' | 'reuse'>(props.activeTab ?? 'scope')
const expandedWfId = ref<string>(props.detail.pathEvidence[0]?.workflowId ?? '')
let holdTimer: ReturnType<typeof setTimeout> | null = null
let heldWf: string | null = null

watch(
  () => props.activeTab,
  next => {
    if (next) tab.value = next
  },
)

watch(
  () => props.detail.impactScope.assetId,
  () => {
    expandedWfId.value = props.detail.pathEvidence[0]?.workflowId ?? ''
  },
)

function setTab(next: 'scope' | 'evidence' | 'reuse'): void {
  tab.value = next
  emit('update:activeTab', next)
}

function clearHoldTimer(): void {
  if (holdTimer !== null) {
    clearTimeout(holdTimer)
    holdTimer = null
  }
}

function onWfPointerDown(wfId: string): void {
  clearHoldTimer()
  heldWf = wfId
  holdTimer = setTimeout(() => {
    holdTimer = null
    if (heldWf === wfId) emit('hold-workflow', wfId)
  }, 240)
}

function onWfPointerUp(): void {
  clearHoldTimer()
  if (heldWf) {
    heldWf = null
    emit('release-hold')
  }
}

function onWfKeyDown(wfId: string, ev: KeyboardEvent): void {
  if (ev.code === 'Space') {
    ev.preventDefault()
    heldWf = wfId
    emit('hold-workflow', wfId)
  } else if (ev.key === 'Enter') {
    ev.preventDefault()
    expandedWfId.value = wfId
    setTab('evidence')
  }
}

function onWfKeyUp(ev: KeyboardEvent): void {
  if (ev.code === 'Space') {
    ev.preventDefault()
    heldWf = null
    emit('release-hold')
  }
}

function openWorkflowEvidence(wfId: string): void {
  expandedWfId.value = wfId
  setTab('evidence')
}
</script>

<template>
  <section class="ko-impact-drawer" data-testid="ko-impact-drawer" aria-label="资产影响与复用详情">
    <div v-if="previousAssetId" style="margin-bottom:6px;">
      <button
        type="button"
        class="ko-btn ko-btn-sm"
        data-testid="ko-return-prev-asset"
        @click="emit('return-prev')"
      >← 返回原资产</button>
    </div>

    <div class="ko-drawer-tabs" role="tablist" aria-label="影响详情分页">
      <button
        type="button"
        role="tab"
        class="ko-drawer-tab"
        :class="{ 'is-active': tab === 'scope' }"
        :aria-selected="tab === 'scope'"
        data-testid="ko-tab-scope"
        @click="setTab('scope')"
      >影响范围</button>
      <button
        type="button"
        role="tab"
        class="ko-drawer-tab"
        :class="{ 'is-active': tab === 'evidence' }"
        :aria-selected="tab === 'evidence'"
        data-testid="ko-tab-evidence"
        @click="setTab('evidence')"
      >路径依据</button>
      <button
        type="button"
        role="tab"
        class="ko-drawer-tab"
        :class="{ 'is-active': tab === 'reuse' }"
        :aria-selected="tab === 'reuse'"
        data-testid="ko-tab-reuse"
        @click="setTab('reuse')"
      >复用参考</button>
    </div>

    <!-- Tab 1: Impact Scope -->
    <div v-if="tab === 'scope'" class="ko-drawer-body" role="tabpanel" data-testid="ko-panel-scope">
      <div class="ko-card">
        <div class="ko-impact-kpis">
          <div>
            <span class="ko-kpi-num" data-testid="ko-impact-wf-count">{{ detail.impactScope.credibleWorkflowCount }}</span>
            <span class="ko-kpi-lbl">引用工作流</span>
          </div>
          <div>
            <span class="ko-kpi-num" data-testid="ko-impact-direct-count">{{ detail.impactScope.directReferenceCount }}</span>
            <span class="ko-kpi-lbl">直接引用节点</span>
          </div>
          <div>
            <span class="ko-kpi-num">{{ detail.impactScope.conditionalWorkflowCount }}</span>
            <span class="ko-kpi-lbl">含条件分支</span>
          </div>
        </div>
        <div style="font-size:10px;color:#93b4ec;margin-top:4px;">
          作用范围：{{ detail.impactScope.scopeLabel }} · {{ detail.impactScope.scopeCertainty }}
        </div>
      </div>

      <div v-if="capped" class="ko-cap-banner" data-testid="ko-impact-capped-banner">
        <span>已显示 {{ displayedLinkCount }} 条，已知 {{ knownLinkCount }} 条</span>
        <button type="button" class="ko-btn ko-btn-sm" style="margin-left:6px;" @click="emit('expand-more')">
          查看更多
        </button>
      </div>

      <div v-if="detail.impactScope.coverageGaps.length" class="ko-notice-banner" data-testid="ko-impact-gaps">
        <div v-for="(gap, i) in detail.impactScope.coverageGaps" :key="i">• {{ gap }}</div>
      </div>

      <div class="ko-section-label">
        引用工作流（{{ detail.impactScope.workflowItems.length }} · 按住仅看该路径）
      </div>
      <div class="ko-list" data-testid="ko-impact-workflow-list">
        <div
          v-for="wf in detail.impactScope.workflowItems"
          :key="wf.workflowId"
          class="ko-list-row"
          :class="{ 'is-held': pairedWorkflowId === wf.workflowId }"
        >
          <button
            type="button"
            class="ko-row-main"
            :data-testid="`ko-impact-wf-${wf.workflowId.replace(/^workflow:/, '')}`"
            @pointerdown="onWfPointerDown(wf.workflowId)"
            @pointerup="onWfPointerUp"
            @pointercancel="onWfPointerUp"
            @pointerleave="onWfPointerUp"
            @keydown="onWfKeyDown(wf.workflowId, $event)"
            @keyup="onWfKeyUp"
            @click="openWorkflowEvidence(wf.workflowId)"
          >
            <span>{{ wf.label }}</span>
            <span
              style="margin-left:6px;"
              :class="wf.grade === 'conditional' ? 'ko-badge-cond' : 'ko-badge-ok'"
            >{{ wf.grade === 'conditional' ? '条件' : '确定' }}</span>
            <span v-if="wf.isOutOfBudget" class="ko-badge-cond" style="margin-left:4px;">超预算</span>
          </button>
        </div>
        <p v-if="detail.impactScope.workflowItems.length === 0" class="ko-notice-banner">
          当前视图内未发现引用该资产的可信工作流。
        </p>
      </div>

      <div
        v-if="detail.impactScope.removedPaths.length > 0"
        class="ko-card"
        style="margin-top:6px;border-color:rgba(248,113,113,0.4);"
        data-testid="ko-removed-paths-panel"
      >
        <div class="ko-section-label" style="margin:0;color:#fca5a5;">
          旧版已移除路径（仅基线存在 · {{ detail.impactScope.removedPaths.length }}）
        </div>
        <div v-for="rem in detail.impactScope.removedPaths" :key="rem.seedId" class="ko-mono" style="font-size:10px;">
          {{ rem.fromId }} → {{ rem.toId }}（原工作流：{{ rem.baseWorkflowIds.join(', ') || '无' }}）
        </div>
      </div>
    </div>

    <!-- Tab 2: Path Evidence -->
    <div v-else-if="tab === 'evidence'" class="ko-drawer-body" role="tabpanel" data-testid="ko-panel-evidence">
      <div v-for="group in detail.pathEvidence" :key="group.workflowId" class="ko-card">
        <button
          type="button"
          class="ko-link-btn"
          style="display:flex;justify-content:space-between;align-items:center;"
          :data-testid="`ko-evidence-wf-${group.workflowId.replace(/^workflow:/, '')}`"
          @click="expandedWfId = expandedWfId === group.workflowId ? '' : group.workflowId"
        >
          <strong>{{ group.workflowLabel }}</strong>
          <span :class="group.grade === 'conditional' ? 'ko-badge-cond' : 'ko-badge-ok'">
            {{ group.grade === 'conditional' ? '条件路径' : '确定路径' }} · {{ group.segments.length }} 段
          </span>
        </button>

        <div v-if="expandedWfId === group.workflowId" class="ko-evidence-segments">
          <div v-for="seg in group.segments" :key="seg.linkId" class="ko-seg-item">
            <div style="display:flex;justify-content:space-between;gap:4px;font-size:11px;">
              <span>
                <button type="button" class="ko-inline-node" @click="emit('select-node', seg.source)">
                  {{ seg.sourceLabel }}
                </button>
                →
                <button type="button" class="ko-inline-node" @click="emit('select-node', seg.target)">
                  {{ seg.targetLabel }}
                </button>
              </span>
              <span :class="seg.grade === 'conditional' ? 'ko-badge-cond' : 'ko-badge-ok'">
                {{ seg.grade === 'conditional' ? '条件' : '确定' }}
              </span>
            </div>
            <div class="ko-mono" style="font-size:10px;color:#93b4ec;">
              {{ seg.relation }} · 根:{{ seg.rootPathGrade }} / 段:{{ seg.segmentGrade }}
              <template v-if="seg.hiddenNodeCount > 0"> · 折叠 {{ seg.hiddenNodeCount }} 节点</template>
            </div>
            <div v-for="ev in seg.evidence.slice(0, 3)" :key="ev.id" class="ko-ev-line">
              <span class="ko-mono">{{ ev.repoRelativePath }}:{{ ev.lineStart }}-{{ ev.lineEnd }}</span>
              <span v-if="ev.symbol" style="color:#cbd5e1;"> · {{ ev.symbol }}</span>
              <button
                type="button"
                class="ko-btn ko-btn-sm"
                style="margin-left:4px;height:18px;font-size:10px;padding:0 5px;"
                @click="emit('copy-locator', `${ev.repoRelativePath}:${ev.lineStart}-${ev.lineEnd} ${ev.symbol}`)"
              >复制</button>
            </div>
          </div>
          <div v-if="group.oobEdgeIds.length" class="ko-mono" style="font-size:10px;color:#fde68a;">
            范围外原边链：{{ group.oobEdgeIds.join(' -> ') }}
          </div>
        </div>
      </div>
      <p v-if="detail.pathEvidence.length === 0" class="ko-notice-banner">
        当前视图内无可展开的依赖路径证据。
      </p>
    </div>

    <!-- Tab 3: Reuse Reference -->
    <div v-else class="ko-drawer-body" role="tabpanel" data-testid="ko-panel-reuse">
      <div
        v-if="detail.reuseReference.isInternalInfrastructure"
        class="ko-cap-banner"
        data-testid="ko-internal-infra-warning"
      >
        {{ detail.reuseReference.internalInfraWarning }}
      </div>

      <div class="ko-card">
        <div class="ko-section-label" style="margin:0;">复用事实（按工作流去重，非调用频次）</div>
        <div style="font-size:11px;color:#cbd5e1;">
          已知引用工作流数：<strong>{{ detail.reuseReference.reuseWorkflowCount }}</strong>
        </div>
        <div v-if="detail.reuseReference.representativeWorkflows.length" style="margin-top:4px;display:flex;flex-direction:column;gap:3px;">
          <div v-for="wf in detail.reuseReference.representativeWorkflows" :key="wf.workflowId" style="font-size:11px;">
            • {{ wf.label }}（{{ wf.grade === 'conditional' ? '条件' : '确定' }}）
          </div>
        </div>
      </div>

      <div v-if="detail.reuseReference.conditionsAndBoundaries.length" class="ko-card">
        <div class="ko-section-label" style="margin:0;">已知条件与边界</div>
        <div v-for="(c, i) in detail.reuseReference.conditionsAndBoundaries" :key="i" style="font-size:11px;color:#fde68a;">
          • {{ c }}
        </div>
      </div>

      <div v-if="detail.reuseReference.missingEvidenceGaps.length" class="ko-card">
        <div class="ko-section-label" style="margin:0;">复用前待核实依据</div>
        <div v-for="(g, i) in detail.reuseReference.missingEvidenceGaps" :key="i" style="font-size:11px;color:#cbd5e1;">
          • {{ g }}
        </div>
      </div>

      <div v-if="detail.reuseReference.recommendedModules.length" class="ko-card">
        <div class="ko-section-label" style="margin:0;">优先阅读模块</div>
        <div v-for="m in detail.reuseReference.recommendedModules" :key="m.repoRelativePath" class="ko-mono" style="font-size:10px;">
          {{ m.repoRelativePath }}（{{ m.refCount }} 处证据）
        </div>
      </div>
    </div>
  </section>
</template>
