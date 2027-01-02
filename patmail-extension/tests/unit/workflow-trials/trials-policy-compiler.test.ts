// Phase 14.8 Batch B comprehensive tests:
// Covers T02, T03, T05, T07, T08, T09, T10 (default unconfirmed), T11, T12, T13, T14, T23.

import { describe, expect, it } from 'vitest'
import { compileWorkflowDefinition } from '../../../src/workflow/capabilities/compiler'
import { runCompiledWorkflowPlan } from '../../../src/workflow/capabilities/runtime'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import type { DesignContentV1, DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import { compileDesignVersionToTrialPlan, computeTrialPlanDigest } from '../../../src/workflow/trials/compiler'
import {
  buildSyntheticCsvLarge,
  checkTrialInputPrivacyWarnings,
  computeTrialInputDigest,
  getTrialFixtureById,
  SYNTHETIC_CSV_BASIC_VALUE,
  SYNTHETIC_CSV_MISSING_STATUS_VALUE,
} from '../../../src/workflow/trials/fixtures'
import { checkValueBudget, TRIAL_LIMITS } from '../../../src/workflow/trials/limits'
import { evaluateTrialCapability, getTrialPolicySnapshot } from '../../../src/workflow/trials/policy'
import { resolveTrialStepParams, validateTrialStepOutput } from '../../../src/workflow/trials/resolver'
import { executeTrialStepPure, parseTableTrialPure } from '../../../src/workflow/trials/sandbox-engine'
import {
  sanitizeTrialErrorMessage,
  validateHostToSandboxMessage,
  validateSandboxToHostMessage,
} from '../../../src/workflow/trials/sandbox-protocol'
import { buildTrialRunSummary, classifyTrialConclusion, createInitialTraces } from '../../../src/workflow/trials/trace'
import { TRIAL_PROTOCOL_VERSION } from '../../../src/workflow/trials/contracts'

const AUTH_CATALOG = getAuthoritativeDesignCatalog()
const SCOPE_KEY = 'kd-scope:v1:https%3A%2F%2Feasy.example.test:default:op-a'
const SOURCE = {
  graphContentId: 'g-148',
  catalogSignature: AUTH_CATALOG.registrySignature,
  rulesVersion: AUTH_CATALOG.rulesVersion,
}
const BASIS = { verifiedAt: '2027-01-02T12:00:00.000Z', ...SOURCE }

function makeHeadAndVersion(content: DesignContentV1, overrides?: { head?: Partial<DesignHead>; version?: Partial<DesignVersion> }) {
  const digest = computeDesignContentDigest(content)
  const now = '2027-01-02T12:00:00.000Z'
  const designId = 'kd_trial_test_0001'
  const head: DesignHead = {
    kind: 'ocean-design',
    schemaVersion: 1,
    scopeKey: SCOPE_KEY,
    designId,
    lifecycle: 'active',
    createdAt: now,
    updatedAt: now,
    title: content.title,
    description: content.description ?? '',
    headVersion: 1,
    revision: 1,
    contentDigest: digest,
    stepCount: content.steps.length,
    inputCount: content.inputs.length,
    capabilityIds: content.steps.map(s => s.capabilityId),
    compatibilityStatus: 'compatible',
    ...overrides?.head,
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
    ...overrides?.version,
  }
  return { head, version }
}

function makeThreeStepContent(): DesignContentV1 {
  return {
    title: '三步清洗试运行',
    inputs: [{ inputId: 'in_csv', name: 'rawCsv', label: '合成表格', type: 'string', required: true }],
    steps: [
      {
        stepId: 'st_parse',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析表格',
        bindings: { rawText: { source: 'input', inputId: 'in_csv', name: 'rawCsv' } },
        declaredOutputItemFields: { records: ['status', 'caseVolume'] },
      },
      {
        stepId: 'st_filter',
        capabilityId: 'data.filter-records',
        capabilityVersion: 1,
        title: '筛选状态',
        bindings: {
          records: { source: 'step', stepId: 'st_parse', path: 'records' },
          field: { source: 'const', value: 'status' },
          equals: { source: 'const', value: 'active' },
        },
        declaredOutputItemFields: { records: ['caseVolume'] },
      },
      {
        stepId: 'st_dedupe',
        capabilityId: 'data.deduplicate-records',
        capabilityVersion: 1,
        title: '按文号去重',
        bindings: {
          records: { source: 'step', stepId: 'st_filter', path: 'records' },
          keyField: { source: 'const', value: 'caseVolume' },
        },
      },
    ],
  }
}

describe('Phase 14.8 Batch B: TrialPolicy, compiler, fixtures, resolver, and pure engine', () => {
  it('T02 & T03: compiles valid 3-step design and produces deterministic results across runs', () => {
    const { head, version } = makeHeadAndVersion(makeThreeStepContent())
    const plan = compileDesignVersionToTrialPlan({ head, version })
    expect(plan.runnable, JSON.stringify(plan.diagnostics)).toBe(true)
    expect(plan.kind).toBe('ocean-trial-plan')
    expect(plan.executionAllowed).toBe(false)
    expect(plan.trialOnly).toBe(true)
    expect(plan.steps).toHaveLength(3)
    expect(computeTrialPlanDigest(plan)).toBe(computeTrialPlanDigest(compileDesignVersionToTrialPlan({ head, version })))

    const runOnce = () => {
      const outputs = new Map<string, unknown>()
      const done = new Set<string>()
      for (const step of plan.steps) {
        const resolved = resolveTrialStepParams(step, { rawCsv: SYNTHETIC_CSV_BASIC_VALUE }, outputs, done)
        expect(resolved.ok).toBe(true)
        if (!resolved.ok) throw new Error(resolved.message)
        const exec = executeTrialStepPure({
          capabilityId: step.capabilityId,
          capabilityVersion: step.capabilityVersion,
          mode: step.mode,
          params: resolved.params,
        })
        expect(exec.ok).toBe(true)
        if (!exec.ok) throw new Error(exec.message)
        expect(validateTrialStepOutput(step, exec.value).ok).toBe(true)
        outputs.set(step.stepId, exec.value)
        done.add(step.stepId)
      }
      return outputs.get('st_dedupe')
    }

    const r1 = runOnce()
    const r2 = runOnce()
    expect(r1).toEqual(r2)
    expect(r1).toEqual({
      records: [
        { caseVolume: 'PM-DEMO-001', customerName: '示例客户甲', status: 'active' },
        { caseVolume: 'PM-DEMO-003', customerName: '示例客户丙', status: 'active' },
      ],
      removedCount: 1,
    })
  })

  it('T05: blocks temp drafts, archived heads, stale versions, and digest mismatches', () => {
    const content = makeThreeStepContent()
    expect(
      compileDesignVersionToTrialPlan(
        makeHeadAndVersion(content, { head: { designId: 'ko-temp-abc' }, version: { designId: 'ko-temp-abc' } }),
      ).runnable,
    ).toBe(false)
    expect(
      compileDesignVersionToTrialPlan(makeHeadAndVersion(content, { head: { lifecycle: 'archived' } })).runnable,
    ).toBe(false)
    expect(
      compileDesignVersionToTrialPlan(makeHeadAndVersion(content, { head: { headVersion: 2 } })).runnable,
    ).toBe(false)
    expect(
      compileDesignVersionToTrialPlan(makeHeadAndVersion(content, { head: { contentDigest: 'sha256_dead' } })).runnable,
    ).toBe(false)
  })

  it('T07: default-deny policy rejects unknown capabilities, version mismatches, and disabled caps', () => {
    const policy = getTrialPolicySnapshot()
    expect(policy.defaultDecision).toBe('deny')
    expect(evaluateTrialCapability('unknown.cap', 1).allowed).toBe(false)
    expect(evaluateTrialCapability('file.parse-table', 99).allowed).toBe(false)
    expect(evaluateTrialCapability('file.extract-wenhao', 1).allowed).toBe(false)
    expect(evaluateTrialCapability('proposal.parse-geely', 1).allowed).toBe(false)
    expect(
      executeTrialStepPure({
        capabilityId: 'file.extract-wenhao',
        capabilityVersion: 1,
        mode: 'pure-local',
        params: { records: [] },
      }).ok,
    ).toBe(false)
    expect(
      executeTrialStepPure({
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        mode: 'fixture',
        params: { rawText: 'a\n1' },
      }).ok,
    ).toBe(false)
  })

  it('T08: easy.query-records uses offline synthetic fixture only', () => {
    const res = executeTrialStepPure({
      capabilityId: 'easy.query-records',
      capabilityVersion: 1,
      mode: 'fixture',
      fixtureId: 'synthetic-easy-records-v1',
      params: { customer: '甲' },
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.simulation).toBe(true)
      const val = res.value as { total: number; simulation: boolean }
      expect(val.total).toBe(2)
      expect(val.simulation).toBe(true)
    }
  })

  it('T09: excel.export-sheet returns preview counts only (0 bytes, not downloaded)', () => {
    const res = executeTrialStepPure({
      capabilityId: 'excel.export-sheet',
      capabilityVersion: 1,
      mode: 'artifact-preview',
      params: {
        records: [{ caseVolume: 'PM-1', status: 'active' }],
        filename: 'preview.xlsx',
        sheetName: '测试',
      },
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.artifactPreview?.kind).toBe('xlsx-preview')
      expect(res.artifactPreview?.bytesGenerated).toBe(0)
      expect(res.artifactPreview?.downloaded).toBe(false)
      expect(res.artifactPreview?.rowCount).toBe(1)
      expect(res.artifactPreview?.columnCount).toBe(2)
    }

    // Consuming preview artifactId in downstream step is blocked by compiler
    const content: DesignContentV1 = {
      title: 'Excel预览引用阻断',
      inputs: [{ inputId: 'in_csv', name: 'rawCsv', label: 'CSV', type: 'string', required: true }],
      steps: [
        {
          stepId: 'st_p',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析',
          bindings: { rawText: { source: 'input', inputId: 'in_csv', name: 'rawCsv' } },
        },
        {
          stepId: 'st_x',
          capabilityId: 'excel.export-sheet',
          capabilityVersion: 1,
          title: '预览Excel',
          bindings: { records: { source: 'step', stepId: 'st_p', path: 'records' } },
        },
        {
          stepId: 'st_f',
          capabilityId: 'data.filter-records',
          capabilityVersion: 1,
          title: '错误消费artifactId',
          bindings: {
            records: { source: 'step', stepId: 'st_x', path: 'artifactId' },
            field: { source: 'const', value: 'status' },
          },
        },
      ],
    }
    const plan = compileDesignVersionToTrialPlan(makeHeadAndVersion(content))
    expect(plan.runnable).toBe(false)
    expect(
      plan.diagnostics.some(
        d => d.code === 'TRIAL_PREVIEW_ARTIFACT_CONSUMED' || d.code === 'TYPE_MISMATCH',
      ),
      JSON.stringify(plan.diagnostics),
    ).toBe(true)
  })

  it('T10: manual.confirm NEVER defaults confirmed=true and refuses auto-execution in sandbox', () => {
    const resolved = resolveTrialStepParams(
      {
        index: 0,
        stepId: 'st_mc',
        capabilityId: 'manual.confirm',
        capabilityVersion: 1,
        title: '人工确认',
        mode: 'manual-pause',
        dependsOn: [],
        bindings: { confirmed: { source: 'const', value: true } },
        requiresHumanConfirm: true,
      },
      {},
      new Map(),
      new Set(),
    )
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.params.confirmed).toBe(false)
    }
    const exec = executeTrialStepPure({
      capabilityId: 'manual.confirm',
      capabilityVersion: 1,
      mode: 'manual-pause',
      params: { confirmed: true },
    })
    expect(exec.ok).toBe(false)
  })

  it('T11 & T12: distinguishes 0/false/empty string from missing and catches missing output field contract', () => {
    const filterStep = {
      index: 0,
      stepId: 'st_f',
      capabilityId: 'data.filter-records',
      capabilityVersion: 1,
      title: '筛选',
      mode: 'pure-local' as const,
      dependsOn: [] as const,
      bindings: {
        records: { source: 'const' as const, value: [] },
        field: { source: 'const' as const, value: 'status' },
        equals: { source: 'input' as const, inputId: 'in_eq', name: 'eq' },
      },
      requiresHumanConfirm: false,
    }
    expect(resolveTrialStepParams(filterStep, { eq: '' }, new Map(), new Set()).ok).toBe(true)
    expect(resolveTrialStepParams(filterStep, { eq: 0 }, new Map(), new Set()).ok).toBe(true)
    expect(resolveTrialStepParams(filterStep, { eq: false }, new Map(), new Set()).ok).toBe(true)
    expect(resolveTrialStepParams(filterStep, {}, new Map(), new Set()).ok).toBe(false)

    // Missing status field in actual parsed records
    const parsed = parseTableTrialPure(SYNTHETIC_CSV_MISSING_STATUS_VALUE)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      const check = validateTrialStepOutput(
        {
          index: 0,
          stepId: 'st_p',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析B',
          mode: 'pure-local',
          dependsOn: [],
          bindings: {},
          requiresHumanConfirm: false,
        },
        parsed.value,
        ['status'],
      )
      expect(check.ok).toBe(false)
      expect(check.diagnostics[0]?.field).toBe('records.status')
    }
  })

  it('T13: rejects dangerous headers, duplicate headers, self/forward references, and __proto__', () => {
    expect(parseTableTrialPure('__proto__,name\na,b').ok).toBe(false)
    expect(parseTableTrialPure('name,name\na,b').ok).toBe(false)

    const content: DesignContentV1 = {
      title: '危险引用',
      inputs: [],
      steps: [
        {
          stepId: 'st_a',
          capabilityId: 'data.filter-records',
          capabilityVersion: 1,
          title: '自引用',
          bindings: {
            records: { source: 'step', stepId: 'st_a', path: 'records' },
            field: { source: 'const', value: 'status' },
          },
        },
      ],
    }
    expect(compileDesignVersionToTrialPlan(makeHeadAndVersion(content)).runnable).toBe(false)
  })

  it('T14: enforces exact row, byte, string, depth, and protocol size limits', () => {
    expect(parseTableTrialPure(buildSyntheticCsvLarge(1000)).ok).toBe(true)
    const tooManyRows = ['a,b', ...Array.from({ length: 1001 }, (_, i) => `${i},v`)].join('\n')
    expect(parseTableTrialPure(tooManyRows).ok).toBe(false)

    expect(checkValueBudget('x'.repeat(TRIAL_LIMITS.maxStringBytes))).toBeNull()
    expect(checkValueBudget('x'.repeat(TRIAL_LIMITS.maxStringBytes + 1))?.code).toBe('TRIAL_STRING_TOO_LONG')
    expect(checkValueBudget(Array.from({ length: TRIAL_LIMITS.maxRows + 1 }, () => 1))?.code).toBe('TRIAL_ROWS_EXCEEDED')

    let deep: unknown = 'leaf'
    for (let i = 0; i < TRIAL_LIMITS.maxDepth + 2; i += 1) deep = { child: deep }
    expect(checkValueBudget(deep)?.code).toBe('TRIAL_DEPTH_EXCEEDED')
    expect(checkValueBudget(JSON.parse('{"__proto__":{"x":1}}'))?.code).toBe('TRIAL_UNSUPPORTED_VALUE')
  })

  it('validates fixtures, digest determinism, privacy warnings, protocol & trace helpers', () => {
    expect(getTrialFixtureById('synthetic-csv-basic-v1')?.synthetic).toBe(true)
    expect(computeTrialInputDigest({ a: 1, b: 2 })).toBe(computeTrialInputDigest({ b: 2, a: 1 }))
    expect(checkTrialInputPrivacyWarnings({ note: 'Bearer secret-token-12345' }).length).toBeGreaterThan(0)
    expect(sanitizeTrialErrorMessage('Error at https://secret.example.test/api?k=1\nstack')).toContain('[redacted-url]')

    const badNonce = validateSandboxToHostMessage(
      { protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'sandbox:ready', channelNonce: 'wrong', runId: 'r1', seq: 1 },
      { channelNonce: 'n1', runId: 'r1', lastSeq: 0 },
    )
    expect(badNonce.ok).toBe(false)
    const late = validateSandboxToHostMessage(
      { protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'sandbox:ready', channelNonce: 'n1', runId: 'r1', seq: 2 },
      { channelNonce: 'n1', runId: 'r1', lastSeq: 1, terminal: true },
    )
    expect(late.ok).toBe(false)
    expect(
      validateHostToSandboxMessage(
        { protocolVersion: TRIAL_PROTOCOL_VERSION, type: 'trial:cancel', channelNonce: 'n1', runId: 'r1', seq: 1 },
        'n1',
        'r1',
      ).ok,
    ).toBe(true)

    const plan = compileDesignVersionToTrialPlan(makeHeadAndVersion(makeThreeStepContent()))
    const traces = createInitialTraces(plan)
    const summary = buildTrialRunSummary({
      runId: 'tr_1',
      plan,
      status: 'succeeded',
      startedAt: '2027-01-02T12:00:00.000Z',
      finishedAt: '2027-01-02T12:00:00.010Z',
      durationMs: 10,
      steps: traces.map(t => ({ ...t, status: 'succeeded' })),
      artifactPreviews: [],
      diagnostics: [],
    })
    expect(classifyTrialConclusion(summary)).toBe('all_pure_passed')
  })

  it('T23: legacy compiler & runtime reject TrialPlan / kd_* / ko-temp-*', async () => {
    const { head, version } = makeHeadAndVersion(makeThreeStepContent())
    const trialPlan = compileDesignVersionToTrialPlan({ head, version })
    const blockedRun = await runCompiledWorkflowPlan(trialPlan as never)
    expect(blockedRun.ok).toBe(false)
    expect(blockedRun.error).toContain('禁止进入业务执行器')

    const compiled = compileWorkflowDefinition({
      id: 'kd_should_block',
      label: '设计阻断',
      steps: [],
      inputs: [],
      variables: [],
      system: false,
    } as never)
    expect(compiled.runnable).toBe(false)
  })
})
