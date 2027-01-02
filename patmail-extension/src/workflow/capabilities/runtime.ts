import type { PatentFile } from '../../api/file-search-types'
import { xlsxBookBytes, type XlsxSheetSpec } from '../../customer/xlsx-table'
import { isRecord } from '../../shared/guards'
import { isDesignOnlyWorkflowRef } from '../designs/contracts'
import { evaluateMismatchRow, summarizeMismatchRows } from '../mismatch-check'
import { parseGeelyMailBatch } from '../geely-proposal'
import { resolveStepParameters } from './resolver'
import { executeWorkflowAction } from '../runtime/execution-runtime'
import type { WorkflowExecutionContext } from '../runtime/lifecycle-events'
import type {
  ArtifactRecord,
  CompiledWorkflowPlan,
  StepExecutionSnapshot,
  WorkflowRunProgress,
  WorkflowRunResult,
} from './types'

export class ArtifactStore {
  private readonly items = new Map<string, ArtifactRecord>()

  put(record: Omit<ArtifactRecord, 'id' | 'createdAt'>): ArtifactRecord {
    const id = `art-${Date.now()}-${this.items.size + 1}`
    const full: ArtifactRecord = {
      ...record,
      id,
      createdAt: new Date().toISOString(),
    }
    this.items.set(id, full)
    return full
  }

  get(id: string): ArtifactRecord | undefined {
    return this.items.get(id)
  }

  all(): ArtifactRecord[] {
    return [...this.items.values()]
  }
}

export type CapabilityExecutorFn = (
  params: Record<string, unknown>,
  ctx: { signal?: AbortSignal; artifacts: ArtifactStore }
) => unknown

function asText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null || value === undefined) return fallback
  return JSON.stringify(value)
}

function toRows(records: unknown[]): string[][] {
  if (!records.length) return [['无数据']]
  if (Array.isArray(records[0])) {
    return records.map(row => (Array.isArray(row) ? row.map(c => asText(c)) : [asText(row)]))
  }
  const keys = [...new Set(records.flatMap(item => (isRecord(item) ? Object.keys(item) : ['value'])))]
  const body = records.map(item =>
    isRecord(item) ? keys.map(k => asText(item[k])) : [asText(item)]
  )
  return [keys, ...body]
}

const DEFAULT_EXECUTORS: Record<string, CapabilityExecutorFn> = {
  'exec.easy-query': params => {
    const source = Array.isArray(params.records) ? params.records : []
    const customer = asText(params.customer).trim().toLowerCase()
    const keyword = asText(params.keyword).trim().toLowerCase()
    const limit = typeof params.limit === 'number' ? params.limit : 200
    const filtered = source
      .filter(row => {
        if (!isRecord(row)) return false
        if (customer && !asText(row.customerName ?? row.customer).toLowerCase().includes(customer)) return false
        if (keyword && !JSON.stringify(row).toLowerCase().includes(keyword)) return false
        return true
      })
      .slice(0, limit)
    return { records: filtered, total: filtered.length }
  },

  'exec.data-filter': params => {
    const source = Array.isArray(params.records) ? params.records : []
    const field = asText(params.field, 'status')
    const equals = asText(params.equals).trim()
    const records = source.filter(row => {
      if (!isRecord(row)) return false
      const val = row[field]
      if (equals) return asText(val) === equals
      return val !== undefined && val !== null && asText(val).trim() !== ''
    })
    return { records, matchedCount: records.length }
  },

  'exec.data-dedupe': params => {
    const source = Array.isArray(params.records) ? params.records : []
    const keyField = asText(params.keyField, 'caseVolume')
    const seen = new Set<string>()
    const records: unknown[] = []
    for (const row of source) {
      if (!isRecord(row)) continue
      const key = asText(row[keyField]).trim()
      if (!key || seen.has(key)) continue
      seen.add(key)
      records.push(row)
    }
    return { records, removedCount: source.length - records.length }
  },

  'exec.excel-export': (params, { artifacts }) => {
    const records = Array.isArray(params.records) ? params.records : []
    const filename = asText(params.filename) || 'workflow-export.xlsx'
    const sheetName = asText(params.sheetName) || '导出清单'
    const rows = toRows(records)
    const spec: XlsxSheetSpec = { name: sheetName, rows }
    const buffer = new Uint8Array(xlsxBookBytes([spec]))
    const artifact = artifacts.put({
      kind: 'xlsx',
      filename,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      byteLength: buffer.byteLength,
      data: buffer,
    })
    return { artifactId: artifact.id, filename, rowCount: Math.max(0, rows.length - 1) }
  },

  'exec.file-parse-table': params => {
    const raw = asText(params.rawText).trim()
    if (!raw) return { records: [], total: 0 }
    const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0)
    if (!lines.length) return { records: [], total: 0 }
    const sep = lines[0].includes('\t') ? '\t' : ','
    const headers = lines[0].split(sep).map(h => h.trim())
    const records = lines.slice(1).map(line => {
      const cells = line.split(sep).map(c => c.trim())
      const obj: Record<string, string> = {}
      headers.forEach((h, i) => {
        if (h) obj[h] = cells[i] ?? ''
      })
      return obj
    })
    return { records, total: records.length }
  },

  'exec.mismatch-screen': params => {
    const source = Array.isArray(params.records) ? params.records : []
    const mode = params.systemMode === 'sme' ? 'sme' : 'large'
    const rows = source.map((item, index) => {
      const r = isRecord(item) ? item : {}
      const file: PatentFile = {
        fileId: asText(r.fileId, `f-${index + 1}`),
        caseVolume: asText(r.caseVolume ?? r.ourVolume),
        customerVolume: asText(r.customerVolume),
        fileName: asText(r.fileName),
        customerName: asText(r.customerName),
        caseStatus: asText(r.caseStatus),
        uploadTime: asText(r.uploadTime),
        applicationType: asText(r.applicationType),
      }
      return evaluateMismatchRow(file, mode)
    })
    const summary = summarizeMismatchRows(rows)
    return { rows, summary, mismatchCount: summary.mismatchCount }
  },

  'exec.proposal-geely': params => {
    const raw = asText(params.rawText)
    const items = parseGeelyMailBatch(raw)
    return { items, total: items.length }
  },

  'exec.manual-confirm': params => {
    if (params.confirmed !== true) {
      throw new Error('人工核对未通过确认')
    }
    return { confirmed: true, note: asText(params.note) }
  },
}

export interface RunPlanOptions {
  runtimeInputs?: Record<string, unknown>
  runtimeParameterOverrides?: Record<string, Record<string, unknown>>
  workflowVariables?: Record<string, unknown>
  trustedContext?: Record<string, unknown>
  signal?: AbortSignal
  onProgress?: (progress: WorkflowRunProgress) => void
  executors?: Readonly<Record<string, CapabilityExecutorFn>>
  allowWrite?: boolean
  parentContext?: Pick<WorkflowExecutionContext, 'runId' | 'traceId' | 'rootRunId'>
}

export async function runCompiledWorkflowPlan(
  plan: CompiledWorkflowPlan,
  options: RunPlanOptions = {}
): Promise<WorkflowRunResult> {
  if (
    isDesignOnlyWorkflowRef({ id: plan.workflowId }) ||
    (plan as { executionAllowed?: unknown }).executionAllowed === false
  ) {
    return {
      runId: 'design-blocked',
      workflowId: plan.workflowId,
      ok: false,
      cancelled: false,
      error: '个人设计或临时草稿仅支持设计态管理，禁止进入业务执行器。',
      stepSnapshots: [],
      artifacts: [],
      finalOutput: null,
    }
  }
  return executeWorkflowAction<WorkflowRunResult>({
    workflowId: plan.workflowId,
    completionMode: 'explicit',
    parentContext: options.parentContext,
    action: async exec => {
      const runId = exec.context.runId
      if (!plan.runnable) {
        const msg = plan.diagnostics.map(d => d.message).join('；') || '工作流未通过编译校验'
        exec.block('not_runnable', new Error(msg))
        return {
          runId,
          workflowId: plan.workflowId,
          ok: false,
          cancelled: false,
          error: msg,
          stepSnapshots: [],
          artifacts: [],
          finalOutput: null,
        }
      }

      const artifacts = new ArtifactStore()
      const stepOutputs = new Map<string, unknown>()
      const snapshots: StepExecutionSnapshot[] = []
      const executors = { ...DEFAULT_EXECUTORS, ...(options.executors ?? {}) }
      let finalOutput: unknown = null

      for (let i = 0; i < plan.steps.length; i += 1) {
        const step = plan.steps[i]
        if (options.signal?.aborted) {
          exec.cancel('signal_aborted')
          return {
            runId,
            workflowId: plan.workflowId,
            ok: false,
            cancelled: true,
            error: '工作流执行已取消',
            stepSnapshots: snapshots,
            artifacts: artifacts.all(),
            finalOutput,
          }
        }

        if (step.capability.operationType === 'write' && options.allowWrite !== true) {
          const msg = `写操作能力「${step.capability.title}」被安全边界拦截`
          exec.block('write_disabled', new Error(msg))
          return {
            runId,
            workflowId: plan.workflowId,
            ok: false,
            cancelled: false,
            error: msg,
            stepSnapshots: snapshots,
            artifacts: artifacts.all(),
            finalOutput,
          }
        }

        const { params, errors } = resolveStepParameters(
          step.capability,
          step.bindings,
          {
            runtimeInputs: options.runtimeInputs ?? {},
            runtimeParameterOverrides: options.runtimeParameterOverrides?.[step.stepId],
            workflowVariables: options.workflowVariables ?? {},
            stepOutputs,
            trustedContext: options.trustedContext ?? {},
          }
        )
        if (errors.length) {
          const msg = errors.map(e => e.message).join('；')
          snapshots.push({
            stepId: step.stepId,
            capabilityId: step.capability.id,
            status: 'failed',
            resolvedParams: params,
            output: null,
            durationMs: 0,
            error: msg,
          })
          exec.fail(new Error(msg))
          return {
            runId,
            workflowId: plan.workflowId,
            ok: false,
            cancelled: false,
            error: msg,
            stepSnapshots: snapshots,
            artifacts: artifacts.all(),
            finalOutput,
          }
        }

        const executor = executors[step.capability.executorId]
        if (!executor) {
          const msg = `未找到执行器：${step.capability.executorId}`
          exec.fail(new Error(msg))
          return {
            runId,
            workflowId: plan.workflowId,
            ok: false,
            cancelled: false,
            error: msg,
            stepSnapshots: snapshots,
            artifacts: artifacts.all(),
            finalOutput,
          }
        }

        options.onProgress?.({
          stepIndex: i,
          totalSteps: plan.steps.length,
          stepId: step.stepId,
          title: step.title,
          phase: 'running',
        })

        const stepSpan = exec.span(step.stepId, step.capability.id)
        const started = performance.now()
        let lastError: unknown = null
        let output: unknown = null
        const maxAttempts = Math.max(1, step.capability.retryPolicy.maxAttempts)
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            output = await executor(params, { signal: options.signal, artifacts })
            lastError = null
            break
          } catch (err) {
            lastError = err
            if (options.signal?.aborted) break
            if (attempt < maxAttempts && step.capability.retryPolicy.backoffMs > 0) {
              await new Promise(resolve => setTimeout(resolve, step.capability.retryPolicy.backoffMs))
            }
          }
        }

        if (lastError !== null) {
          const msg = lastError instanceof Error ? lastError.message : asText(lastError, '执行失败')
          const cancelled = Boolean(options.signal?.aborted)
          const durationMs = Math.round(performance.now() - started)
          exec.failSpan(stepSpan, lastError)
          if (cancelled) {
            exec.cancel('signal_aborted')
          } else {
            exec.fail(lastError)
          }
          snapshots.push({
            stepId: step.stepId,
            capabilityId: step.capability.id,
            status: cancelled ? 'cancelled' : 'failed',
            resolvedParams: params,
            output: null,
            durationMs,
            error: msg,
          })
          options.onProgress?.({
            stepIndex: i,
            totalSteps: plan.steps.length,
            stepId: step.stepId,
            title: step.title,
            phase: cancelled ? 'cancelled' : 'failed',
          })
          return {
            runId,
            workflowId: plan.workflowId,
            ok: false,
            cancelled,
            error: msg,
            stepSnapshots: snapshots,
            artifacts: artifacts.all(),
            finalOutput,
          }
        }

        exec.completeSpan(stepSpan)
        stepOutputs.set(step.stepId, output)
        finalOutput = output
        snapshots.push({
          stepId: step.stepId,
          capabilityId: step.capability.id,
          status: 'completed',
          resolvedParams: params,
          output,
          durationMs: Math.round(performance.now() - started),
        })
        options.onProgress?.({
          stepIndex: i,
          totalSteps: plan.steps.length,
          stepId: step.stepId,
          title: step.title,
          phase: 'completed',
        })
      }

      const producedArtifacts = artifacts.all()
      if (producedArtifacts.length > 0) {
        exec.recordResult({ resultStatus: 'pending', count: producedArtifacts.length })
      } else if (isRecord(finalOutput) && Array.isArray(finalOutput.records) && finalOutput.records.length > 0) {
        exec.recordResult({ outcome: 'detected', count: finalOutput.records.length })
      }
      exec.complete({
        status: 'success',
        attributes: { stepCount: snapshots.length },
      })
      return {
        runId,
        workflowId: plan.workflowId,
        ok: true,
        cancelled: false,
        stepSnapshots: snapshots,
        artifacts: artifacts.all(),
        finalOutput,
      }
    },
  })
}
