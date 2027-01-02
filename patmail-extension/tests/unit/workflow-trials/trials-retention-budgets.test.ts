// Phase 14.8-R Batch A/D permanent regression tests:
// Final-step authorization/deadlines (R05a, R05b), aggregate UTF-8 input budget (R06),
// and live runtime memory retention ledger with DAG release (R08).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startControlledTrial } from '../../../src/app/workflow-trials/runner'
import type { DesignContentV1 } from '../../../src/workflow/designs/contracts'
import { TRIAL_LIMITS, utf8ByteLength } from '../../../src/workflow/trials/limits'
import {
  compileSyntheticPlan,
  makeControlledTransportFactory,
  makeLoadedOk,
  makeSimpleCsvContent,
  mountDesignTrialsComposable,
} from './helpers/trial-test-harness'

const cleanups: Array<() => void> = []

const mockStorage = new Map<string, string>()
const mockLocalStorage = {
  getItem: (k: string) => mockStorage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    mockStorage.set(k, String(v))
  },
  removeItem: (k: string) => {
    mockStorage.delete(k)
  },
  clear: () => {
    mockStorage.clear()
  },
}

beforeEach(() => {
  mockStorage.clear()
  vi.stubGlobal('localStorage', mockLocalStorage)
})

afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()!()
  }
  vi.unstubAllGlobals()
})

describe('Phase 14.8-R runner terminal gates, aggregate input & memory budgets (R05, R06, R08)', () => {
  it('R05a: scope invalidated during final pure step must revoke before success and drop output', async () => {
    const plan = compileSyntheticPlan(makeSimpleCsvContent('末步撤销'))
    expect(plan.runnable).toBe(true)

    let valid = true
    const handle = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'status\nSENTINEL_FINAL_REVOKED' },
      isScopeStillValid: () => valid,
      createTransport: makeControlledTransportFactory({
        onExecuteStep: async (_req, runDefault) => {
          const result = await runDefault()
          valid = false
          return result
        },
      }),
    })

    const summary = await handle.done
    expect(summary.status).toBe('revoked')
    expect(JSON.stringify(summary)).not.toContain('SENTINEL_FINAL_REVOKED')
  })

  it('R05a (manual): scope invalidated before resolving final manual.confirm step revokes run', async () => {
    const content: DesignContentV1 = {
      title: '末步人工确认撤销',
      inputs: [],
      steps: [
        {
          stepId: 'st_mc',
          capabilityId: 'manual.confirm',
          capabilityVersion: 1,
          title: '人工确认',
          bindings: { note: { source: 'const', value: '确认' } },
        },
      ],
    }
    const plan = compileSyntheticPlan(content)
    let valid = true
    const handle = startControlledTrial({
      plan,
      runtimeInputs: {},
      isScopeStillValid: () => valid,
      callbacks: {
        onManualPrompt: prompt => {
          if (!prompt) return
          queueMicrotask(() => {
            valid = false
            const accepted = handle.resolveManualConfirm({
              runId: handle.runId,
              stepId: prompt.stepId,
              promptToken: prompt.promptToken,
              approved: true,
            })
            expect(accepted).toBe(false)
            handle.revoke('scope revoked during manual pause')
          })
        },
      },
    })

    const summary = await handle.done
    expect(summary.status).toBe('revoked')
  })

  it('R05b: final step exceeding chain budget must time out using host monotonic clock', async () => {
    const plan = compileSyntheticPlan(makeSimpleCsvContent('末步超时'))
    expect(plan.runnable).toBe(true)

    const handle = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'status\nok' },
      isScopeStillValid: () => true,
      chainTimeoutMs: 5,
      createTransport: makeControlledTransportFactory({ delayMs: 30 }),
    })

    const summary = await handle.done
    expect(summary.status).toBe('timed_out')
    expect(summary.steps[0]?.status).toBe('timed_out')
  })

  it('R06: rejects aggregate runtime inputs above 256 KiB at UI and runner start with 0 transports', async () => {
    const content: DesignContentV1 = {
      title: '聚合输入上限',
      inputs: [
        { inputId: 'in_a', name: 'rawCsv', label: 'CSV A', type: 'string', required: true },
        { inputId: 'in_b', name: 'rawCsvB', label: 'CSV B', type: 'string', required: true },
      ],
      steps: [
        {
          stepId: 'st_pa',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析 A',
          bindings: { rawText: { source: 'input', inputId: 'in_a', name: 'rawCsv' } },
        },
        {
          stepId: 'st_pb',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析 B',
          bindings: { rawText: { source: 'input', inputId: 'in_b', name: 'rawCsvB' } },
        },
      ],
    }

    let transports = 0
    const base = makeControlledTransportFactory()
    const mounted = mountDesignTrialsComposable({
      load: async () => makeLoadedOk('kd_agg_0001', content),
      createTransport: args => {
        transports += 1
        return base(args)
      },
    })
    cleanups.push(mounted.unmount)

    await mounted.trials.openTrialForDesign('kd_agg_0001')
    const chunk = `status\n${Array.from({ length: 150 }, () => 'x'.repeat(1000)).join('\n')}`
    mounted.trials.updateRawInput('rawCsv', chunk)
    mounted.trials.updateRawInput('rawCsvB', chunk)
    mounted.trials.setHumanConfirmed(true)

    expect(mounted.trials.parsedRuntimeInputs.value.ok).toBe(false)
    expect(mounted.trials.canStart.value).toBe(false)
    await mounted.trials.startTrial()
    expect(transports).toBe(0)

    // Direct runner call also rejects independently
    const plan = compileSyntheticPlan(content)
    const direct = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: chunk, rawCsvB: chunk },
      isScopeStillValid: () => true,
      createTransport: args => {
        transports += 1
        return base(args)
      },
    })
    const directSummary = await direct.done
    expect(directSummary.status).toBe('rejected')
    expect(transports).toBe(0)
  })

  it('R06 boundaries: accepts exact 262144 UTF-8 bytes and rejects 262145 bytes (including CJK/emoji)', async () => {
    const plan = compileSyntheticPlan(makeSimpleCsvContent('精确边界'))
    const overhead = utf8ByteLength(JSON.stringify({ rawCsv: '' }))
    const exactStr = 'a'.repeat(TRIAL_LIMITS.maxInputBytes - overhead)
    expect(utf8ByteLength(JSON.stringify({ rawCsv: exactStr }))).toBe(TRIAL_LIMITS.maxInputBytes)

    const okHandle = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: exactStr },
      isScopeStillValid: () => true,
      createTransport: makeControlledTransportFactory({
        overrideOutput: () => ({ records: [], total: 0 }),
      }),
    })
    expect((await okHandle.done).status).toBe('succeeded')

    const overHandle = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: `${exactStr}b` },
      isScopeStillValid: () => true,
      createTransport: makeControlledTransportFactory({
        overrideOutput: () => ({ records: [], total: 0 }),
      }),
    })
    const overSummary = await overHandle.done
    expect(overSummary.status).toBe('rejected')
    expect(overSummary.diagnostics.some(d => d.code === 'TRIAL_INPUT_TOTAL_BYTES_EXCEEDED')).toBe(true)

    // Undeclared extra key rejected
    const extraHandle = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'status\nok', undeclaredExtra: 'boom' },
      isScopeStillValid: () => true,
      createTransport: makeControlledTransportFactory(),
    })
    expect((await extraHandle.done).status).toBe('rejected')
  })

  it('R08a: sequential 8-step chain releases consumed outputs so live retention stays within 1 MiB', async () => {
    // Each step outputs ~180 KiB (total produced ~1.44 MiB > 1 MiB),
    // but only 1 upstream output is live at a time.
    const steps: DesignContentV1['steps'] = [
      {
        stepId: 's0',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析初始',
        bindings: { rawText: { source: 'input', inputId: 'in_csv', name: 'rawCsv' } },
        declaredOutputItemFields: { records: ['status'] },
      },
      ...Array.from({ length: 7 }, (_, i) => ({
        stepId: `s${i + 1}`,
        capabilityId: 'data.filter-records' as const,
        capabilityVersion: 1,
        title: `过滤 ${i + 1}`,
        bindings: {
          records: { source: 'step' as const, stepId: `s${i}`, path: 'records' },
          field: { source: 'const' as const, value: 'status' },
          equals: { source: 'const' as const, value: 'active' },
        },
        declaredOutputItemFields: { records: ['status'] },
      })),
    ]
    const plan = compileSyntheticPlan({
      title: '可释放链式预算',
      inputs: [{ inputId: 'in_csv', name: 'rawCsv', label: 'CSV', type: 'string', required: true }],
      steps,
    })
    expect(plan.runnable).toBe(true)

    const makeLargeOutput = (tag: string) => ({
      records: Array.from({ length: 90 }, (_, idx) => ({
        status: 'active',
        id: `${tag}-${idx}`,
        payload: 'p'.repeat(1900),
      })),
      total: 90,
      matchedCount: 90,
    })

    const handle = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'status\nactive' },
      isScopeStillValid: () => true,
      createTransport: makeControlledTransportFactory({
        overrideOutput: req => makeLargeOutput(req.stepId),
      }),
    })
    const summary = await handle.done
    expect(summary.status).toBe('succeeded')
    expect(summary.retainedBytes).toBeLessThanOrEqual(TRIAL_LIMITS.maxTotalRetainedBytes)
    expect(summary.peakRetainedBytes ?? summary.retainedBytes).toBeLessThanOrEqual(
      TRIAL_LIMITS.maxTotalRetainedBytes,
    )
  })

  it('R08b: fan-in chain exceeding 1 MiB simultaneously live fails explicitly with TRIAL_MEMORY_BUDGET_EXCEEDED', async () => {
    const producerSteps: DesignContentV1['steps'] = Array.from({ length: 6 }, (_, i) => ({
      stepId: `prod_${i}`,
      capabilityId: 'file.parse-table' as const,
      capabilityVersion: 1,
      title: `生产 ${i}`,
      bindings: { rawText: { source: 'input' as const, inputId: 'in_csv', name: 'rawCsv' } },
      declaredOutputItemFields: { records: ['status'] },
    }))
    // Final step references prod_0..prod_5 simultaneously via valid bindings on last consumer
    // We use excel.export-sheet as last consumer of prod_5 while other steps keep live refs via a chain
    // of 5 filter steps all feeding downstream steps at the end.
    const consumerSteps: DesignContentV1['steps'] = Array.from({ length: 5 }, (_, i) => ({
      stepId: `cons_${i}`,
      capabilityId: 'data.filter-records' as const,
      capabilityVersion: 1,
      title: `消费 ${i}`,
      bindings: {
        records: { source: 'step' as const, stepId: `prod_${i}`, path: 'records' },
        field: { source: 'const' as const, value: 'status' },
        equals: { source: 'const' as const, value: 'active' },
      },
    }))
    const plan = compileSyntheticPlan({
      title: '并行保留超限',
      inputs: [{ inputId: 'in_csv', name: 'rawCsv', label: 'CSV', type: 'string', required: true }],
      steps: [...producerSteps, ...consumerSteps],
    })
    expect(plan.runnable).toBe(true)

    const make220kOutput = (tag: string) => ({
      records: Array.from({ length: 110 }, (_, idx) => ({
        status: 'active',
        id: `${tag}-${idx}`,
        payload: 'q'.repeat(1900),
      })),
      total: 110,
      matchedCount: 110,
    })

    const handle = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'status\nactive' },
      isScopeStillValid: () => true,
      createTransport: makeControlledTransportFactory({
        overrideOutput: req => make220kOutput(req.stepId),
      }),
    })
    const summary = await handle.done
    expect(summary.status).toBe('failed')
    expect(summary.diagnostics.some(d => d.code === 'TRIAL_MEMORY_BUDGET_EXCEEDED')).toBe(true)
  })
})
