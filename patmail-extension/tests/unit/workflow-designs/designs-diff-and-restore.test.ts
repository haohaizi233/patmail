// Phase 14.7 unit tests for semantic diff engine (LCS, rename vs delete+recreate,
// duplicate capabilities, different upstream stepId, and restore equivalence) (T03, T15, T16).

import { describe, expect, it } from 'vitest'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import type { DesignContentV1 } from '../../../src/workflow/designs/contracts'
import { diffDesignContents, diffDesignVersions } from '../../../src/workflow/designs/diff'

function baseContent(): DesignContentV1 {
  return {
    title: '筛选流程',
    inputs: [
      { inputId: 'di_a', name: 'rawA', label: '文本A', type: 'string', required: true },
      { inputId: 'di_b', name: 'rawB', label: '文本B', type: 'string', required: true },
    ],
    steps: [
      {
        stepId: 'ds_a',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析 A',
        bindings: { rawText: { source: 'input', inputId: 'di_a', name: 'rawA' } },
      },
      {
        stepId: 'ds_b',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析 B',
        bindings: { rawText: { source: 'input', inputId: 'di_b', name: 'rawB' } },
      },
      {
        stepId: 'ds_f',
        capabilityId: 'data.filter-records',
        capabilityVersion: 1,
        title: '筛选记录',
        bindings: {
          records: { source: 'step', stepId: 'ds_b', path: 'records' },
          field: { source: 'const', value: 'status' },
        },
      },
    ],
  }
}

describe('Phase 14.7 semantic diff engine', () => {
  it('reports no semantic changes when content digests match', () => {
    const a = baseContent()
    const b = baseContent()
    const diff = diffDesignContents(a, b, { fromVersion: 1, toVersion: 3 })
    expect(diff.hasSemanticChanges).toBe(false)
    expect(diff.items).toHaveLength(0)
    expect(computeDesignContentDigest(a)).toBe(computeDesignContentDigest(b))
  })

  it('T16: prepending a step reports only step_added (LCS prevents false move reports)', () => {
    const a = baseContent()
    const b: DesignContentV1 = {
      ...a,
      steps: [
        {
          stepId: 'ds_pre',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '前置解析',
          bindings: { rawText: { source: 'input', inputId: 'di_a', name: 'rawA' } },
        },
        ...a.steps,
      ],
    }
    const diff = diffDesignContents(a, b, { fromVersion: 1, toVersion: 2 })
    expect(diff.summaryCounts.stepsAdded).toBe(1)
    expect(diff.summaryCounts.stepsMoved).toBe(0)
    expect(diff.items.map(i => i.category)).toEqual(['step_added'])
  })

  it('T16: renaming step B keeps stableStepId and reports only rename (no binding change)', () => {
    const a = baseContent()
    const b: DesignContentV1 = {
      ...a,
      steps: a.steps.map(s => (s.stepId === 'ds_b' ? { ...s, title: '整理列表' } : s)),
    }
    const diff = diffDesignContents(a, b, { fromVersion: 1, toVersion: 2 })
    expect(diff.summaryCounts.stepsRenamed).toBe(1)
    expect(diff.summaryCounts.stepsAdded).toBe(0)
    expect(diff.summaryCounts.stepsRemoved).toBe(0)
    expect(diff.summaryCounts.bindingsChanged).toBe(0)
  })

  it('T03 & T16: deleting B and adding same-title C reports removed, added, and upstream rebinding', () => {
    const a = baseContent()
    const b: DesignContentV1 = {
      ...a,
      steps: [
        a.steps[0],
        {
          stepId: 'ds_c',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析 B', // same title, DIFFERENT stepId!
          bindings: { rawText: { source: 'input', inputId: 'di_b', name: 'rawB' } },
        },
        {
          ...a.steps[2],
          bindings: {
            ...a.steps[2].bindings,
            records: { source: 'step', stepId: 'ds_c', path: 'records' },
          },
        },
      ],
    }
    const diff = diffDesignContents(a, b, { fromVersion: 1, toVersion: 2 })
    expect(diff.hasSemanticChanges).toBe(true)
    expect(diff.summaryCounts.stepsRemoved).toBe(1)
    expect(diff.summaryCounts.stepsAdded).toBe(1)
    expect(diff.summaryCounts.bindingsChanged).toBe(1)
    const bindingItem = diff.items.find(i => i.category === 'binding_changed')
    expect(bindingItem?.locateTarget).toEqual({ stepId: 'ds_f', parameterKey: 'records' })
    expect(bindingItem?.summaryZh).toContain('records')
  })

  it('never collides or fuzzy-matches inputs when inputId is empty/missing', () => {
    const a: DesignContentV1 = {
      title: '空 inputId 防碰撞',
      inputs: [
        { inputId: '', name: 'rawA', label: 'A', type: 'string', required: true },
        { inputId: '', name: 'rawB', label: 'B', type: 'string', required: true },
      ],
      steps: [],
    }
    const b: DesignContentV1 = {
      title: '空 inputId 防碰撞',
      inputs: [
        { inputId: '', name: 'rawA', label: 'A', type: 'string', required: true },
        { inputId: '', name: 'rawC', label: 'C', type: 'number', required: false },
      ],
      steps: [],
    }
    const diff = diffDesignContents(a, b, { fromVersion: 1, toVersion: 2 })
    expect(diff.hasSemanticChanges).toBe(true)
    expect(diff.items.filter(i => i.category === 'input_removed')).toHaveLength(2)
    expect(diff.items.filter(i => i.category === 'input_added')).toHaveLength(2)
    expect(diff.items.filter(i => i.category === 'input_changed')).toHaveLength(0)
  })

  it('covers diffDesignVersions, metadata, input mutations, output fields, moves, capability change, and const formatting', () => {
    const a = baseContent()
    const b: DesignContentV1 = {
      title: '筛选流程-改名',
      description: '补充说明',
      inputs: [
        { inputId: 'di_a', name: 'rawA2', label: '文本A2', type: 'array', required: false, itemFields: ['status'], itemFieldsComplete: true },
        { inputId: 'di_new', name: 'extraIn', label: '新增输入', type: 'number', required: false },
      ],
      steps: [
        {
          ...a.steps[1],
          capabilityId: 'file.extract-wenhao',
          capabilityVersion: 2,
          declaredOutputItemFields: { records: ['status', 'caseVolume'] },
        },
        a.steps[0],
        {
          ...a.steps[2],
          bindings: {
            records: { source: 'input', inputId: 'di_a', name: 'rawA2' },
            field: { source: 'const', value: null },
            flag: { source: 'const', value: true },
            num: { source: 'const', value: 42 },
            obj: { source: 'const', value: {} },
          },
        },
      ],
    }

    const vFrom = {
      schemaVersion: 1 as const,
      scopeKey: 'kd-scope:v1:s',
      designId: 'kd_1',
      version: 1,
      parentVersion: null,
      intent: 'create' as const,
      createdAt: '2027-01-02T10:00:00.000Z',
      contentDigest: computeDesignContentDigest(a),
      source: { graphContentId: 'g', catalogSignature: 's', rulesVersion: 'r' },
      content: a,
    }
    const vTo = { ...vFrom, version: 2, parentVersion: 1, intent: 'edit' as const, contentDigest: computeDesignContentDigest(b), content: b }

    const diff = diffDesignVersions(vFrom, vTo)
    expect(diff.hasSemanticChanges).toBe(true)
    const cats = new Set(diff.items.map(i => i.category))
    expect(cats.has('metadata')).toBe(true)
    expect(cats.has('input_changed')).toBe(true)
    expect(cats.has('input_removed')).toBe(true)
    expect(cats.has('input_added')).toBe(true)
    expect(cats.has('step_moved')).toBe(true)
    expect(cats.has('step_capability_changed')).toBe(true)
    expect(cats.has('output_fields_changed')).toBe(true)
    expect(cats.has('binding_changed')).toBe(true)

    // Clearing description branch
    const clearDesc = diffDesignContents({ ...a, description: '旧说明' }, { ...a, description: '' })
    expect(clearDesc.items.some(i => i.summaryZh.includes('清空'))).toBe(true)
  })
})
