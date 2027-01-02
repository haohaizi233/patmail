// Pure trace accumulator & summary builder for Phase 14.8 controlled trials.
// Enforces maxStepOutputBytes (256 KiB) and maxTotalRetainedBytes (1 MiB).

import type {
  TrialArtifactPreview,
  TrialDiagnostic,
  TrialPlan,
  TrialRunStatus,
  TrialRunSummary,
  TrialStepTrace,
} from './contracts'
import { TRIAL_LIMITS, utf8ByteLength } from './limits'

const MAX_PREVIEW_ROWS = 5

export function buildOutputPreview(output: unknown): {
  sample: unknown
  bytes: number
  previewBytes: number
  truncated: boolean
  summary: string
} {
  let serialized = ''
  try {
    serialized = JSON.stringify(output)
  } catch {
    return { sample: null, bytes: 0, previewBytes: 0, truncated: false, summary: '输出无法序列化' }
  }
  const bytes = utf8ByteLength(serialized)
  let summary = `${bytes} 字节`
  let truncated = false
  let sample: unknown = output

  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const obj = output as Record<string, unknown>
    if (Array.isArray(obj.records)) {
      summary = `${obj.records.length} 条记录`
      if (obj.records.length > MAX_PREVIEW_ROWS) {
        sample = {
          ...obj,
          records: obj.records.slice(0, MAX_PREVIEW_ROWS),
        }
        truncated = true
      }
      if (typeof obj.removedCount === 'number') {
        summary += `（去重移除 ${obj.removedCount} 条）`
      } else if (typeof obj.matchedCount === 'number') {
        summary += `（筛选命中 ${obj.matchedCount} 条）`
      }
    } else if (obj.kind === 'xlsx-preview') {
      const r = typeof obj.rowCount === 'number' ? obj.rowCount : 0
      const c = typeof obj.columnCount === 'number' ? obj.columnCount : 0
      summary = `Excel 预览：${r} 行 × ${c} 列（0 字节落盘）`
    } else if (typeof obj.confirmed === 'boolean') {
      summary = obj.confirmed ? '人工核对已通过' : '人工核对已拒绝'
    }
  }

  if (bytes > TRIAL_LIMITS.maxStepOutputBytes) {
    truncated = true
    sample = {
      truncated: true,
      originalBytes: bytes,
      reason: `超过单步输出预算（最大 ${Math.floor(TRIAL_LIMITS.maxStepOutputBytes / 1024)} KiB）。`,
    }
  }
  let previewBytes = 0
  try {
    previewBytes = sample === null || sample === undefined ? 0 : utf8ByteLength(JSON.stringify(sample))
  } catch {
    sample = null
    previewBytes = 0
  }
  return { sample, bytes, previewBytes, truncated, summary }
}

export function createInitialTraces(plan: TrialPlan): TrialStepTrace[] {
  return plan.steps.map(step => ({
    stepId: step.stepId,
    index: step.index,
    capabilityId: step.capabilityId,
    capabilityVersion: step.capabilityVersion,
    title: step.title,
    mode: step.mode,
    status: 'pending',
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    inputSummary: Object.keys(step.bindings).length ? `${Object.keys(step.bindings).length} 项绑定` : '无显式绑定',
    outputSummary: '待执行',
    outputSample: null,
    outputBytes: 0,
  }))
}

export type TrialConclusionKind =
  | 'all_pure_passed'
  | 'passed_with_simulation'
  | 'passed_with_preview'
  | 'blocked'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'revoked'

export function classifyTrialConclusion(summary: TrialRunSummary): TrialConclusionKind {
  if (summary.status === 'cancelled') return 'cancelled'
  if (summary.status === 'timed_out') return 'timed_out'
  if (summary.status === 'revoked') return 'revoked'
  if (summary.status === 'rejected') return 'blocked'
  if (summary.status === 'failed') return 'failed'
  const hasSim = summary.steps.some(s => s.mode === 'fixture')
  const hasPreview = summary.steps.some(s => s.mode === 'artifact-preview')
  if (hasSim) return 'passed_with_simulation'
  if (hasPreview) return 'passed_with_preview'
  return 'all_pure_passed'
}

export function buildTrialRunSummary(args: {
  runId: string
  plan: TrialPlan
  status: TrialRunStatus
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  steps: readonly TrialStepTrace[]
  artifactPreviews: readonly TrialArtifactPreview[]
  diagnostics: readonly TrialDiagnostic[]
  terminationReason?: string
  peakRetainedBytes?: number
}): TrialRunSummary {
  const completedSteps = args.steps.filter(s => s.status === 'succeeded').length
  let retainedBytes = 0
  const boundedSteps = args.steps.map(step => {
    let sampleBytes = 0
    try {
      sampleBytes =
        step.outputSample === null || step.outputSample === undefined
          ? 0
          : utf8ByteLength(JSON.stringify(step.outputSample))
    } catch {
      sampleBytes = 0
    }
    const nextTotal = retainedBytes + sampleBytes
    if (nextTotal > TRIAL_LIMITS.maxTotalRetainedBytes) {
      return {
        ...step,
        outputSample: {
          truncated: true,
          reason: `累计保留结果已达到预算上限（最大 ${Math.floor(TRIAL_LIMITS.maxTotalRetainedBytes / 1024)} KiB）。`,
        },
        truncated: true,
      }
    }
    retainedBytes = nextTotal
    return step
  })

  return {
    runId: args.runId,
    designId: args.plan.designId,
    designVersion: args.plan.designVersion,
    contentDigest: args.plan.contentDigest,
    policyVersion: args.plan.policyVersion,
    fixtureVersion: args.plan.fixtureVersion,
    status: args.status,
    startedAt: args.startedAt,
    finishedAt: args.finishedAt,
    durationMs: args.durationMs,
    completedSteps,
    totalSteps: args.plan.steps.length,
    retainedBytes,
    ...(args.peakRetainedBytes !== undefined ? { peakRetainedBytes: args.peakRetainedBytes } : {}),
    zeroBusinessWrites: true,
    zeroRealRequests: true,
    zeroDownloads: true,
    steps: boundedSteps,
    artifactPreviews: [...args.artifactPreviews],
    diagnostics: [...args.diagnostics],
    ...(args.terminationReason ? { terminationReason: args.terminationReason } : {}),
  }
}
