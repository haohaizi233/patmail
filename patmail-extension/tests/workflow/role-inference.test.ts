import { describe, expect, it } from 'vitest'
import { defaultWorkspacePreferences } from '../../src/workflow/preferences/store'
import { defaultWorkflowCatalog } from '../../src/workflow/catalog'
import { buildWorkflowRegistry } from '../../src/workflow/registry/registry'
import {
  buildQuickRolePatch,
  inferRoleFromProfile,
  isPristineWorkspacePreferences,
} from '../../src/workflow/templates/role-inference'

describe('role-inference', () => {
  it('infers 涉外流程专员 for 国际欧亚区域 even when UserRole includes 付款INVOICE and 第三方费用', () => {
    const match = inferRoleFromProfile({
      displayName: '魏思丽',
      deptName: '国际欧亚区域',
      deptFullName: '世纪恒程(恒程创新), 流程管理中心, 国际流程部, 国际欧亚区域',
      roleNames: ['流程人员', '付款INVOICE', '批处理', '第三方费用'],
    })

    expect(match.role).toBe('涉外流程专员')
    expect(match.confidence).toBe('high')
  })

  it('infers 国内流程专员 for domestic flow departments', () => {
    const match = inferRoleFromProfile({
      deptName: '国内流程部',
      deptFullName: '世纪恒程, 流程管理中心, 国内流程部',
    })

    expect(match.role).toBe('国内流程专员')
    expect(match.confidence).toBe('high')
  })

  it('infers 财务人员 for finance departments', () => {
    const match = inferRoleFromProfile({
      deptName: '财务部',
      deptFullName: '世纪恒程, 财务部',
    })

    expect(match.role).toBe('财务人员')
    expect(match.confidence).toBe('high')
  })

  it('infers 客户专案人员 and customerId for customer project departments', () => {
    const mideaMatch = inferRoleFromProfile({ deptName: '美的专案组' })
    expect(mideaMatch.role).toBe('客户专案人员')
    expect(mideaMatch.customerId).toBe('midea')
    expect(mideaMatch.confidence).toBe('high')

    const qihuMatch = inferRoleFromProfile({ deptFullName: '大客户部, 360项目组' })
    expect(qihuMatch.role).toBe('客户专案人员')
    expect(qihuMatch.customerId).toBe('qihu360')
    expect(qihuMatch.confidence).toBe('high')
  })

  it('falls back to 国内流程专员 with fallback confidence when profile is empty', () => {
    const match = inferRoleFromProfile({})
    expect(match.role).toBe('国内流程专员')
    expect(match.confidence).toBe('fallback')
  })

  it('detects pristine workspace preferences only when no layout or history exists', () => {
    const pristine = defaultWorkspacePreferences('easy:http%3A%2F%2F183.36.43.66%3A88:u1')
    expect(isPristineWorkspacePreferences(pristine)).toBe(true)

    expect(isPristineWorkspacePreferences({ ...pristine, revision: 1 })).toBe(false)
    expect(isPristineWorkspacePreferences({ ...pristine, selectedRoleTemplate: '涉外流程专员' })).toBe(false)
    expect(isPristineWorkspacePreferences({ ...pristine, pinnedWorkflowIds: ['hague'] })).toBe(false)
    expect(isPristineWorkspacePreferences({ ...pristine, recentWorkflowIds: ['hague'] })).toBe(false)
  })

  it('builds quick role patch matching registry workflows', () => {
    const registry = buildWorkflowRegistry(defaultWorkflowCatalog().workflows)
    const patch = buildQuickRolePatch('涉外流程专员', '', registry)
    expect(patch.selectedRoleTemplate).toBe('涉外流程专员')
    expect(patch.categoryOrder?.length).toBeGreaterThan(0)
    expect(patch.pinnedWorkflowIds?.length).toBeGreaterThan(0)
  })
})
