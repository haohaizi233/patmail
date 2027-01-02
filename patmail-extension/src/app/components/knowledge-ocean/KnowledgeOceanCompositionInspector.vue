<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { recommendCandidatesForOutput } from '../../../knowledge-ocean/composition/candidates'
import {
  describeBindingZh,
  evaluateTargetBinding,
  serializeBinding,
  typeLabelZh,
  verifyPendingProposal,
  type BindingEntryPoint,
  type PendingBindingProposal,
} from '../../../knowledge-ocean/composition/field-evidence'
import type {
  CandidateConnection,
  CapabilityCatalogEntry,
  CapabilityCatalogIndex,
  DraftInputDeclaration,
  DraftState,
  DraftStep,
  PreviewAssessment,
} from '../../../knowledge-ocean/composition/types'
import type { ParameterBinding, ParameterType } from '../../../workflow/capabilities/types'

const props = defineProps<{
  catalogIndex: CapabilityCatalogIndex
  draft: DraftState
  assessment: PreviewAssessment
  selectedCapability: CapabilityCatalogEntry | null
  selectedStep: DraftStep | null
  selectedOutputKey: string | null
  viewMode?: string
}>()

const emit = defineEmits<{
  'select-output': [outputKey: string | null]
  'preview-candidate': [candidate: CandidateConnection | null]
  'add-input': [input: DraftInputDeclaration]
  'bind-param': [stepId: string, parameterKey: string, binding: ParameterBinding]
  'unbind-param': [stepId: string, parameterKey: string]
  'set-output-fields': [stepId: string, outputKey: string, fields: string[]]
  'connect-candidate': [candidate: CandidateConnection]
  'add-capability': [capabilityId: string]
  'select-step': [stepId: string]
}>()

const newInputName = ref('tableText')
const newInputType = ref<ParameterType>('string')
const newInputFields = ref('')
const showIncompatible = ref(false)
const pendingProposal = ref<PendingBindingProposal | null>(null)
const trialError = ref<{ message: string; sourceLabel: string; targetLabel: string } | null>(null)
const trialNotice = ref<string>('')
const trialTargetParam = ref('records')
const trialSourceRef = ref('')

const activeEntry = computed<CapabilityCatalogEntry | null>(() => {
  if (props.selectedStep) {
    return props.catalogIndex.byCapabilityId.get(props.selectedStep.capabilityId) ?? null
  }
  return props.selectedCapability
})

const allActiveParams = computed(() => {
  if (!activeEntry.value) return []
  return [...activeEntry.value.requiredInputs, ...activeEntry.value.optionalParameters]
})

const stepDiagnostics = computed(() => {
  if (!props.selectedStep) return props.assessment.diagnostics
  return props.assessment.diagnostics.filter(d => !d.stepId || d.stepId === props.selectedStep!.stepId)
})

const upstreamSteps = computed(() => {
  if (!props.selectedStep) return []
  const idx = props.draft.steps.findIndex(s => s.stepId === props.selectedStep!.stepId)
  return idx > 0 ? props.draft.steps.slice(0, idx) : []
})

const trialOutputOptions = computed(() => {
  const out: Array<{ value: string; label: string; stepId: string; outputKey: string; type: string }> = []
  for (const up of upstreamSteps.value) {
    const entry = props.catalogIndex.byCapabilityId.get(up.capabilityId)
    if (!entry) continue
    for (const o of entry.outputs) {
      out.push({
        value: `${up.stepId}::${o.key}`,
        label: `${up.title} (${up.stepId}).${o.key} : ${typeLabelZh(o.type)}`,
        stepId: up.stepId,
        outputKey: o.key,
        type: o.type,
      })
    }
  }
  return out
})

const candidates = computed(() => {
  if (!props.selectedStep || !props.selectedOutputKey) {
    return {
      recommended: [] as CandidateConnection[],
      unknown: [] as CandidateConnection[],
      incompatible: [] as CandidateConnection[],
    }
  }
  return recommendCandidatesForOutput({
    draft: props.draft,
    sourceStepId: props.selectedStep.stepId,
    outputKey: props.selectedOutputKey,
    catalogIndex: props.catalogIndex,
  })
})

function clearTransient(resetTrialTarget = false): void {
  pendingProposal.value = null
  trialError.value = null
  trialNotice.value = ''
  trialSourceRef.value = ''
  if (resetTrialTarget && allActiveParams.value.length > 0) {
    const hasRecords = allActiveParams.value.some(p => p.key === 'records')
    trialTargetParam.value = hasRecords ? 'records' : allActiveParams.value[0].key
  }
  emit('preview-candidate', null)
}

// Scope Inspector transient state strictly to (selectedStepId, draft.revision, viewMode)
watch(
  () => [props.selectedStep?.stepId ?? null, props.draft.revision, props.viewMode ?? 'business'],
  ([newStepId], [oldStepId]) => {
    clearTransient(newStepId !== oldStepId)
  },
)

function submitInputDecl(): void {
  const name = newInputName.value.trim()
  if (!name) return
  const fields = newInputFields.value
    .split(/[,，\s]+/)
    .map(s => s.trim())
    .filter(Boolean)
  emit('add-input', {
    name,
    label: name,
    type: newInputType.value,
    required: true,
    ...(fields.length > 0 ? { itemFields: fields } : {}),
  })
}

function bindingSummary(b: ParameterBinding | undefined): string {
  return describeBindingZh(b)
}

function outputFieldsText(outputKey: string): string {
  return props.selectedStep?.declaredOutputItemFields?.[outputKey]?.join(', ') ?? ''
}

function onOutputFieldsChange(outputKey: string, raw: string): void {
  if (!props.selectedStep) return
  const fields = raw
    .split(/[,，\s]+/)
    .map(s => s.trim())
    .filter(Boolean)
  emit('set-output-fields', props.selectedStep.stepId, outputKey, fields)
}

function makePreviewCandidateFromDecision(
  sourceStepId: string,
  outputKey: string,
  targetEntry: CapabilityCatalogEntry,
  targetStepId: string | null,
  parameterKey: string,
  decision: ReturnType<typeof evaluateTargetBinding>,
): CandidateConnection {
  const paramSchema = targetEntry.parameterByKey.get(parameterKey)
  return {
    sourceStepId,
    outputKey,
    sourceType: decision.sourceEvidence.type ?? 'unknown',
    targetCapabilityId: targetEntry.capabilityId,
    targetCapabilityTitle: targetEntry.title,
    targetCapabilityVersion: targetEntry.version ?? 1,
    targetStepId,
    targetParameterKey: parameterKey,
    targetParameterLabel: paramSchema?.label ?? parameterKey,
    targetType: paramSchema?.type ?? 'unknown',
    compatibility: decision.compatibility,
    review: decision.review,
    reason: decision.reason,
    missingConditions: [...decision.missingConditions],
    existingBinding: decision.existingBinding,
    isNewStep: targetStepId === null,
  }
}

/**
 * Unified proposal state machine shared by ALL 4 connection entrypoints:
 * candidate cards, trial dropdown, input symbol buttons, and keyboard triggers.
 */
function proposeBinding(params: {
  entryPoint: BindingEntryPoint
  targetEntry: CapabilityCatalogEntry
  targetStepId: string | null
  parameterKey: string
  binding: ParameterBinding
  sourceStepId: string | null
  outputKey: string | null
}): void {
  trialError.value = null
  trialNotice.value = ''
  pendingProposal.value = null

  const { entryPoint, targetEntry, targetStepId, parameterKey, binding, sourceStepId, outputKey } = params
  const decision = evaluateTargetBinding({
    draft: props.draft,
    targetEntry,
    targetStepId,
    parameterKey,
    binding,
    catalogIndex: props.catalogIndex,
    checkOrderAndCycle: targetStepId !== null,
  })
  const sourceLabel = describeBindingZh(binding)
  const targetLabel = `${targetStepId ?? targetEntry.capabilityId}.${parameterKey}`

  // Same binding: info notice, 0 history push
  if (decision.isSameBinding) {
    trialNotice.value = `已连接相同来源：${sourceLabel} → ${targetLabel}（未新增历史）`
    emit('preview-candidate', null)
    return
  }

  // Blocked / mismatch / cycle / forbidden: reject without mutating draft or losing old binding!
  if (!decision.allowed) {
    trialError.value = {
      sourceLabel,
      targetLabel,
      message: decision.reason,
    }
    if (sourceStepId && outputKey) {
      emit(
        'preview-candidate',
        makePreviewCandidateFromDecision(sourceStepId, outputKey, targetEntry, targetStepId, parameterKey, decision),
      )
    } else {
      emit('preview-candidate', null)
    }
    return
  }

  const proposal: PendingBindingProposal = {
    draftRevision: props.draft.revision,
    entryPoint,
    sourceStepId,
    outputKey,
    targetCapabilityId: targetEntry.capabilityId,
    targetStepId,
    targetParameterKey: parameterKey,
    binding,
    originalBindingSignature: serializeBinding(decision.existingBinding),
    isNewStep: targetStepId === null,
    decision,
    sourceLabel,
    targetLabel,
  }

  // Existing different binding ALWAYS requires explicit confirmation across ALL entrypoints
  if (decision.requiresConfirmReplace) {
    pendingProposal.value = proposal
    if (sourceStepId && outputKey) {
      emit(
        'preview-candidate',
        makePreviewCandidateFromDecision(sourceStepId, outputKey, targetEntry, targetStepId, parameterKey, decision),
      )
    }
    return
  }

  // Trial dropdown NEVER mutates draft on click — shows preview requiring explicit confirm
  if (entryPoint === 'trial') {
    pendingProposal.value = proposal
    if (sourceStepId && outputKey) {
      emit(
        'preview-candidate',
        makePreviewCandidateFromDecision(sourceStepId, outputKey, targetEntry, targetStepId, parameterKey, decision),
      )
    }
    return
  }

  // Unbound legal target from candidate card / input button commits directly once
  commitProposal(proposal)
}

function commitProposal(proposal: PendingBindingProposal): void {
  const verified = verifyPendingProposal(proposal, props.draft, props.catalogIndex)
  if (!verified.ok) {
    pendingProposal.value = null
    trialError.value = {
      sourceLabel: proposal.sourceLabel,
      targetLabel: proposal.targetLabel,
      message: verified.message,
    }
    emit('preview-candidate', null)
    return
  }
  pendingProposal.value = null
  trialError.value = null
  trialNotice.value = ''
  if (proposal.isNewStep && proposal.sourceStepId && proposal.outputKey) {
    const targetEntry = props.catalogIndex.byCapabilityId.get(proposal.targetCapabilityId)
    if (!targetEntry) return
    emit(
      'connect-candidate',
      makePreviewCandidateFromDecision(
        proposal.sourceStepId,
        proposal.outputKey,
        targetEntry,
        null,
        proposal.targetParameterKey,
        verified.decision,
      ),
    )
    emit('preview-candidate', null)
    return
  }
  if (!proposal.targetStepId) return
  emit('bind-param', proposal.targetStepId, proposal.targetParameterKey, proposal.binding)
  emit('preview-candidate', null)
}

function onTryConnect(): void {
  if (!props.selectedStep || !activeEntry.value) return
  const picked = trialOutputOptions.value.find(o => o.value === trialSourceRef.value)
  if (!picked) return
  proposeBinding({
    entryPoint: 'trial',
    targetEntry: activeEntry.value,
    targetStepId: props.selectedStep.stepId,
    parameterKey: trialTargetParam.value,
    binding: { source: 'step', stepId: picked.stepId, path: picked.outputKey },
    sourceStepId: picked.stepId,
    outputKey: picked.outputKey,
  })
}

function onClickBindInput(paramKey: string, inputName: string): void {
  if (!props.selectedStep || !activeEntry.value) return
  proposeBinding({
    entryPoint: 'input_button',
    targetEntry: activeEntry.value,
    targetStepId: props.selectedStep.stepId,
    parameterKey: paramKey,
    binding: { source: 'input', name: inputName },
    sourceStepId: null,
    outputKey: null,
  })
}

function onClickCandidateConnect(c: CandidateConnection, entryPoint: BindingEntryPoint = 'candidate'): void {
  const targetEntry = props.catalogIndex.byCapabilityId.get(c.targetCapabilityId)
  if (!targetEntry) return
  proposeBinding({
    entryPoint,
    targetEntry,
    targetStepId: c.targetStepId,
    parameterKey: c.targetParameterKey,
    binding: { source: 'step', stepId: c.sourceStepId, path: c.outputKey },
    sourceStepId: c.sourceStepId,
    outputKey: c.outputKey,
  })
}

function confirmPendingProposal(): void {
  if (!pendingProposal.value) return
  commitProposal(pendingProposal.value)
}

function cancelTrial(): void {
  clearTransient(false)
}
</script>

<template>
  <section class="ko-comp-inspector" data-testid="ko-composition-inspector" aria-label="能力与组合预演详情">
    <div class="ko-card" style="background:rgba(16,32,64,0.85);">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
        <strong style="font-size:12px;">组合预演 · 未执行</strong>
        <span
          :class="assessment.state === 'invalid' ? 'ko-badge-err' : assessment.state === 'structurally_valid' ? 'ko-badge-ok' : 'ko-badge-cond'"
          data-testid="ko-composition-state-badge"
        >{{ assessment.summaryText }}</span>
      </div>
    </div>

    <!-- Memory-only input declaration -->
    <div class="ko-card">
      <div class="ko-section-label" style="margin:0;">预演输入符号（仅内存，禁填真实数据）</div>
      <div style="display:flex;gap:4px;flex-wrap:wrap;">
        <input
          v-model="newInputName"
          type="text"
          class="ko-search"
          style="flex:1;min-width:90px;height:26px;"
          data-testid="ko-composition-input-name"
          placeholder="如 tableText"
          aria-label="输入符号名"
        />
        <select v-model="newInputType" class="ko-select" style="height:26px;" aria-label="输入符号类型">
          <option value="string">文本</option>
          <option value="array">数组</option>
          <option value="integer">整数</option>
          <option value="number">数字</option>
          <option value="boolean">布尔</option>
          <option value="object">对象</option>
        </select>
        <button
          type="button"
          class="ko-btn ko-btn-sm"
          data-testid="ko-composition-add-input"
          @click="submitInputDecl"
        >声明输入</button>
      </div>
      <input
        v-model="newInputFields"
        type="text"
        class="ko-search"
        style="width:100%;height:24px;font-size:11px;"
        placeholder="可选：声明行内字段（如 status, caseVolume）"
        aria-label="可选行内字段声明"
      />
      <div v-if="draft.inputs.length" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:2px;">
        <span v-for="inp in draft.inputs" :key="inp.name" class="ko-badge-ok">
          {{ inp.name }} : {{ typeLabelZh(inp.type) }}
        </span>
      </div>
    </div>

    <!-- Unified transient feedback (error / same-binding notice / replace or trial confirm) -->
    <div
      v-if="trialError"
      class="ko-error-banner"
      data-testid="ko-composition-trial-error"
      role="alert"
      style="font-size:10px;"
    >
      <div><strong>无法连接</strong>：{{ trialError.message }}</div>
      <div class="ko-mono">{{ trialError.sourceLabel }} → {{ trialError.targetLabel }}</div>
      <button
        type="button"
        class="ko-btn ko-btn-sm"
        style="margin-top:4px;"
        data-testid="ko-composition-trial-cancel"
        @click="cancelTrial"
      >取消试连</button>
    </div>

    <div
      v-if="trialNotice"
      class="ko-notice-banner"
      data-testid="ko-composition-trial-same"
      role="status"
      style="font-size:10px;"
    >
      <div>{{ trialNotice }}</div>
    </div>

    <div
      v-if="pendingProposal"
      class="ko-cap-banner"
      :data-testid="pendingProposal.decision.requiresConfirmReplace ? 'ko-composition-replace-confirm' : 'ko-composition-trial-confirm'"
      role="alert"
      style="font-size:10px;"
    >
      <template v-if="pendingProposal.decision.requiresConfirmReplace">
        <div>
          <strong>确认替换绑定？</strong>
          目标参数 <strong>{{ pendingProposal.targetParameterKey }}</strong> 原绑定为
          <span class="ko-mono">{{ describeBindingZh(pendingProposal.decision.existingBinding) }}</span>，
          拟替换为 <span class="ko-mono">{{ pendingProposal.sourceLabel }}</span>。
        </div>
        <div v-if="pendingProposal.decision.replaceImpactSummary" style="margin-top:3px;color:#fde68a;">
          影响：{{ pendingProposal.decision.replaceImpactSummary }}
        </div>
      </template>
      <template v-else>
        <div>
          <strong>试连预览（未写入）</strong>：
          <span class="ko-mono">{{ pendingProposal.sourceLabel }} → {{ pendingProposal.targetLabel }}</span>
        </div>
      </template>
      <div v-if="pendingProposal.decision.missingConditions.length" style="margin-top:3px;color:#fde68a;">
        待核对：{{ pendingProposal.decision.missingConditions.join('；') }}
      </div>
      <div style="display:flex;gap:6px;margin-top:5px;">
        <button
          type="button"
          class="ko-btn ko-btn-sm is-active"
          :data-testid="pendingProposal.decision.requiresConfirmReplace ? 'ko-composition-confirm-replace' : 'ko-composition-confirm-connect'"
          @click="confirmPendingProposal"
        >{{ pendingProposal.decision.requiresConfirmReplace ? '确认替换' : '确认连接' }}</button>
        <button
          type="button"
          class="ko-btn ko-btn-sm"
          :data-testid="pendingProposal.decision.requiresConfirmReplace ? 'ko-composition-cancel-replace' : 'ko-composition-trial-cancel'"
          @click="cancelTrial"
        >取消</button>
      </div>
    </div>

    <!-- Selected Capability or Draft Step -->
    <div v-if="activeEntry" class="ko-card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
        <strong style="font-size:13px;">{{ activeEntry.title }}</strong>
        <span v-if="activeEntry.version !== null" class="ko-badge-count">v{{ activeEntry.version }}</span>
      </div>
      <div class="ko-mono ko-regression-reason-path" style="color:#93b4ec;font-size:11px;">
        {{ activeEntry.capabilityId }}
        <template v-if="selectedStep"> · 步骤 {{ selectedStep.stepId }}</template>
      </div>
      <div style="font-size:11px;color:#cbd5e1;">{{ activeEntry.description }}</div>
      <div style="font-size:10px;color:#94a3b8;">
        {{ activeEntry.bindingStatusLabel }}
        <template v-if="activeEntry.versionStatus === 'undeclared_in_graph'"> · 图中未声明版本</template>
      </div>
      <button
        v-if="!selectedStep && activeEntry.connectable"
        type="button"
        class="ko-btn ko-btn-sm is-active"
        style="margin-top:4px;"
        @click="emit('add-capability', activeEntry.capabilityId)"
      >加入预演</button>

      <!-- Boundary & schema divergence notes -->
      <div v-if="activeEntry.boundaryNotes.length" class="ko-notice-banner" style="margin-top:6px;font-size:10px;">
        <div v-for="(note, idx) in activeEntry.boundaryNotes" :key="idx">• {{ note }}</div>
      </div>

      <!-- Inputs / Parameters -->
      <div class="ko-section-label">必需输入与可选参数（{{ activeEntry.requiredInputs.length }} 必填 / {{ activeEntry.optionalParameters.length }} 可选）</div>
      <div v-for="param in allActiveParams" :key="param.key" class="ko-card" style="padding:6px;background:rgba(10,20,42,0.75);">
        <div style="display:flex;justify-content:space-between;gap:4px;font-size:11px;">
          <span><strong>{{ param.label }}</strong> <span class="ko-mono">({{ param.key }})</span></span>
          <span :class="param.required ? 'ko-badge-cond' : 'ko-badge-count'">{{ typeLabelZh(param.type) }}</span>
        </div>
        <div v-if="selectedStep" style="display:flex;justify-content:space-between;align-items:center;gap:4px;margin-top:3px;font-size:10px;flex-wrap:wrap;">
          <span class="ko-mono">{{ bindingSummary(selectedStep.bindings[param.key]) }}</span>
          <span style="display:flex;gap:4px;flex-wrap:wrap;">
            <button
              v-for="inp in draft.inputs"
              :key="inp.name"
              type="button"
              class="ko-btn ko-btn-sm"
              :data-testid="`ko-composition-bind-${selectedStep.stepId}-${param.key}-input-${inp.name}`"
              @click="onClickBindInput(param.key, inp.name)"
            >绑 {{ inp.name }}</button>
            <button
              v-if="selectedStep.bindings[param.key]"
              type="button"
              class="ko-btn ko-btn-sm"
              @click="emit('unbind-param', selectedStep.stepId, param.key)"
            >断开</button>
          </span>
        </div>
      </div>

      <!-- Trial connect helper (never mutates draft directly; routes through unified state machine) -->
      <div v-if="selectedStep && trialOutputOptions.length" class="ko-card" style="padding:6px;margin-top:4px;background:rgba(15,28,56,0.8);">
        <div style="font-size:10px;color:#93b4ec;margin-bottom:3px;">试连上游输出</div>
        <div style="display:flex;gap:4px;flex-wrap:wrap;">
          <select v-model="trialSourceRef" class="ko-select" style="flex:1;min-width:120px;height:24px;font-size:10px;" data-testid="ko-composition-trial-source">
            <option value="">选择上游输出…</option>
            <option v-for="o in trialOutputOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
          <select v-model="trialTargetParam" class="ko-select" style="height:24px;font-size:10px;" data-testid="ko-composition-trial-target">
            <option v-for="p in allActiveParams" :key="p.key" :value="p.key">{{ p.key }}</option>
          </select>
          <button type="button" class="ko-btn ko-btn-sm" data-testid="ko-composition-trial-apply" @click="onTryConnect">试连</button>
        </div>
      </div>

      <!-- Outputs & Candidate recommendations -->
      <div class="ko-section-label">输出端口（点击查看候选下游）</div>
      <div class="ko-chip-row">
        <button
          v-for="out in activeEntry.outputs"
          :key="out.key"
          type="button"
          class="ko-chip"
          :class="{ 'is-active': selectedOutputKey === out.key }"
          :data-testid="`ko-composition-output-${out.key}`"
          @click="emit('select-output', selectedOutputKey === out.key ? null : out.key)"
        >{{ out.key }} : {{ typeLabelZh(out.type) }}</button>
      </div>
      <div
        v-if="selectedStep && activeEntry.outputs.some(o => o.type === 'array')"
        style="display:flex;flex-direction:column;gap:4px;margin-top:6px;"
      >
        <div
          v-for="out in activeEntry.outputs.filter(o => o.type === 'array')"
          :key="`out-fields-${out.key}`"
          style="display:flex;align-items:center;gap:6px;font-size:10px;flex-wrap:wrap;"
        >
          <span class="ko-mono">{{ out.key }} 输出字段声明：</span>
          <input
            type="text"
            class="ko-search"
            style="flex:1;min-width:120px;height:24px;font-size:10px;"
            placeholder="逗号分隔（如 status, caseVolume）"
            :value="outputFieldsText(out.key)"
            :data-testid="`ko-composition-output-fields-${selectedStep.stepId}-${out.key}`"
            :aria-label="`${out.key} 输出字段声明`"
            @change="e => onOutputFieldsChange(out.key, (e.target as HTMLInputElement).value)"
          />
        </div>
      </div>

      <div v-if="selectedStep && selectedOutputKey" style="margin-top:6px;">
        <div class="ko-section-label">推荐连接（{{ candidates.recommended.length }}）</div>
        <div
          v-for="c in candidates.recommended.slice(0, 8)"
          :key="`${c.targetStepId ?? c.targetCapabilityId}:${c.targetParameterKey}`"
          class="ko-card"
          style="padding:5px;margin-top:3px;font-size:10px;"
          @mouseenter="emit('preview-candidate', c)"
          @mouseleave="emit('preview-candidate', null)"
          @focusin="emit('preview-candidate', c)"
          @focusout="emit('preview-candidate', null)"
        >
          <div style="display:flex;justify-content:space-between;gap:4px;">
            <span><strong>{{ c.targetCapabilityTitle }}</strong>.{{ c.targetParameterKey }}</span>
            <span class="ko-badge-ok">{{ c.isNewStep ? '新增步骤' : '已有步骤' }}</span>
          </div>
          <div style="color:#94a3b8;">{{ c.reason }}</div>
          <div v-if="c.missingConditions.length" style="color:#fde68a;">{{ c.missingConditions.join('；') }}</div>
          <button
            type="button"
            class="ko-btn ko-btn-sm is-active"
            style="margin-top:3px;"
            :data-testid="`ko-composition-connect-${c.targetCapabilityId}-${c.targetParameterKey}`"
            @click="onClickCandidateConnect(c, 'candidate')"
            @keydown.enter.prevent="onClickCandidateConnect(c, 'keyboard')"
          >{{ c.isNewStep ? '加入并连接' : '连接' }}</button>
        </div>

        <details v-if="candidates.incompatible.length" style="margin-top:6px;font-size:10px;" :open="showIncompatible">
          <summary style="cursor:pointer;color:#fca5a5;">为什么不能连接（{{ candidates.incompatible.length }}）</summary>
          <div v-for="bad in candidates.incompatible.slice(0, 6)" :key="`bad-${bad.targetCapabilityId}-${bad.targetParameterKey}`" style="margin-top:3px;color:#fca5a5;">
            • {{ bad.targetCapabilityTitle }}<template v-if="bad.targetParameterKey">.{{ bad.targetParameterKey }}</template>：{{ bad.reason }}
          </div>
        </details>
      </div>
    </div>

    <!-- Diagnostics list -->
    <div v-if="stepDiagnostics.length" class="ko-card" data-testid="ko-composition-diagnostics">
      <div class="ko-section-label" style="margin:0;">静态诊断（{{ stepDiagnostics.length }}）</div>
      <div
        v-for="(d, idx) in stepDiagnostics.slice(0, 20)"
        :key="`${d.code}-${idx}`"
        :class="d.level === 'error' ? 'ko-error-banner' : d.level === 'warning' ? 'ko-cap-banner' : 'ko-notice-banner'"
        style="font-size:10px;padding:4px 6px;"
      >
        <div>{{ d.message }}</div>
        <div v-if="d.remedy" style="color:#cbd5e1;margin-top:2px;">建议：{{ d.remedy }}</div>
      </div>
    </div>
  </section>
</template>
