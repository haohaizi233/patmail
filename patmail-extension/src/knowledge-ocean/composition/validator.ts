// Pure static composition validator & diagnostic engine (Phase 14.5-R2).
// Delegates ALL per-binding checks (including unified array row-field evidence across
// input, variable, step, const, context, and template sources) to field-evidence.ts.
// Zero runtime execution, DOM, Vue, Three.js, storage, or Chrome API dependencies.

import type { CapabilityParameterSchema, ParameterBinding } from '../../workflow/capabilities/types'
import { bareCapabilityId } from './catalog-adapter'
import {
  checkTypeCompatibility,
  evaluateTargetBinding,
  parseSafeOutputPath,
  typeLabelZh,
} from './field-evidence'
import type {
  CapabilityCatalogEntry,
  CapabilityCatalogIndex,
  CompositionDiagnostic,
  DraftSnapshot,
  DraftStep,
  PreviewAssessment,
  PreviewAssessmentState,
} from './types'

export { checkTypeCompatibility, parseSafeOutputPath, typeLabelZh }

function detectCycles(adjacency: Map<string, string[]>): string[][] {
  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map<string, number>()
  const stack: string[] = []
  const cycles: string[][] = []

  const dfs = (u: string): void => {
    color.set(u, GRAY)
    stack.push(u)
    for (const v of adjacency.get(u) ?? []) {
      const c = color.get(v) ?? WHITE
      if (c === GRAY) {
        const idx = stack.indexOf(v)
        if (idx >= 0) cycles.push([...stack.slice(idx), v])
      } else if (c === WHITE) {
        dfs(v)
      }
    }
    stack.pop()
    color.set(u, BLACK)
  }

  for (const node of adjacency.keys()) {
    if ((color.get(node) ?? WHITE) === WHITE) dfs(node)
  }
  return cycles
}

function hasExplicitValue(binding: ParameterBinding | undefined, schema: CapabilityParameterSchema): boolean {
  if (binding) return true
  return schema.defaultValue !== undefined
}

export function assessCompositionDraft(
  draft: DraftSnapshot,
  catalogIndex: CapabilityCatalogIndex,
): PreviewAssessment {
  const diagnostics: CompositionDiagnostic[] = []
  const push = (d: CompositionDiagnostic): void => {
    diagnostics.push(d)
  }

  if (draft.steps.length === 0) {
    return {
      state: 'incomplete',
      diagnostics: [
        {
          code: 'EMPTY_DRAFT',
          level: 'info',
          message: '尚未开始预演：请从左侧「能力」栏加入至少一个步骤。',
          remedy: '例如先加入「解析文本/表格记录」（file.parse-table）。',
        },
      ],
      executionAllowed: false,
      summaryText: '尚未开始预演 · 未执行',
    }
  }

  // 1. Build complete step table first, checking empty IDs, duplicates, capability presence, and versions
  const stepIndexById = new Map<string, number>()
  const stepById = new Map<string, DraftStep>()
  const entryByStepId = new Map<string, CapabilityCatalogEntry>()
  const adjacency = new Map<string, string[]>()

  for (let i = 0; i < draft.steps.length; i += 1) {
    const step = draft.steps[i]
    const sid = String(step.stepId ?? '').trim()
    if (!sid) {
      push({
        code: 'EMPTY_STEP_ID',
        level: 'error',
        message: `第 ${i + 1} 个步骤缺少 stepId。`,
        remedy: '请为步骤分配唯一的稳定标识。',
      })
      continue
    }
    if (stepIndexById.has(sid)) {
      push({
        code: 'DUPLICATE_STEP_ID',
        level: 'error',
        stepId: sid,
        message: `存在重复的步骤 ID：${sid}`,
        remedy: '每个步骤必须有唯一的 stepId，相同能力请使用不同步骤 ID。',
      })
      continue
    }
    stepIndexById.set(sid, i)
    stepById.set(sid, step)
    adjacency.set(sid, [])

    const capId = bareCapabilityId(step.capabilityId)
    const entry = catalogIndex.byCapabilityId.get(capId)
    if (!entry) {
      push({
        code: 'UNKNOWN_CAPABILITY',
        level: 'error',
        stepId: sid,
        message: `步骤「${step.title}」（${sid}）引用的能力未在注册表中找到：${capId}`,
        remedy: '请移除该步骤或检查能力 ID 拼写。',
      })
      continue
    }
    entryByStepId.set(sid, entry)

    if (!entry.inRegistry || !entry.definition) {
      push({
        code: 'MISSING_CAPABILITY_DEFINITION',
        level: 'error',
        stepId: sid,
        message: `步骤「${step.title}」引用的图节点缺少注册表定义，不能连线或确认。`,
        remedy: '请在 CAPABILITY_DEFINITIONS 中补齐定义或移除该步骤。',
      })
      continue
    }

    if (!Number.isInteger(step.capabilityVersion) || step.capabilityVersion <= 0) {
      push({
        code: 'UNKNOWN_CAPABILITY_VERSION',
        level: 'error',
        stepId: sid,
        message: `步骤「${step.title}」缺少有效的能力版本号。`,
        remedy: `当前注册表版本为 v${entry.version}。`,
      })
    } else if (entry.version !== null && step.capabilityVersion !== entry.version) {
      push({
        code: step.capabilityVersion > entry.version ? 'FUTURE_CAPABILITY_VERSION' : 'UNKNOWN_CAPABILITY_VERSION',
        level: 'error',
        stepId: sid,
        message: `步骤「${step.title}」要求 v${step.capabilityVersion}，当前注册表仅支持 v${entry.version}。`,
        remedy: `请更新或重新添加对应 v${entry.version} 的能力步骤。`,
      })
    }

    // Operation risk & maturity (separate from data compatibility)
    if (entry.operationType === 'write' || entry.operationType === 'internal') {
      push({
        code: 'BLOCKED_OPERATION_TYPE',
        level: 'error',
        stepId: sid,
        message: `步骤「${step.title}」操作类型为 ${entry.operationType}，默认禁止加入可确认预演路径。`,
        remedy: '预演仅允许只读与纯函数能力（supportsDryRun 不可解除此限制）。',
      })
    }
    if (entry.maturity === 'restricted') {
      push({
        code: 'RESTRICTED_CAPABILITY',
        level: 'error',
        stepId: sid,
        message: `步骤「${step.title}」成熟度为 restricted，禁止加入预演。`,
        remedy: '请移除该受限能力。',
      })
    }
    if (entry.operationType === 'manual') {
      push({
        code: 'MANUAL_REVIEW_REQUIRED',
        level: 'warning',
        stepId: sid,
        message: `步骤「${step.title}」是人工确认节点：即使默认值或配置为 true，也不能视为已完成人工确认。`,
        remedy: '执行前必须由人工实际核对并确认。',
      })
    }
    if (entry.operationType === 'readonly') {
      push({
        code: 'READONLY_BOUNDARY_NOTICE',
        level: 'info',
        stepId: sid,
        message: `步骤「${step.title}」为只读能力：预演不访问在线业务站点。`,
      })
    }
    if (entry.maturity === 'adaptable' || entry.maturity === 'coupled') {
      push({
        code: 'MATURITY_REVIEW_REQUIRED',
        level: 'warning',
        stepId: sid,
        message: `步骤「${step.title}」成熟度为 ${entry.maturity}，需要人工确认适配边界。`,
      })
    }
    for (const ctxKey of entry.requiredContext) {
      push({
        code: 'CONTEXT_REQUIRES_REVIEW',
        level: 'warning',
        stepId: sid,
        message: `步骤「${step.title}」声明依赖运行上下文：${ctxKey}（预演不读取真实上下文）。`,
      })
    }
    for (const perm of entry.requiredPermissions) {
      push({
        code: 'PERMISSION_REQUIRES_REVIEW',
        level: 'info',
        stepId: sid,
        message: `步骤「${step.title}」声明需要权限：${perm}（预演不主动申请）。`,
      })
    }
  }

  // 2. Validate bindings via unified evaluateTargetBinding (skipping step-level cycle check here
  //    so we report full multi-node cycles cleanly in step 3 without redundant per-edge noise).
  let hasMissingRequired = false
  for (let i = 0; i < draft.steps.length; i += 1) {
    const step = draft.steps[i]
    const sid = step.stepId.trim()
    const entry = entryByStepId.get(sid)
    if (!entry || !entry.definition || stepIndexById.get(sid) !== i) continue

    const bindings = step.bindings ?? {}
    for (const [paramKey, rawBinding] of Object.entries(bindings)) {
      if (rawBinding && rawBinding.source === 'step' && stepIndexById.has(rawBinding.stepId) && rawBinding.stepId !== sid) {
        adjacency.get(sid)?.push(rawBinding.stepId)
      }
      const decision = evaluateTargetBinding({
        draft,
        targetEntry: entry,
        targetStepId: sid,
        parameterKey: paramKey,
        binding: rawBinding,
        catalogIndex,
        checkOrderAndCycle: false,
      })
      for (const d of decision.diagnostics) {
        // Avoid duplicating step-level BLOCKED_OPERATION_TYPE emitted in pass 1
        if (d.code === 'BLOCKED_OPERATION_TYPE' || d.code === 'MISSING_CAPABILITY_DEFINITION') continue
        push(d)
      }
      // Forward reference check (separate from cycle check)
      if (rawBinding && rawBinding.source === 'step' && rawBinding.stepId !== sid) {
        const srcIdx = stepIndexById.get(rawBinding.stepId)
        if (srcIdx !== undefined && srcIdx > i) {
          push({
            code: 'FORWARD_STEP_REFERENCE',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            link: {
              from: { stepId: rawBinding.stepId, output: rawBinding.path },
              to: { stepId: sid, parameter: paramKey },
            },
            message: `步骤「${step.title}」引用了位于其后的步骤：${rawBinding.stepId}`,
            remedy: '请调整步骤顺序，确保上游步骤位于下游之前。',
          })
        }
      }
    }

    // Check required parameters (preserving 0, false, "" as explicitly supplied)
    for (const schema of entry.definition.parameterSchema) {
      if (schema.required && !hasExplicitValue(bindings[schema.key], schema)) {
        hasMissingRequired = true
        push({
          code: 'MISSING_REQUIRED_PARAMETER',
          level: 'warning',
          stepId: sid,
          parameterKey: schema.key,
          message: `步骤「${step.title}」缺少必填输入「${schema.label}」（${schema.key}）`,
          remedy: `请绑定${typeLabelZh(schema.type)}类型的输入符号或上游输出。`,
        })
      }
    }
  }

  // 3. Independent multi-node cycle check (legal diamonds pass!)
  const cycles = detectCycles(adjacency)
  for (const cycle of cycles) {
    push({
      code: 'CYCLE_DETECTED',
      level: 'error',
      stepId: cycle[0],
      message: `检测到循环依赖：${cycle.join(' → ')}`,
      remedy: '请断开环中的一条绑定。',
    })
  }

  // 4. Priority: error/blocked > missing required > warning/review > structurally_valid
  const hasError = diagnostics.some(d => d.level === 'error')
  const hasWarning = diagnostics.some(d => d.level === 'warning')
  let state: PreviewAssessmentState = 'structurally_valid'
  let summaryText = '结构匹配 · 未执行，实际结果未验证'
  if (hasError) {
    state = 'invalid'
    summaryText = '存在阻断错误 · 未执行'
  } else if (hasMissingRequired) {
    state = 'incomplete'
    summaryText = '缺少必需输入 · 未执行'
  } else if (hasWarning) {
    state = 'review'
    summaryText = '待人工核对 · 未执行，实际结果未验证'
  }

  return {
    state,
    diagnostics,
    executionAllowed: false,
    summaryText,
  }
}
