// Pure Phase 14.7 semantic diff engine for Personal Workflow Designs.
// Uses LCS over stableStepId so prepending a step never marks downstream steps as moved.
// Pairs duplicate capabilities strictly by stableStepId, never by index or display title.
// Distinguishes rename (same stepId) from delete+recreate (different stepIds).

import { computeDesignContentDigest } from './codec'
import type { DesignBindingV1, DesignContentV1, DesignInputV1, DesignStepV1, DesignVersion } from './contracts'

export interface DesignDiffLocateTarget {
  stepId?: string
  parameterKey?: string
  inputId?: string
}

export interface DesignDiffItem {
  id: string
  category:
    | 'metadata'
    | 'input_added'
    | 'input_removed'
    | 'input_changed'
    | 'step_added'
    | 'step_removed'
    | 'step_moved'
    | 'step_renamed'
    | 'step_capability_changed'
    | 'binding_changed'
    | 'output_fields_changed'
  summaryZh: string
  beforeText?: string
  afterText?: string
  locateTarget?: DesignDiffLocateTarget
}

export interface DesignDiffResult {
  fromVersion?: number
  toVersion?: number
  fromLabel: string
  toLabel: string
  fromDigest: string
  toDigest: string
  hasSemanticChanges: boolean
  summaryCounts: {
    total: number
    stepsAdded: number
    stepsRemoved: number
    stepsMoved: number
    stepsRenamed: number
    bindingsChanged: number
    inputsChanged: number
    outputsChanged: number
  }
  items: readonly DesignDiffItem[]
}

function lcsIds(a: readonly string[], b: readonly string[]): Set<string> {
  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      if (a[i - 1] === b[j - 1]) dp[i][j] = dp[i - 1][j - 1] + 1
      else dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1])
    }
  }
  const common = new Set<string>()
  let i = m
  let j = n
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      common.add(a[i - 1])
      i -= 1
      j -= 1
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i -= 1
    } else {
      j -= 1
    }
  }
  return common
}

function bindingSig(b: DesignBindingV1 | undefined): string {
  if (!b) return 'none'
  if (b.source === 'const') return `const:${JSON.stringify(b.value)}`
  if (b.source === 'input') return `input:${b.inputId}:${b.name}`
  return `step:${b.stepId}:${b.path}`
}

function formatBindingZh(
  b: DesignBindingV1 | undefined,
  stepTitleById: ReadonlyMap<string, string>,
  inputLabelById: ReadonlyMap<string, string>,
): string {
  if (!b) return '未绑定'
  if (b.source === 'const') {
    if (b.value === null) return '常量：空'
    if (typeof b.value === 'boolean') return `常量：${b.value ? '是' : '否'}`
    if (typeof b.value === 'number') return `常量：${b.value}`
    if (typeof b.value === 'string') return `常量：「${b.value}」`
    return `常量：${JSON.stringify(b.value)}`
  }
  if (b.source === 'input') {
    const label = inputLabelById.get(b.inputId)
    return label && label !== b.name ? `输入「${label}」(${b.name})` : `输入「${b.name}」`
  }
  const upTitle = stepTitleById.get(b.stepId) ?? b.stepId
  return `步骤「${upTitle}」的 ${b.path}`
}

function formatFieldSet(arr: readonly string[] | undefined): string {
  if (!arr || arr.length === 0) return '无'
  return [...arr].sort().join('、')
}

function inputSemanticSig(inp: DesignInputV1): string {
  return JSON.stringify({
    name: inp.name,
    label: inp.label,
    type: inp.type,
    required: Boolean(inp.required),
    itemFields: [...(inp.itemFields ?? [])].sort(),
    itemFieldsComplete: Boolean(inp.itemFieldsComplete),
  })
}

export function diffDesignContents(
  fromContent: DesignContentV1,
  toContent: DesignContentV1,
  meta: {
    fromVersion?: number
    toVersion?: number
    fromLabel?: string
    toLabel?: string
  } = {},
): DesignDiffResult {
  const fromDigest = computeDesignContentDigest(fromContent)
  const toDigest = computeDesignContentDigest(toContent)
  const fromLabel = meta.fromLabel ?? (meta.fromVersion !== undefined ? `v${meta.fromVersion}` : '旧版本')
  const toLabel = meta.toLabel ?? (meta.toVersion !== undefined ? `v${meta.toVersion}` : '新版本')

  const items: DesignDiffItem[] = []
  let stepsAdded = 0
  let stepsRemoved = 0
  let stepsMoved = 0
  let stepsRenamed = 0
  let bindingsChanged = 0
  let inputsChanged = 0
  let outputsChanged = 0

  if (fromDigest === toDigest) {
    return {
      fromVersion: meta.fromVersion,
      toVersion: meta.toVersion,
      fromLabel,
      toLabel,
      fromDigest,
      toDigest,
      hasSemanticChanges: false,
      summaryCounts: {
        total: 0,
        stepsAdded: 0,
        stepsRemoved: 0,
        stepsMoved: 0,
        stepsRenamed: 0,
        bindingsChanged: 0,
        inputsChanged: 0,
        outputsChanged: 0,
      },
      items: [],
    }
  }

  // Metadata diff
  if (fromContent.title !== toContent.title) {
    items.push({
      id: 'meta:title',
      category: 'metadata',
      summaryZh: `设计名称从「${fromContent.title}」改为「${toContent.title}」`,
      beforeText: fromContent.title,
      afterText: toContent.title,
    })
  }
  const fDesc = (fromContent.description ?? '').trim()
  const tDesc = (toContent.description ?? '').trim()
  if (fDesc !== tDesc) {
    items.push({
      id: 'meta:description',
      category: 'metadata',
      summaryZh: !fDesc ? '新增设计说明' : !tDesc ? '清空设计说明' : '修改了设计说明',
      beforeText: fDesc || '（无）',
      afterText: tDesc || '（无）',
    })
  }

  // Input diff (strictly by non-empty inputId; empty inputIds get unique unmatchable keys so they never collide)
  const inputKey = (inp: DesignInputV1, side: 'from' | 'to', idx: number): string =>
    inp.inputId ? inp.inputId : `__missing_input_id__:${side}:${idx}`
  const fromKeyed = fromContent.inputs.map((inp, idx) => ({ key: inputKey(inp, 'from', idx), inp }))
  const toKeyed = toContent.inputs.map((inp, idx) => ({ key: inputKey(inp, 'to', idx), inp }))
  const fromInputs = new Map(fromKeyed.map(x => [x.key, x.inp]))
  const toInputs = new Map(toKeyed.map(x => [x.key, x.inp]))
  const fromInputLabels = new Map(fromContent.inputs.filter(i => i.inputId).map(i => [i.inputId, i.label]))
  const toInputLabels = new Map(toContent.inputs.filter(i => i.inputId).map(i => [i.inputId, i.label]))

  for (const { key, inp: fi } of fromKeyed) {
    const ti = toInputs.get(key)
    if (!ti) {
      inputsChanged += 1
      items.push({
        id: `input:removed:${key}`,
        category: 'input_removed',
        summaryZh: `移除了输入「${fi.label}」（${fi.name}）`,
        beforeText: `${fi.name} (${fi.type})`,
        ...(fi.inputId ? { locateTarget: { inputId: fi.inputId } } : {}),
      })
      continue
    }
    if (inputSemanticSig(fi) !== inputSemanticSig(ti)) {
      inputsChanged += 1
      const parts: string[] = []
      if (fi.name !== ti.name) parts.push(`符号名 ${fi.name} → ${ti.name}`)
      if (fi.label !== ti.label) parts.push(`显示名「${fi.label}」→「${ti.label}」`)
      if (fi.type !== ti.type) parts.push(`类型 ${fi.type} → ${ti.type}`)
      if (Boolean(fi.required) !== Boolean(ti.required)) {
        parts.push(ti.required ? '改为必填' : '改为可选')
      }
      if (formatFieldSet(fi.itemFields) !== formatFieldSet(ti.itemFields)) {
        parts.push(`字段声明 [${formatFieldSet(fi.itemFields)}] → [${formatFieldSet(ti.itemFields)}]`)
      }
      if (Boolean(fi.itemFieldsComplete) !== Boolean(ti.itemFieldsComplete)) {
        parts.push(ti.itemFieldsComplete ? '字段完整性改为完整' : '字段完整性改为部分/未知')
      }
      items.push({
        id: `input:changed:${key}`,
        category: 'input_changed',
        summaryZh: `输入「${ti.label}」变更：${parts.join('，')}`,
        beforeText: parts.join('；'),
        ...(ti.inputId ? { locateTarget: { inputId: ti.inputId } } : {}),
      })
    }
  }
  for (const { key, inp: ti } of toKeyed) {
    if (!fromInputs.has(key)) {
      inputsChanged += 1
      items.push({
        id: `input:added:${key}`,
        category: 'input_added',
        summaryZh: `新增输入「${ti.label}」（${ti.name}，${ti.type}）`,
        afterText: `${ti.name} (${ti.type})`,
        ...(ti.inputId ? { locateTarget: { inputId: ti.inputId } } : {}),
      })
    }
  }

  // Step diff (strictly by stableStepId + LCS for minimal move detection)
  const fromSteps = new Map<string, DesignStepV1>(fromContent.steps.map(s => [s.stepId, s]))
  const toSteps = new Map<string, DesignStepV1>(toContent.steps.map(s => [s.stepId, s]))
  const fromStepTitles = new Map<string, string>(fromContent.steps.map(s => [s.stepId, s.title]))
  const toStepTitles = new Map<string, string>(toContent.steps.map(s => [s.stepId, s.title]))

  const sharedFromOrder = fromContent.steps.map(s => s.stepId).filter(id => toSteps.has(id))
  const sharedToOrder = toContent.steps.map(s => s.stepId).filter(id => fromSteps.has(id))
  const lcsSet = lcsIds(sharedFromOrder, sharedToOrder)

  for (const fs of fromContent.steps) {
    if (!toSteps.has(fs.stepId)) {
      stepsRemoved += 1
      items.push({
        id: `step:removed:${fs.stepId}`,
        category: 'step_removed',
        summaryZh: `删除了步骤「${fs.title}」（${fs.capabilityId}）`,
        beforeText: fs.title,
      })
    }
  }
  for (const ts of toContent.steps) {
    if (!fromSteps.has(ts.stepId)) {
      stepsAdded += 1
      items.push({
        id: `step:added:${ts.stepId}`,
        category: 'step_added',
        summaryZh: `新增了步骤「${ts.title}」（${ts.capabilityId}）`,
        afterText: ts.title,
        locateTarget: { stepId: ts.stepId },
      })
    }
  }

  for (const ts of toContent.steps) {
    const fs = fromSteps.get(ts.stepId)
    if (!fs) continue

    if (!lcsSet.has(ts.stepId)) {
      stepsMoved += 1
      const fromIdx = fromContent.steps.findIndex(s => s.stepId === ts.stepId) + 1
      const toIdx = toContent.steps.findIndex(s => s.stepId === ts.stepId) + 1
      items.push({
        id: `step:moved:${ts.stepId}`,
        category: 'step_moved',
        summaryZh: `步骤「${ts.title}」位置从第 ${fromIdx} 步调整为第 ${toIdx} 步`,
        beforeText: `第 ${fromIdx} 步`,
        afterText: `第 ${toIdx} 步`,
        locateTarget: { stepId: ts.stepId },
      })
    }

    if (fs.title !== ts.title) {
      stepsRenamed += 1
      items.push({
        id: `step:renamed:${ts.stepId}`,
        category: 'step_renamed',
        summaryZh: `步骤从「${fs.title}」改名为「${ts.title}」`,
        beforeText: fs.title,
        afterText: ts.title,
        locateTarget: { stepId: ts.stepId },
      })
    }

    if (fs.capabilityId !== ts.capabilityId || fs.capabilityVersion !== ts.capabilityVersion) {
      items.push({
        id: `step:cap:${ts.stepId}`,
        category: 'step_capability_changed',
        summaryZh: `步骤「${ts.title}」能力从 ${fs.capabilityId}@v${fs.capabilityVersion} 改为 ${ts.capabilityId}@v${ts.capabilityVersion}`,
        beforeText: `${fs.capabilityId}@v${fs.capabilityVersion}`,
        afterText: `${ts.capabilityId}@v${ts.capabilityVersion}`,
        locateTarget: { stepId: ts.stepId },
      })
    }

    const paramKeys = [...new Set([...Object.keys(fs.bindings), ...Object.keys(ts.bindings)])].sort()
    for (const key of paramKeys) {
      const fb = fs.bindings[key]
      const tb = ts.bindings[key]
      if (bindingSig(fb) !== bindingSig(tb)) {
        bindingsChanged += 1
        const beforeText = formatBindingZh(fb, fromStepTitles, fromInputLabels)
        const afterText = formatBindingZh(tb, toStepTitles, toInputLabels)
        items.push({
          id: `binding:${ts.stepId}:${key}`,
          category: 'binding_changed',
          summaryZh: `「${ts.title}」的 ${key} 来源从 ${beforeText} 改为 ${afterText}`,
          beforeText,
          afterText,
          locateTarget: { stepId: ts.stepId, parameterKey: key },
        })
      }
    }

    const outKeys = [
      ...new Set([
        ...Object.keys(fs.declaredOutputItemFields ?? {}),
        ...Object.keys(ts.declaredOutputItemFields ?? {}),
      ]),
    ].sort()
    for (const outKey of outKeys) {
      const fSet = formatFieldSet(fs.declaredOutputItemFields?.[outKey])
      const tSet = formatFieldSet(ts.declaredOutputItemFields?.[outKey])
      if (fSet !== tSet) {
        outputsChanged += 1
        items.push({
          id: `output:${ts.stepId}:${outKey}`,
          category: 'output_fields_changed',
          summaryZh: `「${ts.title}」输出 ${outKey} 的字段声明从 [${fSet}] 改为 [${tSet}]`,
          beforeText: fSet,
          afterText: tSet,
          locateTarget: { stepId: ts.stepId },
        })
      }
    }
  }

  return {
    fromVersion: meta.fromVersion,
    toVersion: meta.toVersion,
    fromLabel,
    toLabel,
    fromDigest,
    toDigest,
    hasSemanticChanges: items.length > 0 || fromDigest !== toDigest,
    summaryCounts: {
      total: items.length,
      stepsAdded,
      stepsRemoved,
      stepsMoved,
      stepsRenamed,
      bindingsChanged,
      inputsChanged,
      outputsChanged,
    },
    items,
  }
}

export function diffDesignVersions(fromVersion: DesignVersion, toVersion: DesignVersion): DesignDiffResult {
  return diffDesignContents(fromVersion.content, toVersion.content, {
    fromVersion: fromVersion.version,
    toVersion: toVersion.version,
    fromLabel: `v${fromVersion.version}`,
    toLabel: `v${toVersion.version}`,
  })
}
