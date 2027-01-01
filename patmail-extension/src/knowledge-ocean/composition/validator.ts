// Pure static composition validator & diagnostic engine (Phase 14.5-B).
// Independently enforces all contract rules that the legacy workflow compiler skips:
// duplicate stepId, undeclared input when inputs=[], missing output port, strict type checks,
// multi-node cycles, unconfirmed array item fields, and operation/maturity risk separation.
// Zero runtime execution, DOM, Vue, Three.js, storage, or Chrome API dependencies.

import { validateParameterValue } from '../../workflow/capabilities/resolver'
import type { CapabilityParameterSchema, ParameterBinding } from '../../workflow/capabilities/types'
import { bareCapabilityId } from './catalog-adapter'
import type {
  CapabilityCatalogEntry,
  CapabilityCatalogIndex,
  Compatibility,
  CompositionDiagnostic,
  DraftSnapshot,
  DraftStep,
  LinkRef,
  PreviewAssessment,
  PreviewAssessmentState,
} from './types'

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_OUTPUT_PATH_DEPTH = 6
const VALID_BINDING_SOURCES = new Set(['const', 'input', 'variable', 'step', 'context', 'template'])

const TYPE_LABELS_ZH: Record<string, string> = {
  string: '文本',
  number: '数字',
  integer: '整数',
  boolean: '布尔值',
  enum: '枚举',
  'multi-select': '多选数组',
  array: '数组',
  object: '对象',
  date: '日期',
  dateRange: '日期范围',
  fileRef: '文件引用',
  directoryRef: '目录引用',
  artifactRef: '产物引用',
  resourceRef: '资源引用',
  expressionRef: '表达式引用',
}

export function typeLabelZh(type: string): string {
  return TYPE_LABELS_ZH[type] ?? type
}

export function parseSafeOutputPath(
  path: string,
): { ok: true; segments: string[]; topKey: string; isNested: boolean } | { ok: false; reason: string } {
  const raw = String(path ?? '').trim()
  if (!raw) return { ok: false, reason: '输出路径不能为空' }
  const segments = raw.split('.')
  if (segments.some(s => s.length === 0)) {
    return { ok: false, reason: `输出路径「${raw}」包含空段` }
  }
  if (segments.length > MAX_OUTPUT_PATH_DEPTH) {
    return { ok: false, reason: `输出路径「${raw}」嵌套深度超过 ${MAX_OUTPUT_PATH_DEPTH}` }
  }
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      return { ok: false, reason: `输出路径「${raw}」包含禁止访问的原型链键 ${seg}` }
    }
  }
  return { ok: true, segments, topKey: segments[0], isNested: segments.length > 1 }
}

export function checkTypeCompatibility(
  sourceType: string,
  targetType: string,
): { compatibility: Compatibility; widened?: boolean; reason: string } {
  const s = String(sourceType ?? '').trim()
  const t = String(targetType ?? '').trim()
  if (!s || !t) {
    return { compatibility: 'unknown', reason: '缺少端口类型声明，无法静态判定兼容性' }
  }
  if (s === t) {
    return { compatibility: 'match', reason: `${typeLabelZh(s)}类型精确匹配` }
  }
  if (s === 'integer' && t === 'number') {
    return { compatibility: 'match', widened: true, reason: '整数可单向安全拓宽为数字' }
  }
  if (s === 'enum' && t === 'string') {
    return { compatibility: 'match', widened: true, reason: '枚举值可单向安全拓宽为文本' }
  }
  if (s === 'array' && t === 'multi-select') {
    return { compatibility: 'unknown', reason: '数组与多选数组的选项范围需人工核对' }
  }
  if (s === 'date' && t === 'string') {
    return { compatibility: 'unknown', reason: '日期格式与目标文本约定需人工核对' }
  }
  return {
    compatibility: 'mismatch',
    reason: `源类型是${typeLabelZh(s)}，目标需要${typeLabelZh(t)}`,
  }
}

function getExpectedRowFields(capEntry: CapabilityCatalogEntry, paramKey: string): string[] {
  const capId = capEntry.capabilityId
  if (capId === 'data.filter-records' && paramKey === 'records') return ['status']
  if (capId === 'data.deduplicate-records' && paramKey === 'records') return ['caseVolume']
  if (capId === 'file.extract-wenhao' && paramKey === 'records') return ['fileName', 'caseVolume', 'customerVolume']
  return []
}

function resolveEffectiveExpectedField(
  step: DraftStep,
  capEntry: CapabilityCatalogEntry,
  paramKey: string,
): string[] {
  const base = getExpectedRowFields(capEntry, paramKey)
  if (base.length === 0) return []
  if (capEntry.capabilityId === 'data.filter-records' && paramKey === 'records') {
    const fieldBind = step.bindings.field
    if (fieldBind?.source === 'const' && typeof fieldBind.value === 'string' && fieldBind.value.trim()) {
      return [fieldBind.value.trim()]
    }
  }
  if (capEntry.capabilityId === 'data.deduplicate-records' && paramKey === 'records') {
    const keyBind = step.bindings.keyField
    if (keyBind?.source === 'const' && typeof keyBind.value === 'string' && keyBind.value.trim()) {
      return [keyBind.value.trim()]
    }
  }
  return base
}

function getDeclaredItemFieldsForBinding(
  binding: ParameterBinding,
  stepById: Map<string, DraftStep>,
  inputByName: Map<string, { itemFields?: readonly string[] }>,
  varByName: Map<string, { itemFields?: readonly string[] }>,
  visited: Set<string> = new Set(),
): Set<string> | null {
  if (binding.source === 'input') {
    const fields = inputByName.get(binding.name)?.itemFields
    return fields && fields.length > 0 ? new Set(fields) : null
  }
  if (binding.source === 'variable') {
    const fields = varByName.get(binding.name)?.itemFields
    return fields && fields.length > 0 ? new Set(fields) : null
  }
  if (binding.source === 'step') {
    if (visited.has(binding.stepId)) return null
    visited.add(binding.stepId)
    const parsed = parseSafeOutputPath(binding.path)
    if (!parsed.ok) return null
    const srcStep = stepById.get(binding.stepId)
    if (!srcStep) return null
    const explicit = srcStep.declaredOutputItemFields?.[parsed.topKey]
    if (explicit && explicit.length > 0) return new Set(explicit)
    // Pass-through for pure record transformers (filter / deduplicate preserve upstream row shape)
    if (
      (srcStep.capabilityId === 'data.filter-records' || srcStep.capabilityId === 'data.deduplicate-records') &&
      parsed.topKey === 'records' &&
      srcStep.bindings.records
    ) {
      return getDeclaredItemFieldsForBinding(srcStep.bindings.records, stepById, inputByName, varByName, visited)
    }
  }
  return null
}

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

  const inputByName = new Map(draft.inputs.map(i => [i.name, i]))
  const varByName = new Map(draft.variables.map(v => [v.name, v]))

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

  // 2. Validate bindings, references, types, and array row field assumptions
  let hasMissingRequired = false
  for (let i = 0; i < draft.steps.length; i += 1) {
    const step = draft.steps[i]
    const sid = step.stepId.trim()
    const entry = entryByStepId.get(sid)
    if (!entry || !entry.definition || stepIndexById.get(sid) !== i) continue

    const bindings = step.bindings ?? {}
    for (const [paramKey, rawBinding] of Object.entries(bindings)) {
      const schema = entry.parameterByKey.get(paramKey)
      if (!schema) {
        push({
          code: 'UNKNOWN_PARAMETER_KEY',
          level: 'error',
          stepId: sid,
          parameterKey: paramKey,
          message: `步骤「${step.title}」绑定了 parameterSchema 中不存在的参数：${paramKey}`,
          remedy: '目标绑定以 parameterSchema 为准，请改用已声明的参数键。',
        })
        continue
      }
      if (schema.readonly && schema.allowOverride === false) {
        push({
          code: 'READONLY_PARAMETER_OVERRIDE',
          level: 'error',
          stepId: sid,
          parameterKey: paramKey,
          message: `步骤「${step.title}」的参数「${schema.label}」为只读且不允许覆盖。`,
        })
        continue
      }
      if (!rawBinding || typeof rawBinding !== 'object' || !VALID_BINDING_SOURCES.has(rawBinding.source)) {
        const badSource = (rawBinding as { source?: unknown } | null)?.source
        const sourceLabel = typeof badSource === 'string' ? badSource : 'unknown'
        push({
          code: 'UNSUPPORTED_BINDING_SOURCE',
          level: 'error',
          stepId: sid,
          parameterKey: paramKey,
          message: `步骤「${step.title}」的参数「${schema.label}」使用了不支持的绑定来源：${sourceLabel}`,
          remedy: '仅支持 input / variable / const / step / context / template。',
        })
        continue
      }

      if (rawBinding.source === 'const') {
        // Explicit 0, false, "" must NOT be treated as missing by validateParameterValue for required check
        const err =
          rawBinding.value === 0 || rawBinding.value === false || rawBinding.value === ''
            ? validateParameterValue({ ...schema, required: false }, rawBinding.value)
            : validateParameterValue(schema, rawBinding.value)
        if (err) {
          push({
            code: 'INVALID_CONST_VALUE',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            message: `${step.title}：${err}`,
          })
        }
        continue
      }

      if (rawBinding.source === 'input') {
        const decl = inputByName.get(rawBinding.name)
        if (!decl) {
          push({
            code: 'UNDECLARED_WORKFLOW_INPUT',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            message: `步骤「${step.title}」引用了未声明的输入符号：${rawBinding.name}`,
            remedy: `请在预演输入区声明符号「${rawBinding.name}」（建议类型：${typeLabelZh(schema.type)}）。`,
          })
          continue
        }
        const compat = checkTypeCompatibility(decl.type, schema.type)
        if (compat.compatibility === 'mismatch') {
          push({
            code: 'TYPE_MISMATCH',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            message: `输入符号 ${decl.name} 是${typeLabelZh(decl.type)}，${entry.title}的 ${paramKey} 需要${typeLabelZh(schema.type)}`,
          })
        } else if (compat.widened) {
          push({
            code: 'SAFE_TYPE_WIDENING',
            level: 'info',
            stepId: sid,
            parameterKey: paramKey,
            message: `${decl.name} → ${step.title}.${paramKey}：${compat.reason}`,
          })
        } else if (compat.compatibility === 'unknown') {
          push({
            code: 'TYPE_COMPATIBILITY_UNKNOWN',
            level: 'warning',
            stepId: sid,
            parameterKey: paramKey,
            message: `${decl.name} → ${step.title}.${paramKey}：${compat.reason}`,
          })
        }
        continue
      }

      if (rawBinding.source === 'variable') {
        const decl = varByName.get(rawBinding.name)
        if (!decl) {
          push({
            code: 'UNDECLARED_VARIABLE',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            message: `步骤「${step.title}」引用了未声明的变量：${rawBinding.name}`,
          })
          continue
        }
        const compat = checkTypeCompatibility(decl.type, schema.type)
        if (compat.compatibility === 'mismatch') {
          push({
            code: 'TYPE_MISMATCH',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            message: `变量 ${decl.name} 是${typeLabelZh(decl.type)}，${entry.title}的 ${paramKey} 需要${typeLabelZh(schema.type)}`,
          })
        }
        continue
      }

      if (rawBinding.source === 'context') {
        push({
          code: 'CONTEXT_REQUIRES_REVIEW',
          level: 'warning',
          stepId: sid,
          parameterKey: paramKey,
          message: `参数「${schema.label}」依赖运行上下文 ${rawBinding.key}，预演不读取真实值，需人工核对。`,
        })
        continue
      }

      if (rawBinding.source === 'template') {
        push({
          code: 'TEMPLATE_REQUIRES_REVIEW',
          level: 'warning',
          stepId: sid,
          parameterKey: paramKey,
          message: `参数「${schema.label}」引用模板 ${rawBinding.templateId}.${rawBinding.field}，预演不读取模板内容，需人工核对。`,
        })
        continue
      }

      if (rawBinding.source === 'step') {
        const link: LinkRef = {
          from: { stepId: rawBinding.stepId, output: rawBinding.path },
          to: { stepId: sid, parameter: paramKey },
        }
        if (rawBinding.stepId === sid) {
          push({
            code: 'SELF_REFERENCE',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            link,
            message: `步骤「${step.title}」不能引用自身输出。`,
            remedy: '请改接其他前置步骤或输入符号。',
          })
          continue
        }
        const srcIdx = stepIndexById.get(rawBinding.stepId)
        const srcEntry = entryByStepId.get(rawBinding.stepId)
        if (srcIdx === undefined) {
          push({
            code: 'MISSING_UPSTREAM_STEP',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            link,
            message: `步骤「${step.title}」引用了不存在的前置步骤：${rawBinding.stepId}`,
            remedy: '请重新选择上游步骤或移除该绑定。',
          })
          continue
        }
        adjacency.get(sid)?.push(rawBinding.stepId)
        if (srcIdx > i) {
          push({
            code: 'FORWARD_STEP_REFERENCE',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            link,
            message: `步骤「${step.title}」引用了位于其后的步骤：${rawBinding.stepId}`,
            remedy: '请调整步骤顺序，确保上游步骤位于下游之前。',
          })
        }

        const pathParsed = parseSafeOutputPath(rawBinding.path)
        if (!pathParsed.ok) {
          push({
            code: 'FORBIDDEN_OUTPUT_PATH',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            link,
            message: pathParsed.reason,
          })
          continue
        }
        if (!srcEntry) continue
        const topType = srcEntry.outputTypeByKey.get(pathParsed.topKey)
        if (!topType) {
          push({
            code: 'MISSING_OUTPUT_PORT',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            link,
            message: `${srcEntry.title}没有该输出：${pathParsed.topKey}`,
            remedy: `可选输出：${[...srcEntry.outputTypeByKey.keys()].join('、') || '无'}`,
          })
          continue
        }
        if (pathParsed.isNested) {
          push({
            code: 'UNDECLARED_NESTED_PATH',
            level: 'warning',
            stepId: sid,
            parameterKey: paramKey,
            link,
            message: `${srcEntry.title}的输出 ${rawBinding.path} 字段结构未声明，无法静态验证内部类型。`,
            remedy: '请在预演中人工核对内部字段结构。',
          })
          continue
        }
        const compat = checkTypeCompatibility(topType, schema.type)
        if (compat.compatibility === 'mismatch') {
          push({
            code: 'TYPE_MISMATCH',
            level: 'error',
            stepId: sid,
            parameterKey: paramKey,
            link,
            message: `${srcEntry.title}的 ${pathParsed.topKey} 是${typeLabelZh(topType)}，${entry.title}的 ${paramKey} 需要${typeLabelZh(schema.type)}`,
            remedy: `请选择${typeLabelZh(schema.type)}类型的上游输出端口。`,
          })
        } else if (compat.widened) {
          push({
            code: 'SAFE_TYPE_WIDENING',
            level: 'info',
            stepId: sid,
            parameterKey: paramKey,
            link,
            message: `${srcEntry.title}.${pathParsed.topKey} → ${entry.title}.${paramKey}：${compat.reason}`,
          })
        } else if (compat.compatibility === 'unknown') {
          push({
            code: 'TYPE_COMPATIBILITY_UNKNOWN',
            level: 'warning',
            stepId: sid,
            parameterKey: paramKey,
            link,
            message: `${srcEntry.title}.${pathParsed.topKey} → ${entry.title}.${paramKey}：${compat.reason}`,
          })
        } else if (topType === 'array' && schema.type === 'array') {
          const expectedFields = resolveEffectiveExpectedField(step, entry, paramKey)
          if (expectedFields.length > 0) {
            const declaredFields = getDeclaredItemFieldsForBinding(rawBinding, stepById, inputByName, varByName)
            const missingFields = expectedFields.filter(f => !declaredFields?.has(f))
            if (missingFields.length > 0) {
              push({
                code: 'UNCONFIRMED_ARRAY_ITEM_FIELDS',
                level: 'warning',
                stepId: sid,
                parameterKey: paramKey,
                link,
                message: `数组类型匹配，尚未确认 ${missingFields.join('、')} 字段`,
                remedy: `请在输入声明或上游输出中补充行内字段（${missingFields.join('、')}），或保持人工核对状态。`,
              })
            }
          }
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
