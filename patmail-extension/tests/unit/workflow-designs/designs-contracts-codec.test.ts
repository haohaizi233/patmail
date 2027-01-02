// Phase 14.7 unit tests for contracts, codec, validation, security/PII/size limits,
// compiler/runtime non-executable guards, and legacy catalog probe isolation (T02, T05, T07, T08, T17, T21, T22).

import { describe, expect, it, vi } from 'vitest'
import {
  canonicalizeDesignContent,
  computeDesignContentDigest,
  decodeDesignHead,
  decodeDesignReceipt,
  decodeDesignVersion,
  measureSerializedJsonUtf8Bytes,
  sha256Hex,
} from '../../../src/workflow/designs/codec'
import {
  DESIGN_LIMITS,
  DESIGN_SCHEMA_VERSION,
  isDesignOnlyWorkflowRef,
  type DesignContentV1,
  type DesignHead,
  type DesignVersion,
} from '../../../src/workflow/designs/contracts'
import { buildTrustedDesignScope } from '../../../src/workflow/designs/scope'
import {
  evaluateStoredVersionCompatibility,
  validateDesignConstValue,
  validateDesignContent,
} from '../../../src/workflow/designs/validation'
import { compileWorkflowDefinition } from '../../../src/workflow/capabilities/compiler'
import { runCompiledWorkflowPlan } from '../../../src/workflow/capabilities/runtime'
import { normalizeWorkflowCatalog, type WorkflowDefinition } from '../../../src/workflow/catalog'
import { getCapability } from '../../../src/workflow/capabilities/registry'

function makeThreeStepContent(overrides?: Partial<DesignContentV1>): DesignContentV1 {
  return {
    title: '解析并筛选记录',
    description: '合成测试设计',
    inputs: [
      {
        inputId: 'di_raw_a',
        name: 'rawA',
        label: '输入A',
        type: 'string',
        required: true,
      },
      {
        inputId: 'di_raw_b',
        name: 'rawB',
        label: '输入B',
        type: 'string',
        required: true,
      },
    ],
    steps: [
      {
        stepId: 'ds_parse_a',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析 A',
        bindings: { rawText: { source: 'input', inputId: 'di_raw_a', name: 'rawA' } },
        provenance: { origin: 'graph', sourceStepId: 'A' },
      },
      {
        stepId: 'ds_parse_b',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析 B',
        bindings: { rawText: { source: 'input', inputId: 'di_raw_b', name: 'rawB' } },
        declaredOutputItemFields: { records: ['status', 'caseVolume'] },
        provenance: { origin: 'graph', sourceStepId: 'B' },
      },
      {
        stepId: 'ds_filter_f',
        capabilityId: 'data.filter-records',
        capabilityVersion: 1,
        title: '筛选记录',
        bindings: {
          records: { source: 'step', stepId: 'ds_parse_b', path: 'records' },
          field: { source: 'const', value: 'status' },
          equals: { source: 'const', value: 'active' },
        },
        provenance: { origin: 'graph', sourceStepId: 'F' },
      },
    ],
    ...overrides,
  }
}

describe('Phase 14.7 contracts, codec & validation', () => {
  it('sha256Hex matches standard FIPS 180-4 test vector and content digest ignores key order', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    const base = makeThreeStepContent()
    const reorderedKeys: DesignContentV1 = {
      steps: base.steps.map(s => ({
        ...s,
        bindings: Object.fromEntries(Object.entries(s.bindings).reverse()),
        ...(s.declaredOutputItemFields
          ? { declaredOutputItemFields: { records: ['caseVolume', 'status'] } }
          : {}),
      })),
      inputs: base.inputs,
      description: base.description,
      title: base.title,
    }
    expect(computeDesignContentDigest(base)).toBe(computeDesignContentDigest(reorderedKeys))
    expect(computeDesignContentDigest(base)).toMatch(/^sha256_[0-9a-f]{64}$/)
  })

  it('T02: round-trips 3-step design content preserving bindings, inputId, stepId, and declaredOutputItemFields', () => {
    const content = makeThreeStepContent()
    const validated = validateDesignContent(content)
    expect(validated.ok).toBe(true)
    expect(validated.canSave).toBe(true)
    expect(validated.canExecute).toBe(false)
    expect(validated.normalizedContent).not.toBeNull()

    const scope = buildTrustedDesignScope({
      sessionStatus: 'authenticated',
      easyOrigin: 'https://easy.example.test',
      operatorId: 'Op-A',
      connectionVersion: 1,
    })!
    const ver: DesignVersion = {
      schemaVersion: DESIGN_SCHEMA_VERSION,
      scopeKey: scope.scopeKey,
      designId: 'kd_0123456789abcdef01234567',
      version: 1,
      parentVersion: null,
      intent: 'create',
      createdAt: '2027-01-02T10:00:00.000Z',
      contentDigest: validated.contentDigest!,
      source: { graphContentId: 'g1', catalogSignature: 'sig1', rulesVersion: 'r1' },
      content: validated.normalizedContent!,
    }
    const decoded = decodeDesignVersion(JSON.parse(JSON.stringify(ver)))
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    expect(decoded.value.content.steps).toHaveLength(3)
    expect(decoded.value.content.steps[2].bindings.records).toEqual({
      source: 'step',
      stepId: 'ds_parse_b',
      path: 'records',
    })
    expect(decoded.value.content.steps[1].declaredOutputItemFields).toEqual({
      records: ['caseVolume', 'status'],
    })
    expect(canonicalizeDesignContent(decoded.value.content)).toEqual(validated.normalizedContent)
  })

  it('T05: blocks unknown capability, catalog mismatch, rules mismatch, and broken bindings (even optional)', () => {
    const base = makeThreeStepContent()
    const unknownCap = makeThreeStepContent({
      steps: [
        ...base.steps,
        {
          stepId: 'ds_unknown',
          capabilityId: 'unknown.cap',
          capabilityVersion: 1,
          title: '未知能力',
          bindings: {},
        },
      ],
    })
    expect(validateDesignContent(unknownCap).ok).toBe(false)
    expect(validateDesignContent(base, { expectedCatalogSignature: 'stale-sig' }).ok).toBe(false)
    expect(validateDesignContent(base, { expectedRulesVersion: 'outdated-rules' }).ok).toBe(false)
    expect(validateDesignContent(base, { brokenBindingCount: 1, brokenBindingMessages: ['可选参数断链'] }).ok).toBe(false)
  })

  it('T07: enforces 32 steps, 32 inputs, 64 fields, and exact 262143/262144/262145 UTF-8 byte boundary', () => {
    // 33 steps rejected
    const tooManySteps = makeThreeStepContent({
      steps: Array.from({ length: DESIGN_LIMITS.maxSteps + 1 }, (_, i) => ({
        stepId: `ds_s_${i}`,
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: `步骤 ${i}`,
        bindings: { rawText: { source: 'input' as const, inputId: 'di_raw_a', name: 'rawA' } },
      })),
    })
    expect(validateDesignContent(tooManySteps).ok).toBe(false)

    // 33 inputs rejected
    const tooManyInputs = makeThreeStepContent({
      inputs: Array.from({ length: DESIGN_LIMITS.maxInputs + 1 }, (_, i) => ({
        inputId: `di_${i}`,
        name: `in_${i}`,
        label: `输入${i}`,
        type: 'string' as const,
        required: false,
      })),
    })
    expect(validateDesignContent(tooManyInputs).ok).toBe(false)

    // Exact UTF-8 boundary check using ASCII padding around valid 3-step content
    const base = makeThreeStepContent()
    const baseWithFields = (padCount: number) => ({
      ...base,
      inputs: [
        base.inputs[0],
        {
          ...base.inputs[1],
          type: 'string' as const,
          label: 'x'.repeat(padCount),
        },
      ],
    })
    const probeSize = measureSerializedJsonUtf8Bytes(baseWithFields(10))
    expect(probeSize.ok).toBe(true)
    if (!probeSize.ok) return
    const overhead = probeSize.bytes - 10
    const padExact = DESIGN_LIMITS.maxContentBytes - overhead
    expect(measureSerializedJsonUtf8Bytes(baseWithFields(padExact - 1))).toMatchObject({ ok: true, bytes: 262143 })
    expect(measureSerializedJsonUtf8Bytes(baseWithFields(padExact))).toMatchObject({ ok: true, bytes: 262144 })
    expect(measureSerializedJsonUtf8Bytes(baseWithFields(padExact + 1))).toMatchObject({ ok: true, bytes: 262145 })
    expect(validateDesignContent(baseWithFields(padExact - 1)).blockingItems.some(i => i.code === 'DESIGN_SIZE_LIMIT_EXCEEDED')).toBe(false)
    expect(validateDesignContent(baseWithFields(padExact)).blockingItems.some(i => i.code === 'DESIGN_SIZE_LIMIT_EXCEEDED')).toBe(false)
    expect(validateDesignContent(baseWithFields(padExact + 1)).blockingItems.some(i => i.code === 'DESIGN_SIZE_LIMIT_EXCEEDED')).toBe(true)

    // Multibyte Chinese UTF-8 check (3 bytes per char): exact 262143 / 262144 / 262145 bytes
    const baseCn = makeThreeStepContent({
      inputs: [
        base.inputs[0],
        {
          ...base.inputs[1],
          type: 'string' as const,
          label: '中',
        },
      ],
    })
    const probeCn = measureSerializedJsonUtf8Bytes(baseCn)
    expect(probeCn.ok).toBe(true)
    if (!probeCn.ok) return
    const cnBaseOverhead = probeCn.bytes - 3
    const cnRemaining = DESIGN_LIMITS.maxContentBytes - cnBaseOverhead
    const cnCount = Math.floor(cnRemaining / 3)
    const asciiRemainder = cnRemaining - cnCount * 3
    const makeExactBytesContent = (delta: number) => ({
      ...base,
      inputs: [
        base.inputs[0],
        {
          ...base.inputs[1],
          type: 'string' as const,
          label: '中'.repeat(cnCount) + 'a'.repeat(asciiRemainder + delta),
        },
      ],
    })
    expect(measureSerializedJsonUtf8Bytes(makeExactBytesContent(-1))).toMatchObject({ ok: true, bytes: 262143 })
    expect(measureSerializedJsonUtf8Bytes(makeExactBytesContent(0))).toMatchObject({ ok: true, bytes: 262144 })
    expect(measureSerializedJsonUtf8Bytes(makeExactBytesContent(1))).toMatchObject({ ok: true, bytes: 262145 })
    expect(validateDesignContent(makeExactBytesContent(-1)).blockingItems.some(i => i.code === 'DESIGN_SIZE_LIMIT_EXCEEDED')).toBe(false)
    expect(validateDesignContent(makeExactBytesContent(0)).blockingItems.some(i => i.code === 'DESIGN_SIZE_LIMIT_EXCEEDED')).toBe(false)
    expect(validateDesignContent(makeExactBytesContent(1)).blockingItems.some(i => i.code === 'DESIGN_SIZE_LIMIT_EXCEEDED')).toBe(true)

    // 64 / 65 input itemFields & declaredOutputItemFields boundaries
    const makeFields = (n: number) => Array.from({ length: n }, (_, i) => `f_${i}`)
    const withInputFields = (n: number) =>
      makeThreeStepContent({
        inputs: [
          base.inputs[0],
          { inputId: 'di_arr', name: 'arr', label: '数组', type: 'array', required: false, itemFields: makeFields(n) },
        ],
      })
    expect(validateDesignContent(withInputFields(DESIGN_LIMITS.maxItemFields)).blockingItems.some(i => i.code === 'DESIGN_VALIDATION_FAILED')).toBe(false)
    expect(validateDesignContent(withInputFields(DESIGN_LIMITS.maxItemFields + 1)).ok).toBe(false)

    const withOutputFields = (n: number) =>
      makeThreeStepContent({
        steps: base.steps.map(s =>
          s.stepId === 'ds_parse_b'
            ? { ...s, declaredOutputItemFields: { records: ['status', ...makeFields(n - 1)] } }
            : s,
        ),
      })
    expect(validateDesignContent(withOutputFields(DESIGN_LIMITS.maxItemFields)).ok).toBe(true)
    expect(validateDesignContent(withOutputFields(DESIGN_LIMITS.maxItemFields + 1)).ok).toBe(false)

    // 128 / 129 bindings boundary (32 steps x 4 bindings = 128; +1 extra binding = 129)
    const maxBindingSteps = Array.from({ length: DESIGN_LIMITS.maxSteps }, (_, i) => ({
      stepId: `ds_b_${i}`,
      capabilityId: 'data.filter-records',
      capabilityVersion: 1,
      title: `筛选 ${i}`,
      bindings: {
        records: { source: 'input' as const, inputId: 'di_arr', name: 'arr' },
        field: { source: 'const' as const, value: 'status' },
        operator: { source: 'const' as const, value: 'equals' },
        equals: { source: 'const' as const, value: 'ok' },
      },
    }))
    const base128 = makeThreeStepContent({
      inputs: [{ inputId: 'di_arr', name: 'arr', label: '数组', type: 'array', required: true, itemFields: ['status'], itemFieldsComplete: true }],
      steps: maxBindingSteps,
    })
    const res128 = validateDesignContent(base128)
    expect(res128.blockingItems.some(i => i.message.includes('绑定'))).toBe(false)
    const over129 = makeThreeStepContent({
      inputs: base128.inputs,
      steps: maxBindingSteps.map((s, i) =>
        i === 0 ? { ...s, bindings: { ...s.bindings, extra: { source: 'const' as const, value: '1' } } } : s,
      ),
    })
    expect(validateDesignContent(over129).ok).toBe(false)
  })

  it('T08: rejects PII, phone numbers, CN app nos, files, circular objects, forbidden keys, and unsafe consts', () => {
    const filterCap = getCapability('data.filter-records')!
    const fieldSchema = filterCap.parameterSchema.find(p => p.key === 'field')!
    expect(validateDesignConstValue('status', fieldSchema).ok).toBe(true)
    expect(validateDesignConstValue('13812345678', fieldSchema).ok).toBe(false)
    expect(validateDesignConstValue('CN202610123456.7', fieldSchema).ok).toBe(false)
    expect(validateDesignConstValue('a@example.com', fieldSchema).ok).toBe(false)
    expect(validateDesignConstValue('C:\\Users\\secret\\a.xlsx', fieldSchema).ok).toBe(false)
    expect(validateDesignConstValue('line1\nline2', fieldSchema).ok).toBe(false)
    expect(validateDesignConstValue('Bearer secret_token_123', fieldSchema).ok).toBe(false)

    // Non-empty array/object const rejected
    const queryCap = getCapability('easy.query-records')!
    const recordsSchema = queryCap.parameterSchema.find(p => p.key === 'records')!
    expect(validateDesignConstValue([{ caseVolume: 'PA1' }], recordsSchema).ok).toBe(false)

    // File / Blob / Date rejected
    if (typeof File !== 'undefined') {
      expect(validateDesignConstValue(new File(['x'], 'a.txt'), fieldSchema).ok).toBe(false)
    }

    // Hex token containing phone-like digits must NOT false-positive (aligned with server auth.py)
    expect(validateDesignConstValue('a13812345678b', fieldSchema).ok).toBe(true)

    // Forbidden prototype key & circular reference rejected
    const poisoned: unknown = JSON.parse('{"title":"t","inputs":[],"steps":[],"__proto__":{"polluted":true}}')
    expect(validateDesignContent(poisoned).ok).toBe(false)
    const circular: Record<string, unknown> = { title: 't', inputs: [], steps: [] }
    circular.self = circular
    expect(validateDesignContent(circular).ok).toBe(false)
  })

  it('T17: flags future schemaVersion, corrupted digest, and missing capability as protected states', () => {
    const scope = buildTrustedDesignScope({
      sessionStatus: 'authenticated',
      easyOrigin: 'https://easy.example.test',
      operatorId: 'op-a',
      connectionVersion: 1,
    })!
    const headFuture = {
      kind: 'ocean-design',
      schemaVersion: 99,
      scopeKey: scope.scopeKey,
      designId: 'kd_future0001',
    } as unknown as DesignHead
    const hDec = decodeDesignHead(headFuture)
    expect(hDec.ok).toBe(false)
    if (!hDec.ok) expect(hDec.health.status).toBe('unsupported_schema')

    const content = makeThreeStepContent()
    const badVer: DesignVersion = {
      schemaVersion: 1,
      scopeKey: scope.scopeKey,
      designId: 'kd_bad0001',
      version: 1,
      parentVersion: null,
      intent: 'create',
      createdAt: '2027-01-02T10:00:00.000Z',
      contentDigest: 'sha256_' + '0'.repeat(64),
      source: { graphContentId: 'g1', catalogSignature: 's1', rulesVersion: 'r1' },
      content,
    }
    const vDec = decodeDesignVersion(badVer)
    expect(vDec.ok).toBe(false)
    if (!vDec.ok) expect(vDec.health.status).toBe('corrupted')

    const missingCapVer: DesignVersion = {
      ...badVer,
      content: makeThreeStepContent({
        steps: [
          {
            stepId: 'ds_gone',
            capabilityId: 'removed.capability',
            capabilityVersion: 1,
            title: '已下线能力',
            bindings: {},
          },
        ],
      }),
      contentDigest: computeDesignContentDigest(
        makeThreeStepContent({
          steps: [
            {
              stepId: 'ds_gone',
              capabilityId: 'removed.capability',
              capabilityVersion: 1,
              title: '已下线能力',
              bindings: {},
            },
          ],
        }),
      ),
    }
    const compat = evaluateStoredVersionCompatibility(missingCapVer)
    expect(compat.status).toBe('view_only')
    expect(compat.canEdit).toBe(false)
    expect(compat.missingCapabilities).toContain('removed.capability')
  })

  it('T21 & T22: compiler and runtime block design/temp refs while ordinary workflows still compile and run', async () => {
    const designLike: WorkflowDefinition & { kind: string; executionAllowed: boolean } = {
      id: 'kd_nonexec_1',
      label: '设计不可执行',
      summary: '',
      kind: 'ocean-design',
      executionAllowed: false,
      steps: [
        {
          id: 'extra-step-1',
          title: '解析',
          detail: '',
          params: [],
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          bindings: { rawText: { source: 'const', value: 'a,b\n1,2' } },
        },
      ],
      system: false,
    }
    expect(isDesignOnlyWorkflowRef(designLike)).toBe(true)
    const blockedPlan = compileWorkflowDefinition(designLike)
    expect(blockedPlan.runnable).toBe(false)
    expect(blockedPlan.status).toBe('restricted')

    const spyExec = vi.fn(() => ({ records: [], total: 0 }))
    const runRes = await runCompiledWorkflowPlan(
      {
        workflowId: 'kd_nonexec_1',
        runnable: true,
        status: 'valid',
        diagnostics: [],
        hasWriteSteps: false,
        steps: [
          {
            stepId: 'ds_1',
            title: '解析',
            capability: getCapability('file.parse-table')!,
            bindings: { rawText: { source: 'const', value: 'a,b\n1,2' } },
            dependsOn: [],
          },
        ],
      },
      { executors: { 'exec.file-parse-table': spyExec } },
    )
    expect(runRes.ok).toBe(false)
    expect(spyExec).not.toHaveBeenCalled()

    // Positive control: ordinary custom workflow compiles & runs cleanly
    const ordinary: WorkflowDefinition = {
      id: 'flow-ordinary-ok',
      label: '普通流程',
      summary: '',
      inputs: [{ name: 'rawText', label: '表格', type: 'string', required: true }],
      steps: [
        {
          id: 'extra-step-1',
          title: '解析',
          detail: '',
          params: [],
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          bindings: { rawText: { source: 'input', name: 'rawText' } },
        },
      ],
      system: false,
    }
    const normalized = normalizeWorkflowCatalog({ workflows: [ordinary] }).workflows[0]
    const ordinaryPlan = compileWorkflowDefinition(normalized)
    expect(ordinaryPlan.runnable).toBe(true)
    expect(ordinaryPlan.status).toBe('valid')
    const okRun = await runCompiledWorkflowPlan(ordinaryPlan, {
      runtimeInputs: { rawText: 'status\nok' },
    })
    expect(okRun.ok).toBe(true)
  })

  it('covers malformed decoders and validation edge branches', () => {
    expect(decodeDesignHead(null).ok).toBe(false)
    expect(decodeDesignHead({ kind: 'wrong' }).ok).toBe(false)
    expect(decodeDesignVersion(null).ok).toBe(false)
    expect(decodeDesignVersion({ schemaVersion: 99 }).ok).toBe(false)
    expect(decodeDesignReceipt(null).ok).toBe(false)
    expect(decodeDesignReceipt({ schemaVersion: 99 }).ok).toBe(false)
    expect(decodeDesignReceipt({ schemaVersion: 1, scopeKey: 'bad' }).ok).toBe(false)

    // Empty / control-char title & duplicate stepId/inputId/name & forward/self refs
    expect(validateDesignContent({ title: '', inputs: [], steps: [] }).ok).toBe(false)
    expect(validateDesignContent({ title: 'bad\ntitle', inputs: [], steps: [] }).ok).toBe(false)
    expect(validateDesignContent({ title: 'ok', description: 'bad\x00desc', inputs: [], steps: [] }).ok).toBe(false)

    const dupAndBadRefs = makeThreeStepContent({
      inputs: [
        { inputId: 'di_1', name: 'same', label: '1', type: 'string', required: true },
        { inputId: 'di_1', name: 'same', label: '2', type: 'string', required: true },
      ],
      steps: [
        {
          stepId: 'ds_dup',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: 'S1',
          bindings: {
            rawText: { source: 'step', stepId: 'ds_dup', path: 'records' },
          },
          declaredOutputItemFields: { records: ['__proto__'] },
        },
        {
          stepId: 'ds_dup',
          capabilityId: 'data.filter-records',
          capabilityVersion: 1,
          title: 'S2',
          bindings: {
            records: { source: 'input', inputId: 'di_missing', name: 'missing' },
          },
        },
      ],
    })
    expect(validateDesignContent(dupAndBadRefs).ok).toBe(false)

    // Version mismatch triggers view_only compatibility
    const verMismatch: DesignVersion = {
      schemaVersion: 1,
      scopeKey: 'kd-scope:v1:https%3A%2F%2Fa.test:default:op',
      designId: 'kd_ver_mismatch',
      version: 1,
      parentVersion: null,
      intent: 'create',
      createdAt: '2027-01-02T10:00:00.000Z',
      contentDigest: computeDesignContentDigest(
        makeThreeStepContent({
          steps: [
            {
              stepId: 'ds_v99',
              capabilityId: 'file.parse-table',
              capabilityVersion: 99,
              title: '未来版本',
              bindings: {},
            },
          ],
        }),
      ),
      source: { graphContentId: 'g', catalogSignature: 's', rulesVersion: 'r' },
      content: makeThreeStepContent({
        steps: [
          {
            stepId: 'ds_v99',
            capabilityId: 'file.parse-table',
            capabilityVersion: 99,
            title: '未来版本',
            bindings: {},
          },
        ],
      }),
    }
    const compat = evaluateStoredVersionCompatibility(verMismatch)
    expect(compat.status).toBe('needs_review')
    expect(compat.versionMismatches.length).toBeGreaterThanOrEqual(1)
  })

  it('covers exhaustive decodeDesignHead / decodeDesignVersion / decodeDesignReceipt rejection paths', () => {
    const scopeKey = 'kd-scope:v1:https%3A%2F%2Fa.test:default:op'
    const validHead = {
      kind: 'ocean-design',
      schemaVersion: 1,
      scopeKey,
      designId: 'kd_abc1234567890',
      headVersion: 1,
      revision: 1,
      lifecycle: 'active',
      title: 'Valid',
      description: 'Desc',
      stepCount: 0,
      inputCount: 0,
      capabilityIds: [],
      contentDigest: `sha256_${'a'.repeat(64)}`,
      compatibilityStatus: 'compatible',
      createdAt: '2027-01-02T10:00:00.000Z',
      updatedAt: '2027-01-02T10:00:00.000Z',
    }
    expect(decodeDesignHead(validHead).ok).toBe(true)
    const badHeads = [
      { ...validHead, scopeKey: 'invalid' },
      { ...validHead, designId: 'bad' },
      { ...validHead, headVersion: 0 },
      { ...validHead, lifecycle: 'deleted' },
      { ...validHead, title: '' },
      { ...validHead, description: 123 },
      { ...validHead, stepCount: -1 },
      { ...validHead, capabilityIds: [123] },
      { ...validHead, contentDigest: 'md5_bad' },
      { ...validHead, compatibilityStatus: 'unknown' },
      { ...validHead, createdAt: 'not-a-date' },
      { ...validHead, executionAllowed: true },
    ]
    for (const h of badHeads) expect(decodeDesignHead(h).ok).toBe(false)

    const validContent = makeThreeStepContent()
    const validVer = {
      schemaVersion: 1,
      scopeKey,
      designId: 'kd_abc1234567890',
      version: 1,
      parentVersion: null,
      intent: 'create',
      createdAt: '2027-01-02T10:00:00.000Z',
      contentDigest: computeDesignContentDigest(validContent),
      source: { graphContentId: 'g', catalogSignature: 's', rulesVersion: 'r' },
      content: validContent,
    }
    expect(decodeDesignVersion(validVer).ok).toBe(true)
    const badVers = [
      { ...validVer, scopeKey: 'bad' },
      { ...validVer, designId: 'bad' },
      { ...validVer, version: 0 },
      { ...validVer, parentVersion: 0 },
      { ...validVer, restoredFromVersion: 0 },
      { ...validVer, intent: 'bad' },
      { ...validVer, createdAt: 'bad' },
      { ...validVer, contentDigest: 'bad' },
      { ...validVer, source: null },
      { ...validVer, content: null },
      { ...validVer, content: { ...validContent, title: '' } },
      { ...validVer, content: { ...validContent, description: 42 } },
      { ...validVer, content: { ...validContent, inputs: 'bad' } },
      { ...validVer, content: { ...validContent, inputs: [null] } },
      { ...validVer, content: { ...validContent, inputs: [{ inputId: '' }] } },
      { ...validVer, content: { ...validContent, inputs: [{ inputId: 'di_1', name: '' }] } },
      { ...validVer, content: { ...validContent, inputs: [{ inputId: 'di_1', name: 'a', label: 1 }] } },
      { ...validVer, content: { ...validContent, inputs: [{ inputId: 'di_1', name: 'a', label: 'A', type: 'bad' }] } },
      { ...validVer, content: { ...validContent, inputs: [{ inputId: 'di_1', name: 'a', label: 'A', type: 'string', required: 'yes' }] } },
      { ...validVer, content: { ...validContent, steps: [null] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ko-temp-1' }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: '' }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: 'a', capabilityVersion: 0 }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: 'a', capabilityVersion: 1, title: '' }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: 'a', capabilityVersion: 1, title: 'T', bindings: null }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: 'a', capabilityVersion: 1, title: 'T', bindings: { x: { source: 'const' } } }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: 'a', capabilityVersion: 1, title: 'T', bindings: { x: { source: 'input', inputId: '', name: '' } } }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: 'a', capabilityVersion: 1, title: 'T', bindings: { x: { source: 'step', stepId: 'ko-temp-1', path: 'a' } } }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: 'a', capabilityVersion: 1, title: 'T', bindings: { x: { source: 'magic' } } }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: 'a', capabilityVersion: 1, title: 'T', bindings: {}, declaredOutputItemFields: 'bad' }] } },
      { ...validVer, content: { ...validContent, steps: [{ stepId: 'ds_1', capabilityId: 'a', capabilityVersion: 1, title: 'T', bindings: {}, provenance: 'bad' }] } },
    ]
    for (const v of badVers) expect(decodeDesignVersion(v).ok).toBe(false)

    // validateDesignConstValue type & range branches
    const enumSchema = { key: 'op', label: '操作符', type: 'enum' as const, required: false, options: [{ value: 'eq', label: '等于' }], description: '' }
    expect(validateDesignConstValue('eq', enumSchema).ok).toBe(true)
    expect(validateDesignConstValue('neq', enumSchema).ok).toBe(false)
    const boolSchema = { key: 'flag', label: '开关', type: 'boolean' as const, required: false, description: '' }
    expect(validateDesignConstValue('true', boolSchema).ok).toBe(false)
    const intSchema = { key: 'n', label: '数量', type: 'integer' as const, required: false, constraints: { min: 1, max: 10 }, description: '' }
    expect(validateDesignConstValue(1.5, intSchema).ok).toBe(false)
    expect(validateDesignConstValue(0, intSchema).ok).toBe(false)
    expect(validateDesignConstValue(11, intSchema).ok).toBe(false)
    expect(validateDesignConstValue(Number.NaN, intSchema).ok).toBe(false)
    const objSchema = { key: 'o', label: '对象', type: 'object' as const, required: false, description: '' }
    expect(validateDesignConstValue({ a: 1 }, objSchema).ok).toBe(false)
    expect(validateDesignConstValue(new Date(), intSchema).ok).toBe(false)
    expect(validateDesignConstValue('x'.repeat(200), { key: 's', label: '文本', type: 'string' as const, required: false, description: '' }).ok).toBe(false)
    expect(validateDesignConstValue('kd-scope:v1:leak', { key: 's', label: '文本', type: 'string' as const, required: false, description: '' }).ok).toBe(false)
    expect(validateDesignConstValue(BigInt(1), intSchema).ok).toBe(false)
  })

  it('covers TextEncoder-absent UTF-8 / SHA-256 fallback and decodeDesignReceipt rejection branches', () => {
    const origTextEncoder = globalThis.TextEncoder
    const sample = 'abcé中😀x'
    const expectedHash = sha256Hex(sample)
    const expectedSize = measureSerializedJsonUtf8Bytes(sample)
    try {
      ;(globalThis as { TextEncoder?: typeof TextEncoder }).TextEncoder = undefined
      expect(sha256Hex(sample)).toBe(expectedHash)
      expect(measureSerializedJsonUtf8Bytes(sample)).toEqual(expectedSize)
      expect(measureSerializedJsonUtf8Bytes('\uD800x').ok).toBe(true)
      expect(sha256Hex('\uD800x')).toMatch(/^[0-9a-f]{64}$/)
      expect(measureSerializedJsonUtf8Bytes(undefined).ok).toBe(false)
    } finally {
      ;(globalThis as { TextEncoder?: typeof TextEncoder }).TextEncoder = origTextEncoder
    }

    const scopeKey = 'kd-scope:v1:https%3A%2F%2Fa.test:default:op'
    const validReceipt = {
      schemaVersion: 1,
      scopeKey,
      operationId: 'dop_0123456789abcdef',
      operationKind: 'create',
      requestDigest: `sha256_${'b'.repeat(64)}`,
      designId: 'kd_0123456789abcdef',
      headVersion: 1,
      revision: 1,
      contentDigest: `sha256_${'c'.repeat(64)}`,
      status: 'committed',
      committedAt: '2027-01-02T10:00:00.000Z',
    }
    expect(decodeDesignReceipt(validReceipt).ok).toBe(true)
    const badReceipts = [
      { ...validReceipt, scopeKey: 'bad' },
      { ...validReceipt, operationId: 'bad' },
      { ...validReceipt, requestDigest: 'bad' },
      { ...validReceipt, designId: 'bad' },
      { ...validReceipt, headVersion: 0 },
      { ...validReceipt, revision: 0 },
      { ...validReceipt, status: 'pending' },
      { ...validReceipt, committedAt: 'bad' },
    ]
    for (const r of badReceipts) expect(decodeDesignReceipt(r).ok).toBe(false)
  })
})
