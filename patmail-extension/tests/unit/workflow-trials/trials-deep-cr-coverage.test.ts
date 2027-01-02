// Phase 14.8 deep CR branch & edge-case coverage tests.
// Ensures high coverage across sandbox-protocol, resolver, compiler, trace, limits, sandbox-engine, and runner.

import { describe, expect, it } from 'vitest'
import { deduplicateRecordsPure, filterRecordsPure, parseTablePure } from '../../../src/workflow/capabilities/pure-ops'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import type { DesignContentV1, DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import { compileDesignVersionToTrialPlan } from '../../../src/workflow/trials/compiler'
import { TRIAL_PROTOCOL_VERSION, type TrialCompiledStep } from '../../../src/workflow/trials/contracts'
import { checkValueBudget, TRIAL_LIMITS, utf8ByteLength } from '../../../src/workflow/trials/limits'
import { resolveTrialStepParams, validateTrialStepOutput } from '../../../src/workflow/trials/resolver'
import { executeTrialStepPure } from '../../../src/workflow/trials/sandbox-engine'
import {
  sanitizeTrialErrorMessage,
  validateHostToSandboxMessage,
  validateSandboxToHostMessage,
} from '../../../src/workflow/trials/sandbox-protocol'
import {
  buildOutputPreview,
  buildTrialRunSummary,
  classifyTrialConclusion,
  createInitialTraces,
} from '../../../src/workflow/trials/trace'
import { startControlledTrial } from '../../../src/app/workflow-trials/runner'

const AUTH = getAuthoritativeDesignCatalog()
const SCOPE_KEY = 'kd-scope:v1:https%3A%2F%2Feasy.example.test:default:op-a'
const SOURCE = { graphContentId: 'g-cr', catalogSignature: AUTH.registrySignature, rulesVersion: AUTH.rulesVersion }
const BASIS = { verifiedAt: '2027-01-02T12:00:00.000Z', ...SOURCE }

function makeHV(content: DesignContentV1, headOverrides?: Partial<DesignHead>, verOverrides?: Partial<DesignVersion>) {
  const digest = computeDesignContentDigest(content)
  const now = '2027-01-02T12:00:00.000Z'
  const designId = 'kd_cr_cov_0001'
  const head: DesignHead = {
    kind: 'ocean-design',
    schemaVersion: 1,
    scopeKey: SCOPE_KEY,
    designId,
    lifecycle: 'active',
    createdAt: now,
    updatedAt: now,
    title: content.title,
    description: '',
    headVersion: 1,
    revision: 1,
    contentDigest: digest,
    stepCount: content.steps.length,
    inputCount: content.inputs.length,
    capabilityIds: content.steps.map(s => s.capabilityId),
    compatibilityStatus: 'compatible',
    ...headOverrides,
  }
  const version: DesignVersion = {
    schemaVersion: 1,
    scopeKey: SCOPE_KEY,
    designId,
    version: 1,
    parentVersion: null,
    intent: 'create',
    createdAt: now,
    contentDigest: digest,
    source: SOURCE,
    verificationBasis: BASIS,
    content,
    ...verOverrides,
  }
  return { head, version }
}

const baseStep = (overrides: Partial<TrialCompiledStep>): TrialCompiledStep => ({
  index: 0,
  stepId: 'st_1',
  capabilityId: 'data.filter-records',
  capabilityVersion: 1,
  title: '测试步骤',
  mode: 'pure-local',
  dependsOn: [],
  bindings: {},
  requiresHumanConfirm: false,
  ...overrides,
})

describe('Phase 14.8 deep CR edge-case & branch coverage', () => {
  it('covers sandbox-protocol validation thoroughly (T17)', () => {
    const exp = { channelNonce: 'n1', runId: 'r1', lastSeq: 1, expectedStepId: 's1' }
    expect(validateSandboxToHostMessage(null, exp).ok).toBe(false)
    expect(validateSandboxToHostMessage('bad', exp).ok).toBe(false)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(validateSandboxToHostMessage(circular, exp).ok).toBe(false)
    expect(
      validateSandboxToHostMessage(
        { protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'sandbox:fatal', channelNonce: 'n1', runId: 'r1', seq: 2, errorCode: 'E', errorMessage: 'x'.repeat(TRIAL_LIMITS.maxProtocolMessageBytes + 10) },
        exp,
      ).ok,
    ).toBe(false)
    expect(validateSandboxToHostMessage({ protocolVersion: 99, channelNonce: 'n1', runId: 'r1', seq: 2 }, exp).ok).toBe(false)
    expect(validateSandboxToHostMessage({ protocolVersion: TRIAL_PROTOCOL_VERSION, channelNonce: 'n1', runId: 'bad', seq: 2 }, exp).ok).toBe(false)
    expect(validateSandboxToHostMessage({ protocolVersion: TRIAL_PROTOCOL_VERSION, channelNonce: 'n1', runId: 'r1', seq: 1 }, exp).ok).toBe(false)
    expect(validateSandboxToHostMessage({ protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'unknown', channelNonce: 'n1', runId: 'r1', seq: 2 }, exp).ok).toBe(false)
    expect(
      validateSandboxToHostMessage(
        { protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'sandbox:fatal', channelNonce: 'n1', runId: 'r1', seq: 2, errorCode: 'FATAL', errorMessage: 'boom' },
        exp,
      ).ok,
    ).toBe(true)
    expect(
      validateSandboxToHostMessage(
        { protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'sandbox:step-result', channelNonce: 'n1', runId: 'r1', seq: 2, status: 'succeeded', durationMs: 1 },
        exp,
      ).ok,
    ).toBe(false)
    expect(
      validateSandboxToHostMessage(
        { protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'sandbox:step-result', channelNonce: 'n1', runId: 'r1', seq: 2, stepId: 'wrong', status: 'succeeded', durationMs: 1 },
        exp,
      ).ok,
    ).toBe(false)
    expect(
      validateSandboxToHostMessage(
        { protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'sandbox:step-result', channelNonce: 'n1', runId: 'r1', seq: 2, stepId: 's1', status: 'weird', durationMs: 1 },
        exp,
      ).ok,
    ).toBe(false)
    expect(
      validateSandboxToHostMessage(
        { protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'sandbox:step-result', channelNonce: 'n1', runId: 'r1', seq: 2, stepId: 's1', status: 'succeeded', durationMs: 5, output: { records: [], total: 0 }, simulation: true, probeReport: { opaqueOrigin: true } },
        exp,
      ).ok,
    ).toBe(true)

    // Host -> Sandbox validation
    expect(validateHostToSandboxMessage(null, 'n1', 'r1').ok).toBe(false)
    expect(validateHostToSandboxMessage(circular, 'n1', 'r1').ok).toBe(false)
    expect(validateHostToSandboxMessage({ protocolVersion: 99 }, 'n1', 'r1').ok).toBe(false)
    expect(validateHostToSandboxMessage({ protocolVersion: TRIAL_PROTOCOL_VERSION, channelNonce: 'x', runId: 'r1', seq: 1 }, 'n1', 'r1').ok).toBe(false)
    expect(validateHostToSandboxMessage({ protocolVersion: TRIAL_PROTOCOL_VERSION, channelNonce: 'n1', runId: 'r1', seq: 0 }, 'n1', 'r1').ok).toBe(false)
    expect(validateHostToSandboxMessage({ protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'weird', channelNonce: 'n1', runId: 'r1', seq: 1 }, 'n1', 'r1').ok).toBe(false)
    expect(validateHostToSandboxMessage({ protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'trial:exec-step', channelNonce: 'n1', runId: 'r1', seq: 1, stepId: 123 }, 'n1', 'r1').ok).toBe(false)
    expect(
      validateHostToSandboxMessage(
        {
          protocolVersion: TRIAL_PROTOCOL_VERSION,
          type: 'trial:exec-step',
          channelNonce: 'n1',
          runId: 'r1',
          seq: 1,
          stepId: 's1',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          mode: 'pure-local',
          params: { rawText: 'a\n1' },
          fixtureId: 'fx',
          testHookMode: 'escape-probe',
        },
        'n1',
        'r1',
      ).ok,
    ).toBe(true)

    expect(sanitizeTrialErrorMessage(12345)).toBe('12345')
    expect(sanitizeTrialErrorMessage(new Error('Bearer abcdef\ncookie=xyz'))).toContain('[redacted]')
    expect(sanitizeTrialErrorMessage('a'.repeat(300)).endsWith('…')).toBe(true)
  })

  it('covers resolver dangerous keys, getters, non-plain objects, and output contracts (T11-T13)', () => {
    const withGetter: Record<string, unknown> = {}
    Object.defineProperty(withGetter, 'rawText', { get: () => 'x', enumerable: true })
    expect(
      resolveTrialStepParams(
        baseStep({
          capabilityId: 'file.parse-table',
          bindings: { rawText: { source: 'input', inputId: 'i1', name: 'rawText' } },
        }),
        withGetter,
        new Map(),
        new Set(),
      ).ok,
    ).toBe(false)

    expect(
      resolveTrialStepParams(
        baseStep({
          capabilityId: 'file.parse-table',
          bindings: { rawText: { source: 'input', inputId: 'i1', name: 'rawText' } },
        }),
        { rawText: new Date() },
        new Map(),
        new Set(),
      ).ok,
    ).toBe(false)

    expect(
      resolveTrialStepParams(
        baseStep({
          bindings: { unknownKey: { source: 'const', value: 1 } },
        }),
        {},
        new Map(),
        new Set(),
      ).ok,
    ).toBe(false)

    expect(
      resolveTrialStepParams(
        baseStep({
          bindings: { records: { source: 'step', stepId: 'st_1', path: 'records' } },
        }),
        {},
        new Map(),
        new Set(),
      ).ok,
    ).toBe(false)

    expect(
      resolveTrialStepParams(
        baseStep({
          bindings: { records: { source: 'step', stepId: 'st_prev', path: '__proto__' } },
        }),
        {},
        new Map([['st_prev', { records: [] }]]),
        new Set(['st_prev']),
      ).ok,
    ).toBe(false)

    expect(
      resolveTrialStepParams(
        baseStep({
          bindings: { records: { source: 'step', stepId: 'st_prev', path: 'missing' } },
        }),
        {},
        new Map([['st_prev', { records: [] }]]),
        new Set(['st_prev']),
      ).ok,
    ).toBe(false)

    // Output contract errors across all modes
    expect(validateTrialStepOutput(baseStep({}), 'not-obj').ok).toBe(false)
    expect(validateTrialStepOutput(baseStep({ capabilityId: 'file.parse-table' }), { records: 'nope', total: -1 }).ok).toBe(false)
    expect(validateTrialStepOutput(baseStep({ capabilityId: 'data.deduplicate-records' }), { records: [], removedCount: 1.5 }).ok).toBe(false)
    expect(validateTrialStepOutput(baseStep({ capabilityId: 'easy.query-records' }), { records: [], total: 0 }).ok).toBe(true)
    expect(
      validateTrialStepOutput(baseStep({ capabilityId: 'excel.export-sheet' }), { kind: 'real-xlsx', bytesGenerated: 100, downloaded: true, rowCount: 0, columnCount: 0 }).ok,
    ).toBe(false)
    expect(validateTrialStepOutput(baseStep({ capabilityId: 'manual.confirm' }), { confirmed: 'yes' }).ok).toBe(false)
  })

  it('covers compiler schema/source/basis/fixture checks and trace/limits helpers', () => {
    const content: DesignContentV1 = {
      title: '完整边界',
      inputs: [],
      steps: [
        {
          stepId: 'st_q',
          capabilityId: 'easy.query-records',
          capabilityVersion: 1,
          title: '模拟查询',
          bindings: { customer: { source: 'const', value: '甲' } },
        },
        {
          stepId: 'st_x',
          capabilityId: 'excel.export-sheet',
          capabilityVersion: 1,
          title: '预览Excel',
          bindings: { records: { source: 'step', stepId: 'st_q', path: 'records' } },
        },
      ],
    }
    expect(compileDesignVersionToTrialPlan(makeHV(content, {}, { schemaVersion: 99 as never })).runnable).toBe(false)
    expect(
      compileDesignVersionToTrialPlan(makeHV(content, {}, { source: { ...SOURCE, extra: 'bad' } as never })).runnable,
    ).toBe(false)
    expect(
      compileDesignVersionToTrialPlan(makeHV(content, {}, { verificationBasis: { ...BASIS, extra: 'bad' } as never })).runnable,
    ).toBe(false)
    expect(
      compileDesignVersionToTrialPlan(makeHV({ title: '空步骤', inputs: [], steps: [] })).runnable,
    ).toBe(false)

    const validPlan = compileDesignVersionToTrialPlan(makeHV(content))
    expect(validPlan.runnable).toBe(true)
    expect(validPlan.planDigest.startsWith('tpd_')).toBe(true)
    expect(validPlan.hasFixtureSteps).toBe(true)
    expect(validPlan.hasArtifactPreview).toBe(true)
    expect(validPlan.steps[1]?.dependsOn).toEqual(['st_q'])

    // Missing fixture returns TRIAL_FIXTURE_MISSING
    const badFx = executeTrialStepPure({
      capabilityId: 'easy.query-records',
      capabilityVersion: 1,
      mode: 'fixture',
      fixtureId: 'non-existent-fixture',
      params: {},
    })
    expect(badFx.ok).toBe(false)
    if (!badFx.ok) expect(badFx.code).toBe('TRIAL_FIXTURE_MISSING')

    // Trace & limits
    expect(utf8ByteLength('中😀a')).toBe(8)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(checkValueBudget(circular)?.code).toBe('TRIAL_UNSUPPORTED_VALUE')
    expect(checkValueBudget(Number.POSITIVE_INFINITY)?.code).toBe('TRIAL_UNSUPPORTED_VALUE')
    expect(checkValueBudget(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i])))?.code).toBe('TRIAL_FIELDS_EXCEEDED')

    const bigOut = buildOutputPreview({ records: Array.from({ length: 10 }, (_, i) => ({ id: i })), matchedCount: 10 })
    expect(bigOut.truncated).toBe(true)
    expect(bigOut.summary).toContain('筛选命中 10 条')
    expect(buildOutputPreview({ kind: 'xlsx-preview', rowCount: 3, columnCount: 2 }).summary).toContain('3 行 × 2 列')
    expect(buildOutputPreview({ confirmed: true }).summary).toContain('已通过')

    const traces = createInitialTraces(validPlan)
    const simSum = buildTrialRunSummary({
      runId: 'tr_sim',
      plan: validPlan,
      status: 'succeeded',
      startedAt: null,
      finishedAt: null,
      durationMs: 1,
      steps: traces.map(t => ({ ...t, status: 'succeeded' })),
      artifactPreviews: [],
      diagnostics: [],
    })
    expect(classifyTrialConclusion(simSum)).toBe('passed_with_simulation')
    expect(classifyTrialConclusion({ ...simSum, status: 'cancelled' })).toBe('cancelled')
    expect(classifyTrialConclusion({ ...simSum, status: 'timed_out' })).toBe('timed_out')
    expect(classifyTrialConclusion({ ...simSum, status: 'revoked' })).toBe('revoked')
    expect(classifyTrialConclusion({ ...simSum, status: 'rejected' })).toBe('blocked')
    expect(classifyTrialConclusion({ ...simSum, status: 'failed' })).toBe('failed')
  })

  it('T14: runner rejects oversized sandbox output instead of silently truncating', async () => {
    const { head, version } = makeHV({
      title: '超大输出拒收',
      inputs: [{ inputId: 'in_csv', name: 'rawCsv', label: 'CSV', type: 'string', required: true }],
      steps: [
        {
          stepId: 'st_p',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析',
          bindings: { rawText: { source: 'input', inputId: 'in_csv', name: 'rawCsv' } },
        },
      ],
    })
    const plan = compileDesignVersionToTrialPlan({ head, version })
    expect(plan.runnable).toBe(true)

    const handle = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'a\n1' },
      isScopeStillValid: () => true,
      createTransport: ({ runId, channelNonce }) => ({
        ready: async () => undefined,
        executeStep: async req => ({
          protocolVersion: TRIAL_PROTOCOL_VERSION,
          type: 'sandbox:step-result',
          channelNonce,
          runId,
          seq: 1,
          stepId: req.stepId,
          status: 'succeeded',
          durationMs: 1,
          output: { records: [{ huge: 'x'.repeat(TRIAL_LIMITS.maxStringBytes + 10) }], total: 1 },
        }),
        cancel: () => undefined,
        destroy: () => undefined,
        isDestroyed: () => false,
      }),
    })
    const summary = await handle.done
    expect(summary.status).toBe('failed')
    expect(summary.steps[0]?.errorCode).toBe('TRIAL_OUTPUT_BUDGET_EXCEEDED')
  })

  it('covers compiler structural guard branches and pure-ops edge cases', () => {
    const baseInput = (idx: number) => ({
      inputId: `in_${idx}`,
      name: `field_${idx}`,
      label: `字段${idx}`,
      type: 'string' as const,
      required: false,
    })

    // >32 inputs
    const tooManyInputs = makeHV({
      title: '超多输入',
      inputs: Array.from({ length: TRIAL_LIMITS.maxInputs + 1 }, (_, i) => baseInput(i)),
      steps: [
        {
          stepId: 'st_1',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析',
          bindings: { rawText: { source: 'const', value: 'a\n1' } },
        },
      ],
    })
    expect(compileDesignVersionToTrialPlan(tooManyInputs).runnable).toBe(false)

    // >32 steps
    const tooManySteps = makeHV({
      title: '超多步骤',
      inputs: [],
      steps: Array.from({ length: TRIAL_LIMITS.maxSteps + 1 }, (_, i) => ({
        stepId: `st_${i}`,
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: `解析${i}`,
        bindings: { rawText: { source: 'const', value: 'a\n1' } },
      })),
    })
    expect(compileDesignVersionToTrialPlan(tooManySteps).runnable).toBe(false)

    // duplicate stepId
    const dupStepId = makeHV({
      title: '重复步骤',
      inputs: [],
      steps: [
        {
          stepId: 'st_dup',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析1',
          bindings: { rawText: { source: 'const', value: 'a\n1' } },
        },
        {
          stepId: 'st_dup',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析2',
          bindings: { rawText: { source: 'const', value: 'b\n2' } },
        },
      ],
    })
    expect(compileDesignVersionToTrialPlan(dupStepId).runnable).toBe(false)

    // forward reference
    const forwardRef = makeHV({
      title: '前向引用',
      inputs: [],
      steps: [
        {
          stepId: 'st_first',
          capabilityId: 'data.filter-records',
          capabilityVersion: 1,
          title: '筛选',
          bindings: { records: { source: 'step', stepId: 'st_later', path: 'records' } },
        },
        {
          stepId: 'st_later',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析',
          bindings: { rawText: { source: 'const', value: 'a\n1' } },
        },
      ],
    })
    expect(compileDesignVersionToTrialPlan(forwardRef).runnable).toBe(false)

    // dangerous param key
    const dangerousParam = makeHV({
      title: '危险参数键',
      inputs: [],
      steps: [
        {
          stepId: 'st_d',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析',
          bindings: Object.fromEntries([
            ['rawText', { source: 'const', value: 'a\n1' }],
            ['__proto__', { source: 'const', value: 'bad' }],
          ]) as never,
        },
      ],
    })
    expect(compileDesignVersionToTrialPlan(dangerousParam).runnable).toBe(false)

    // pure-ops edge cases: number, boolean, null, undefined, object, empty rawText, non-record rows
    expect(parseTablePure('')).toEqual({ records: [], total: 0 })
    expect(parseTablePure('   \n  \r\n ')).toEqual({ records: [], total: 0 })
    expect(parseTablePure(null)).toEqual({ records: [], total: 0 })
    expect(parseTablePure(undefined)).toEqual({ records: [], total: 0 })
    expect(parseTablePure(123)).toEqual({ records: [], total: 0 })
    expect(parseTablePure(true)).toEqual({ records: [], total: 0 })
    expect(parseTablePure({ a: 1 })).toEqual({ records: [], total: 0 })
    expect(parseTablePure('colA\tcolB\n1\t2\n3')).toEqual({
      records: [
        { colA: '1', colB: '2' },
        { colA: '3', colB: '' },
      ],
      total: 2,
    })

    expect(
      filterRecordsPure({
        records: 'not-array',
        field: 'status',
      }),
    ).toEqual({ records: [], matchedCount: 0 })
    expect(
      filterRecordsPure({
        records: [null, 'str', 42, { status: 'ok' }, { status: 'skip' }, { status: '' }, { status: null }],
        field: 'status',
        equals: 'ok',
      }),
    ).toEqual({ records: [{ status: 'ok' }], matchedCount: 1 })
    expect(
      filterRecordsPure({
        records: [{ status: 1 }, { status: false }, { status: null }, { status: undefined }, { status: '   ' }],
      }),
    ).toEqual({ records: [{ status: 1 }, { status: false }], matchedCount: 2 })

    expect(
      deduplicateRecordsPure({
        records: 'not-array',
        keyField: 'caseVolume',
      }),
    ).toEqual({ records: [], removedCount: 0 })
    expect(
      deduplicateRecordsPure({
        records: [
          null,
          'bad',
          { caseVolume: '' },
          { caseVolume: 'CV-1' },
          { caseVolume: 'CV-1' },
          { caseVolume: 'CV-2' },
        ],
      }),
    ).toEqual({
      records: [{ caseVolume: 'CV-1' }, { caseVolume: 'CV-2' }],
      removedCount: 4,
    })
  })
})
