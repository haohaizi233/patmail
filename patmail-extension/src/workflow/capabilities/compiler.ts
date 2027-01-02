import { isRunnableWorkflow, type WorkflowDefinition } from '../catalog'
import { isDesignOnlyWorkflowRef } from '../designs/contracts'
import { isReleaseCandidateRef } from '../releases/contracts'
import { getCapability } from './registry'
import { validateParameterValue } from './resolver'
import type {
  CompileDiagnostic,
  CompileStatus,
  CompiledStepPlan,
  CompiledWorkflowPlan,
  ParameterBinding,
} from './types'

export interface CompileOptions {
  availableContext?: ReadonlySet<string>
  allowWrite?: boolean
}

function collectStepRefs(bindings: Readonly<Record<string, ParameterBinding>>): string[] {
  const deps: string[] = []
  for (const b of Object.values(bindings)) {
    if (b.source === 'step' && !deps.includes(b.stepId)) deps.push(b.stepId)
  }
  return deps
}

export function compileWorkflowDefinition(
  definition: WorkflowDefinition,
  options: CompileOptions = {}
): CompiledWorkflowPlan {
  const defMeta = definition as unknown as { kind?: unknown; trialOnly?: unknown; executionAllowed?: unknown }
  if (
    isDesignOnlyWorkflowRef(definition) ||
    isReleaseCandidateRef(definition) ||
    defMeta.executionAllowed === false ||
    defMeta.kind === 'ocean-trial-plan' ||
    defMeta.kind === 'ocean-sandbox-trial' ||
    defMeta.trialOnly === true
  ) {
    return {
      workflowId: definition.id,
      runnable: false,
      status: 'restricted',
      diagnostics: [
        {
          status: 'restricted',
          message: '个人设计或临时草稿当前仅支持查看、编辑与版本管理，暂不支持编译或执行。',
        },
      ],
      steps: [],
      hasWriteSteps: false,
    }
  }

  const diagnostics: CompileDiagnostic[] = []
  const compiledSteps: CompiledStepPlan[] = []
  const capabilitySteps = definition.steps.filter(step => Boolean(step.capabilityId))

  // Legacy PCT skill workflows remain runnable via the legacy runtime adapter.
  if (!capabilitySteps.length) {
    const legacyRunnable = isRunnableWorkflow(definition)
    return {
      workflowId: definition.id,
      runnable: legacyRunnable,
      status: legacyRunnable ? 'valid' : 'readonly-preview',
      diagnostics: legacyRunnable
        ? []
        : [{ status: 'readonly-preview', message: '该流程未绑定可执行能力，当前仅支持说明与流程图预览。' }],
      steps: [],
      hasWriteSteps: false,
    }
  }

  const seenStepIds = new Set<string>()
  const inputNames = new Set((definition.inputs ?? []).map(i => i.name))
  let hasWriteSteps = false

  for (const step of capabilitySteps) {
    const cap = getCapability(step.capabilityId)
    if (!cap) {
      diagnostics.push({
        stepId: step.id,
        status: 'missing-capability',
        message: `步骤「${step.title}」引用的能力未注册：${step.capabilityId}`,
      })
      continue
    }
    if (step.capabilityVersion !== undefined && step.capabilityVersion > cap.version) {
      diagnostics.push({
        stepId: step.id,
        status: 'invalid',
        message: `步骤「${step.title}」要求能力版本 v${step.capabilityVersion}，当前仅支持 v${cap.version}`,
      })
    }
    if (cap.operationType === 'write') {
      hasWriteSteps = true
      if (options.allowWrite === false) {
        diagnostics.push({
          stepId: step.id,
          status: 'restricted',
          message: `步骤「${step.title}」包含原站写入能力，当前安全策略已限制写入。`,
        })
      }
    }
    for (const ctxKey of cap.requiredContext) {
      if (options.availableContext && !options.availableContext.has(ctxKey)) {
        diagnostics.push({
          stepId: step.id,
          status: 'missing-context',
          message: `步骤「${step.title}」缺少必需业务上下文：${ctxKey}`,
        })
      }
    }

    const bindings: Record<string, ParameterBinding> = { ...(step.bindings ?? {}) }
    for (const param of step.params ?? []) {
      if (!Object.prototype.hasOwnProperty.call(bindings, param.id) && param.value !== '') {
        bindings[param.id] = { source: 'const', value: param.value }
      }
    }

    const deps = collectStepRefs(bindings)
    for (const dep of deps) {
      if (dep === step.id) {
        diagnostics.push({
          stepId: step.id,
          status: 'invalid',
          message: `步骤「${step.title}」存在自引用循环依赖`,
        })
      } else if (!seenStepIds.has(dep)) {
        diagnostics.push({
          stepId: step.id,
          status: 'invalid',
          message: `步骤「${step.title}」引用了不存在或位于其后的前置步骤：${dep}`,
        })
      }
    }

    for (const schema of cap.parameterSchema) {
      const binding = bindings[schema.key]
      if (!binding) {
        if (schema.required && schema.defaultValue === undefined) {
          diagnostics.push({
            stepId: step.id,
            parameterKey: schema.key,
            status: 'missing-parameters',
            message: `步骤「${step.title}」缺少必填参数「${schema.label}」`,
          })
        }
        continue
      }
      if (binding.source === 'const') {
        const err = validateParameterValue(schema, binding.value)
        if (err) {
          diagnostics.push({
            stepId: step.id,
            parameterKey: schema.key,
            status: 'invalid',
            message: `${step.title}：${err}`,
          })
        }
      } else if (binding.source === 'input' && inputNames.size > 0 && !inputNames.has(binding.name)) {
        diagnostics.push({
          stepId: step.id,
          parameterKey: schema.key,
          status: 'missing-parameters',
          message: `${step.title}：引用的工作流输入「${binding.name}」未声明`,
        })
      }
    }

    seenStepIds.add(step.id)
    compiledSteps.push({
      stepId: step.id,
      title: step.title,
      capability: cap,
      bindings,
      dependsOn: deps,
    })
  }

  const blocking = diagnostics.some(d => d.status !== 'readonly-preview')
  const primaryStatus: CompileStatus = blocking ? diagnostics[0].status : 'valid'
  return {
    workflowId: definition.id,
    runnable: !blocking && compiledSteps.length > 0,
    status: primaryStatus,
    diagnostics,
    steps: compiledSteps,
    hasWriteSteps,
  }
}
