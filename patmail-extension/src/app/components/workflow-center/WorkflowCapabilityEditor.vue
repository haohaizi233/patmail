<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import ThemeSelect from '../../../shell/components/ThemeSelect.vue'
import { downloadNamedBlob } from '../../../utils/download-blob'
import type { HandoffInputSpec, HandoffReviewItem } from '../../../knowledge-ocean/composition/handoff-proposal'
import type { PreviewAssessmentState } from '../../../knowledge-ocean/composition/types'
import type { WorkflowDefinition, WorkflowStep } from '../../../workflow/catalog'
import { compileWorkflowDefinition } from '../../../workflow/capabilities/compiler'
import { getCapability, listCapabilities } from '../../../workflow/capabilities/registry'
import { runCompiledWorkflowPlan } from '../../../workflow/capabilities/runtime'
import type {
  CapabilityParameterSchema,
  ParameterBinding,
  WorkflowInputSpec,
  WorkflowRunProgress,
  WorkflowRunResult,
} from '../../../workflow/capabilities/types'

const props = defineProps<{
  workflow: WorkflowDefinition
  selectedStep?: WorkflowStep | null
  locked?: boolean
  mode?: 'edit' | 'run'
  handoffMode?: boolean
  handoffDiagnostics?: readonly HandoffReviewItem[]
  handoffAssessmentState?: PreviewAssessmentState
  handoffInputEvidence?: readonly HandoffInputSpec[]
}>()

const emit = defineEmits<{
  update: []
  addStep: [capabilityId: string]
  updateBindings: [stepId: string, bindings: Record<string, ParameterBinding>]
  updateInputs: [inputs: WorkflowInputSpec[]]
  renameInput: [oldName: string, newName: string]
  updateInputFields: [name: string, fields: string[]]
  locateDiagnostic: [payload: { stepId: string; parameterKey?: string }]
}>()

const allCapabilities = listCapabilities()
const capabilities = computed(() => {
  if (!props.handoffMode) return allCapabilities
  return allCapabilities.filter(
    cap =>
      cap.operationType === 'pure' &&
      cap.maturity !== 'restricted' &&
      cap.requiredContext.length === 0 &&
      cap.requiredPermissions.length === 0,
  )
})
const isRunMode = computed(() => !props.handoffMode && props.mode === 'run')
const handoffStatusLabel = computed(() => {
  if (props.handoffAssessmentState === 'invalid') return '存在阻断错误 · 未保存 · 未执行'
  if (props.handoffAssessmentState === 'incomplete') return '缺少必需输入 · 未保存 · 未执行'
  if (props.handoffAssessmentState === 'review') return '待人工核对 · 未保存 · 未执行'
  return '已通过结构检查 · 未保存 · 未执行'
})
function inputFieldsText(name: string): string {
  const entry = props.handoffInputEvidence?.find(i => i.name === name)
  return entry?.itemFields?.join(', ') ?? ''
}
function onInputFieldsInput(name: string, raw: string): void {
  const fields = raw
    .split(/[,，\s]+/)
    .map(s => s.trim())
    .filter(Boolean)
  emit('updateInputFields', name, fields)
}
function onDiagnosticClick(item: HandoffReviewItem): void {
  if (!item.stepId) return
  emit('locateDiagnostic', { stepId: item.stepId, parameterKey: item.parameterKey })
  void nextTick(() => {
    if (!item.parameterKey) return
    const target = document.querySelector(`[data-handoff-param-key="${item.stepId}:${item.parameterKey}"]`) as HTMLElement | null
    target?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  })
}
const jsonMode = ref(false)
const jsonText = ref('')
const jsonError = ref('')
const runtimeInputs = ref<Record<string, unknown>>({})
const runtimeParameterDrafts = ref<Record<string, Record<string, string>>>({})
const running = ref(false)
const progress = ref<WorkflowRunProgress | null>(null)
const runResult = ref<WorkflowRunResult | null>(null)
let controller: AbortController | null = null

const plan = computed(() => compileWorkflowDefinition(props.workflow))
const selectedCap = computed(() => getCapability(props.selectedStep?.capabilityId))
const overrideSteps = computed(() => plan.value.steps.map(step => ({
  step,
  parameters: step.capability.parameterSchema.filter(schema =>
    !schema.readonly && schema.allowOverride !== false && step.bindings[schema.key]?.source !== 'context'),
})).filter(({ parameters }) => parameters.length > 0))

watch(() => props.workflow.id, () => { runtimeParameterDrafts.value = {} })

const upstreamSteps = computed(() => {
  if (!props.selectedStep) return []
  const idx = props.workflow.steps.findIndex(s => s.id === props.selectedStep?.id)
  return idx > 0 ? props.workflow.steps.slice(0, idx).filter(s => Boolean(s.capabilityId)) : []
})

watch(
  () => props.selectedStep?.bindings,
  bindings => {
    jsonText.value = JSON.stringify(bindings ?? {}, null, 2)
    jsonError.value = ''
  },
  { immediate: true, deep: true }
)

watch(
  () => props.workflow.inputs,
  inputs => {
    const next: Record<string, unknown> = { ...runtimeInputs.value }
    for (const inp of inputs ?? []) {
      if (!(inp.name in next) && inp.defaultValue !== undefined) {
        next[inp.name] = inp.defaultValue
      }
    }
    runtimeInputs.value = next
  },
  { immediate: true, deep: true }
)

function emitBindings(step: WorkflowStep, nextBindings: Record<string, ParameterBinding>): void {
  emit('updateBindings', step.id, nextBindings)
  emit('update')
}

function bindingSource(step: WorkflowStep, key: string): ParameterBinding['source'] {
  return step.bindings?.[key]?.source ?? 'const'
}

function setBindingSource(step: WorkflowStep, schema: CapabilityParameterSchema, source: ParameterBinding['source']): void {
  const bindings: Record<string, ParameterBinding> = { ...(step.bindings ?? {}) }
  if (source === 'const') {
    bindings[schema.key] = { source: 'const', value: schema.defaultValue ?? '' }
  } else if (source === 'input') {
    const firstInput = props.workflow.inputs?.[0]?.name ?? schema.key
    bindings[schema.key] = { source: 'input', name: firstInput }
  } else if (source === 'step') {
    const firstUp = upstreamSteps.value[0]?.id ?? ''
    bindings[schema.key] = { source: 'step', stepId: firstUp, path: 'records' }
  }
  emitBindings(step, bindings)
}

function constValue(step: WorkflowStep, schema: CapabilityParameterSchema): unknown {
  const b = step.bindings?.[schema.key]
  if (b?.source === 'const') return b.value
  return schema.defaultValue ?? ''
}

function setConstValue(step: WorkflowStep, key: string, value: unknown): void {
  emitBindings(step, { ...(step.bindings ?? {}), [key]: { source: 'const', value } })
}

function applyJsonBindings(): void {
  if (props.handoffMode || !props.selectedStep) return
  try {
    const parsed = JSON.parse(jsonText.value) as Record<string, ParameterBinding>
    jsonError.value = ''
    emitBindings(props.selectedStep, parsed)
  } catch (err) {
    jsonError.value = err instanceof Error ? err.message : 'JSON 格式无效'
  }
}

function addWorkflowInput(): void {
  const current = [...(props.workflow.inputs ?? [])]
  const idx = current.length + 1
  current.push({
    name: `input_${idx}`,
    label: `运行输入 ${idx}`,
    type: 'string',
    required: false,
    defaultValue: '',
  })
  emit('updateInputs', current)
  emit('update')
}

function parseRuntimeValue(raw: string, type: string): unknown {
  if (type === 'array' || type === 'object') {
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }
  if (type === 'integer' || type === 'number') {
    const n = Number(raw)
    return Number.isFinite(n) ? n : raw
  }
  if (type === 'boolean') return raw === 'true'
  return raw
}

function setRuntimeParameterOverride(stepId: string, key: string, value?: string): void {
  const values = { ...runtimeParameterDrafts.value[stepId] }
  if (value === undefined) delete values[key]
  else values[key] = value
  runtimeParameterDrafts.value = { ...runtimeParameterDrafts.value, [stepId]: values }
}

async function runWorkflow(): Promise<void> {
  if (props.handoffMode || running.value) return
  running.value = true
  runResult.value = null
  progress.value = null
  controller = new AbortController()
  try {
    const runtimeParameterOverrides = Object.fromEntries(overrideSteps.value.map(({ step, parameters }) => {
      const values = runtimeParameterDrafts.value[step.stepId] ?? {}
      return [step.stepId, Object.fromEntries(parameters.filter(schema => Object.hasOwn(values, schema.key))
        .map(schema => [schema.key, parseRuntimeValue(values[schema.key], schema.type)]))]
    }))
    runResult.value = await runCompiledWorkflowPlan(plan.value, {
      runtimeInputs: runtimeInputs.value,
      runtimeParameterOverrides,
      workflowVariables: props.workflow.variables ?? {},
      signal: controller.signal,
      onProgress: p => {
        progress.value = p
      },
    })
  } catch (err) {
    runResult.value = {
      runId: `run-err-${Date.now()}`,
      workflowId: props.workflow.id,
      ok: false,
      cancelled: false,
      error: err instanceof Error ? err.message : String(err),
      stepSnapshots: [],
      artifacts: [],
      finalOutput: null,
    }
  } finally {
    running.value = false
    controller = null
  }
}

function cancelRun(): void {
  controller?.abort()
}

function downloadArtifact(index: number): void {
  if (props.handoffMode) return
  const art = runResult.value?.artifacts[index]
  if (!art) return
  const payload = art.data instanceof Uint8Array ? art.data.slice().buffer : JSON.stringify(art.data, null, 2)
  downloadNamedBlob(new Blob([payload], { type: art.mimeType }), art.filename)
}
</script>

<template>
  <section class="card wfc-cap-panel" data-testid="workflow-capability-panel">
    <div class="wfc-cap-head">
      <h3>{{ isRunMode ? '开放能力工作流执行器' : '开放能力与参数编排' }}</h3>
      <span
        v-if="handoffMode"
        class="workflow-count-pill"
        data-testid="wfc-handoff-status-pill"
        :data-handoff-state="handoffAssessmentState ?? 'structurally_valid'"
      >
        {{ handoffStatusLabel }}
      </span>
      <span v-else class="workflow-count-pill" :data-compile-status="plan.status">
        {{ plan.runnable ? '编译通过 · 可执行' : `不可执行 (${plan.status})` }}
      </span>
    </div>

    <ul v-if="handoffMode && handoffDiagnostics?.length" class="wfc-cap-diag" data-testid="wfc-handoff-diag-list" role="status">
      <li v-for="d in handoffDiagnostics" :key="d.id">
        <button
          type="button"
          class="workflow-button"
          data-testid="wfc-handoff-diag-item"
          style="text-align:left;width:100%;"
          :disabled="!d.stepId"
          @click="onDiagnosticClick(d)"
        >
          [{{ d.severity === 'blocking' ? '阻断' : d.severity === 'review' ? '待核对' : '提示' }}] {{ d.message }}
        </button>
      </li>
    </ul>
    <ul v-else-if="!handoffMode && plan.diagnostics.length" class="wfc-cap-diag" role="status">
      <li v-for="(d, idx) in plan.diagnostics" :key="idx">{{ d.message }}</li>
    </ul>

    <template v-if="!isRunMode">
      <div class="wfc-cap-section">
        <div class="wfc-cap-row">
          <strong>工作流级输入参数</strong>
          <button v-if="!locked" type="button" class="workflow-button" @click="addWorkflowInput">+ 新增输入参数</button>
        </div>
        <div v-for="(inp, idx) in workflow.inputs ?? []" :key="idx" class="wfc-cap-input-row">
          <input
            v-if="handoffMode"
            :value="inp.name"
            type="text"
            placeholder="变量名 (如 rawText)"
            :disabled="locked"
            :data-testid="`wfc-input-name-${idx}`"
            @change="e => emit('renameInput', inp.name, (e.target as HTMLInputElement).value)"
          >
          <input v-else v-model="inp.name" type="text" placeholder="变量名 (如 rawText)" :disabled="locked" @change="emit('update')">
          <input v-model="inp.label" type="text" placeholder="显示名称" :disabled="locked" @change="emit('update')">
          <ThemeSelect
            v-model="inp.type"
            :options="[
              { value: 'string', label: '文本' },
              { value: 'array', label: '数组 JSON' },
              { value: 'integer', label: '整数' },
              { value: 'boolean', label: '布尔' },
            ]"
            :disabled="locked"
            aria-label="输入参数类型"
          />
          <input
            v-if="handoffMode && inp.type === 'array'"
            :value="inputFieldsText(inp.name)"
            type="text"
            placeholder="字段列表 (逗号分隔)"
            :data-testid="`wfc-input-fields-${inp.name}`"
            :disabled="locked"
            @change="e => onInputFieldsInput(inp.name, (e.target as HTMLInputElement).value)"
          >
        </div>
      </div>

      <div v-if="selectedStep && selectedCap" class="wfc-cap-section">
        <div class="wfc-cap-row">
          <strong>步骤参数（{{ selectedCap.title }}）</strong>
          <button v-if="!handoffMode" type="button" class="workflow-button" @click="jsonMode = !jsonMode">
            {{ jsonMode ? '切换表单模式' : 'JSON 高级模式' }}
          </button>
        </div>

        <div v-if="!handoffMode && jsonMode" class="wfc-cap-json">
          <textarea v-model="jsonText" rows="6" :disabled="locked" />
          <p v-if="jsonError" class="workflow-alarm">{{ jsonError }}</p>
          <button v-if="!locked" type="button" class="workflow-button workflow-button-primary" @click="applyJsonBindings">应用 JSON 绑定</button>
        </div>

        <div v-else class="wfc-cap-fields">
          <div
            v-for="schema in selectedCap.parameterSchema"
            :key="schema.key"
            class="wfc-cap-field"
            :data-handoff-param-key="`${selectedStep.id}:${schema.key}`"
          >
            <div class="wfc-cap-field-head">
              <label>{{ schema.label }} <em v-if="schema.required">*</em></label>
              <ThemeSelect
                :model-value="bindingSource(selectedStep, schema.key)"
                :options="[
                  { value: 'const', label: '常量' },
                  { value: 'input', label: '运行时输入' },
                  ...(upstreamSteps.length ? [{ value: 'step', label: '前置步骤输出' }] : []),
                ]"
                :disabled="locked"
                aria-label="参数来源"
                @update:model-value="src => setBindingSource(selectedStep!, schema, src as ParameterBinding['source'])"
              />
            </div>

            <template v-if="bindingSource(selectedStep, schema.key) === 'const'">
              <ThemeSelect
                v-if="schema.type === 'enum' && schema.options"
                :model-value="String(constValue(selectedStep, schema))"
                :options="[...schema.options]"
                :disabled="locked"
                :aria-label="schema.label"
                @update:model-value="val => setConstValue(selectedStep!, schema.key, val)"
              />
              <label v-else-if="schema.type === 'boolean'" class="workflow-toggle-pill">
                <input
                  type="checkbox"
                  :checked="Boolean(constValue(selectedStep, schema))"
                  :disabled="locked"
                  @change="e => setConstValue(selectedStep!, schema.key, (e.target as HTMLInputElement).checked)"
                >
                <span>{{ schema.description }}</span>
              </label>
              <textarea
                v-else-if="schema.uiWidget === 'textarea'"
                :value="String(constValue(selectedStep, schema))"
                rows="3"
                :disabled="locked"
                @input="e => setConstValue(selectedStep!, schema.key, (e.target as HTMLTextAreaElement).value)"
              />
              <input
                v-else
                type="text"
                :data-testid="`wfc-param-const-${schema.key}`"
                :value="typeof constValue(selectedStep, schema) === 'string' ? constValue(selectedStep, schema) : JSON.stringify(constValue(selectedStep, schema))"
                :disabled="locked"
                @input="e => setConstValue(selectedStep!, schema.key, parseRuntimeValue((e.target as HTMLInputElement).value, schema.type))"
              >
            </template>

            <ThemeSelect
              v-else-if="bindingSource(selectedStep, schema.key) === 'input'"
              :model-value="selectedStep.bindings?.[schema.key]?.source === 'input' ? (selectedStep.bindings[schema.key] as { name: string }).name : ''"
              :options="(workflow.inputs ?? []).map(i => ({ value: i.name, label: `${i.label} (${i.name})` }))"
              :disabled="locked"
              aria-label="绑定工作流输入"
              @update:model-value="name => emitBindings(selectedStep!, { ...(selectedStep!.bindings ?? {}), [schema.key]: { source: 'input', name: String(name) } })"
            />

            <div v-else-if="bindingSource(selectedStep, schema.key) === 'step'" class="wfc-cap-step-bind">
              <ThemeSelect
                :model-value="selectedStep.bindings?.[schema.key]?.source === 'step' ? (selectedStep.bindings[schema.key] as { stepId: string }).stepId : ''"
                :options="upstreamSteps.map(s => ({ value: s.id, label: s.title }))"
                :disabled="locked"
                aria-label="绑定前置步骤"
                @update:model-value="stepId => {
                  const cur = selectedStep!.bindings?.[schema.key]
                  const path = cur?.source === 'step' ? cur.path : 'records'
                  emitBindings(selectedStep!, { ...(selectedStep!.bindings ?? {}), [schema.key]: { source: 'step', stepId: String(stepId), path } })
                }"
              />
              <input
                type="text"
                :value="selectedStep.bindings?.[schema.key]?.source === 'step' ? (selectedStep.bindings[schema.key] as { path: string }).path : 'records'"
                placeholder="输出路径 (如 records)"
                :disabled="locked"
                @input="e => {
                  const cur = selectedStep!.bindings?.[schema.key]
                  const stepId = cur?.source === 'step' ? cur.stepId : (upstreamSteps[0]?.id ?? '')
                  emitBindings(selectedStep!, { ...(selectedStep!.bindings ?? {}), [schema.key]: { source: 'step', stepId, path: (e.target as HTMLInputElement).value } })
                }"
              />
            </div>
          </div>
        </div>
      </div>

      <div v-if="!locked" class="wfc-cap-section">
        <strong>添加开放能力节点</strong>
        <div class="wfc-cap-palette">
          <button
            v-for="cap in capabilities"
            :key="cap.id"
            type="button"
            class="workflow-button"
            @click="emit('addStep', cap.id)"
          >+ {{ cap.title }}</button>
        </div>
      </div>
    </template>

    <div v-if="isRunMode" class="wfc-cap-runner">
      <div v-for="inp in workflow.inputs ?? []" :key="inp.name" class="wfc-cap-field">
        <label>{{ inp.label }} ({{ inp.name }})</label>
        <textarea
          v-if="inp.type === 'string' || inp.type === 'array' || inp.type === 'object'"
          rows="3"
          :aria-label="inp.label"
          :value="typeof runtimeInputs[inp.name] === 'string' ? (runtimeInputs[inp.name] as string) : JSON.stringify(runtimeInputs[inp.name] ?? '')"
          @input="e => { runtimeInputs[inp.name] = parseRuntimeValue((e.target as HTMLTextAreaElement).value, inp.type) }"
        />
        <input
          v-else
          type="text"
          :aria-label="inp.label"
          :value="String(runtimeInputs[inp.name] ?? '')"
          @input="e => { runtimeInputs[inp.name] = parseRuntimeValue((e.target as HTMLInputElement).value, inp.type) }"
        >
      </div>

      <details v-if="overrideSteps.length">
        <summary>本次参数覆盖</summary>
        <template v-for="{ step, parameters } in overrideSteps" :key="`runtime-${step.stepId}`">
          <div
            v-for="schema in parameters"
            :key="`${step.stepId}-${schema.key}`"
            class="wfc-cap-field"
          >
            <label>{{ step.title }} · {{ schema.label }}</label>
            <textarea
              v-if="schema.type === 'string' || schema.type === 'array' || schema.type === 'object'"
              rows="2"
              :aria-label="`${step.title} ${schema.label}`"
              placeholder="使用已绑定值"
              :value="runtimeParameterDrafts[step.stepId]?.[schema.key] ?? ''"
              @input="e => setRuntimeParameterOverride(step.stepId, schema.key, (e.target as HTMLTextAreaElement).value)"
            />
            <input
              v-else
              type="text"
              :aria-label="`${step.title} ${schema.label}`"
              placeholder="使用已绑定值"
              :value="runtimeParameterDrafts[step.stepId]?.[schema.key] ?? ''"
              @input="e => setRuntimeParameterOverride(step.stepId, schema.key, (e.target as HTMLInputElement).value)"
            >
            <button v-if="runtimeParameterDrafts[step.stepId]?.[schema.key] !== undefined" type="button"
              class="workflow-button" @click="setRuntimeParameterOverride(step.stepId, schema.key)">恢复绑定</button>
          </div>
        </template>
      </details>

      <div class="workflow-actions">
        <button type="button" class="workflow-button workflow-button-primary" :disabled="!plan.runnable || running" @click="runWorkflow">
          {{ running ? '正在执行…' : '立即运行工作流' }}
        </button>
        <button v-if="running" type="button" class="workflow-button" @click="cancelRun">取消执行</button>
      </div>

      <p v-if="progress" class="wfc-meta" role="status">
        进度：{{ progress.stepIndex + 1 }} / {{ progress.totalSteps }} · {{ progress.title }} ({{ progress.phase }})
      </p>

      <div v-if="runResult" class="wfc-cap-result" :data-run-ok="runResult.ok">
        <p v-if="runResult.ok" class="wfc-ok">执行完成（共 {{ runResult.stepSnapshots.length }} 步）</p>
        <p v-else class="workflow-alarm">执行失败：{{ runResult.error }}</p>
        <div v-for="(art, idx) in runResult.artifacts" :key="art.id" class="workflow-actions">
          <span>产物：{{ art.filename }} ({{ art.byteLength }} 字节)</span>
          <button type="button" class="workflow-button" @click="downloadArtifact(idx)">下载产物</button>
        </div>
        <pre v-if="runResult.finalOutput" class="wfc-cap-output">{{ JSON.stringify(runResult.finalOutput, null, 2) }}</pre>
      </div>
    </div>
  </section>
</template>
