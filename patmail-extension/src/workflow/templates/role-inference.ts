import type { PreferencePatch, UserWorkspacePreferences } from '../preferences/types'
import {
  templateIdForCustomer,
  templateIdForRole,
  type WorkflowRoleId,
} from '../registry/taxonomy'
import type { WorkflowRegistry } from '../registry/types'
import { resolveTemplateMatch } from './matcher'
import { buildBuiltinTemplates } from './registry'
import { computeRegistryFingerprint, computeTemplateRulesFingerprint } from './version'

export type QuickMatchRole = '国内流程专员' | '涉外流程专员' | '客户专案人员' | '财务人员' | '自定义工作台'

export interface UserOrgProfile {
  displayName?: string
  deptName?: string
  deptFullName?: string
  roleNames?: readonly string[]
}

export interface RoleMatchRecommendation {
  role: QuickMatchRole
  roleId: WorkflowRoleId
  templateId: string
  customerId?: string
  confidence: 'high' | 'medium' | 'fallback'
  reason: string
  sourceText: string
}

const CUSTOMER_DEPT_RULES: ReadonlyArray<{ pattern: RegExp; customerId: string; label: string }> = [
  { pattern: /(美的|midea)/i, customerId: 'midea', label: '美的' },
  { pattern: /(360|奇虎)/i, customerId: 'qihu360', label: '奇虎 360' },
  { pattern: /(吉利|geely)/i, customerId: 'geely', label: '吉利' },
  { pattern: /(招商|招行)/, customerId: 'cmb', label: '招商银行' },
  { pattern: /季华/, customerId: 'jihua', label: '季华实验室' },
  { pattern: /鹏城/, customerId: 'pengcheng', label: '鹏城实验室' },
  { pattern: /(歌尔|goertek)/i, customerId: 'goertek', label: '歌尔' },
]

export function inferRoleFromProfile(profile?: UserOrgProfile): RoleMatchRecommendation {
  const deptText = [profile?.deptName, profile?.deptFullName].filter(Boolean).join(' ').trim()
  const roleText = (profile?.roleNames ?? []).filter(Boolean).join(' ').trim()
  const sourceText = profile?.deptFullName || profile?.deptName || (profile?.roleNames ?? []).join(' / ') || ''

  if (deptText) {
    if (/(财务|账务|会计|出纳|请款|结算|费用核算|应收|应付|资金)/.test(deptText)) {
      return {
        role: '财务人员',
        roleId: 'finance',
        templateId: templateIdForRole('finance'),
        confidence: 'high',
        reason: `部门「${profile?.deptName || deptText}」匹配财务与请款条线`,
        sourceText,
      }
    }

    if (/(国际|涉外|海外|欧美|欧亚|日韩|PCT|海牙|马德里|国外|外案|港澳台)/i.test(deptText)) {
      return {
        role: '涉外流程专员',
        roleId: 'international-process',
        templateId: templateIdForRole('international-process'),
        confidence: 'high',
        reason: `部门「${profile?.deptName || deptText}」匹配涉外/国际流程条线`,
        sourceText,
      }
    }

    for (const rule of CUSTOMER_DEPT_RULES) {
      if (rule.pattern.test(deptText)) {
        return {
          role: '客户专案人员',
          roleId: 'customer-specialist',
          templateId: templateIdForCustomer(rule.customerId),
          customerId: rule.customerId,
          confidence: 'high',
          reason: `部门「${profile?.deptName || deptText}」匹配${rule.label}专案`,
          sourceText,
        }
      }
    }

    if (/(专案|驻场|大客户项目)/.test(deptText)) {
      return {
        role: '客户专案人员',
        roleId: 'customer-specialist',
        templateId: templateIdForRole('customer-specialist'),
        confidence: 'medium',
        reason: `部门「${profile?.deptName || deptText}」匹配客户专案条线，请确认具体客户`,
        sourceText,
      }
    }

    if (/(国内|内案|发明流程|实用流程|外观流程|专利流程|流程管理|流程部|流程中心|事务部|质检)/.test(deptText)) {
      return {
        role: '国内流程专员',
        roleId: 'domestic-process',
        templateId: templateIdForRole('domestic-process'),
        confidence: 'high',
        reason: `部门「${profile?.deptName || deptText}」匹配国内流程条线`,
        sourceText,
      }
    }
  }

  if (roleText) {
    if (/(涉外|国际|PCT|海牙)/i.test(roleText)) {
      return {
        role: '涉外流程专员',
        roleId: 'international-process',
        templateId: templateIdForRole('international-process'),
        confidence: 'medium',
        reason: '根据 EASY 账号角色匹配涉外流程专员',
        sourceText,
      }
    }
    if (/(财务|会计|出纳)/.test(roleText)) {
      return {
        role: '财务人员',
        roleId: 'finance',
        templateId: templateIdForRole('finance'),
        confidence: 'medium',
        reason: '根据 EASY 账号角色匹配财务人员',
        sourceText,
      }
    }
    if (/(流程人员|流程专员|国内流程)/.test(roleText)) {
      return {
        role: '国内流程专员',
        roleId: 'domestic-process',
        templateId: templateIdForRole('domestic-process'),
        confidence: 'medium',
        reason: '根据 EASY 账号角色匹配国内流程专员',
        sourceText,
      }
    }
  }

  return {
    role: '国内流程专员',
    roleId: 'domestic-process',
    templateId: templateIdForRole('domestic-process'),
    confidence: 'fallback',
    reason: '未读取到 EASY 部门信息，默认推荐国内流程专员。',
    sourceText,
  }
}

function roleToTemplateId(role: QuickMatchRole, customerId: string): string {
  if (role === '客户专案人员' && customerId) return templateIdForCustomer(customerId)
  if (role === '涉外流程专员') return templateIdForRole('international-process')
  if (role === '财务人员') return templateIdForRole('finance')
  if (role === '自定义工作台') return templateIdForRole('custom')
  return templateIdForRole('domestic-process')
}

export function buildQuickRolePatch(
  role: QuickMatchRole,
  customerId: string,
  registry: WorkflowRegistry
): PreferencePatch {
  const targetTemplateId = roleToTemplateId(role, customerId)
  const builtins = buildBuiltinTemplates(registry)
  const matchedTemplate = builtins.find(t => t.id === targetTemplateId)
  const match = matchedTemplate ? resolveTemplateMatch(matchedTemplate, registry) : null

  const fallbackMatched = registry.workflows.filter(({ metadata }) =>
    role === '客户专案人员'
      ? Boolean(customerId) && metadata.customerIds.includes(customerId)
      : metadata.applicableRoles.includes(role)
  )

  const categoryOrder = match
    ? [...match.resolvedLayout.categoryOrder]
    : [...new Set(fallbackMatched.map(record => record.metadata.categoryId))]
  const pinnedWorkflowIds = match
    ? [...match.resolvedLayout.pinnedWorkflowIds]
    : fallbackMatched.slice(0, 4).map(record => record.metadata.id)

  const now = new Date().toISOString()
  const tplFingerprint = matchedTemplate ? computeTemplateRulesFingerprint(matchedTemplate) : null
  const regFingerprint = computeRegistryFingerprint(registry)

  return {
    selectedRoleTemplate: role === '客户专案人员' && customerId ? `${role}:${customerId}` : role,
    categoryOrder,
    pinnedWorkflowIds,
    templateBinding: {
      templateId: matchedTemplate?.id ?? null,
      updateMode: matchedTemplate?.defaultUpdateMode ?? 'follow',
      appliedTemplateVersion: matchedTemplate?.version ?? null,
      appliedTemplateFingerprint: tplFingerprint,
      lastSeenRegistryFingerprint: regFingerprint,
      boundAt: now,
    },
    ...(match
      ? {
          templateBaseline: {
            templateId: matchedTemplate!.id,
            templateVersion: matchedTemplate!.version,
            rulesFingerprint: tplFingerprint ?? '',
            registryFingerprint: regFingerprint,
            matchedWorkflowIds: [...match.matchedWorkflowIds],
            acceptedDefaultPinnedWorkflowIds: [...match.resolvedLayout.pinnedWorkflowIds],
            categoryOrder: [...match.resolvedLayout.categoryOrder],
            pinnedWorkflowIds: [...match.resolvedLayout.pinnedWorkflowIds],
            hiddenCategoryIds: [...match.resolvedLayout.hiddenCategoryIds],
            hiddenWorkflowIds: [...match.resolvedLayout.hiddenWorkflowIds],
            workflowOrderByCategory: Object.fromEntries(
              Object.entries(match.resolvedLayout.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
            ),
            flatWorkflowOrder: [...match.resolvedLayout.flatWorkflowOrder],
            favoriteWorkflowIds: [...match.resolvedLayout.favoriteWorkflowIds],
            favoriteOrder: [...match.resolvedLayout.favoriteOrder],
            preferredLandingView: match.resolvedLayout.preferredLandingView,
            showRecent: match.resolvedLayout.showRecent,
            showRecommendations: match.resolvedLayout.showRecommendations,
            capturedAt: now,
          },
        }
      : {}),
  }
}

export function isPristineWorkspacePreferences(prefs: UserWorkspacePreferences): boolean {
  return (
    prefs.revision === 0 &&
    prefs.selectedRoleTemplate === null &&
    (!prefs.templateBinding || prefs.templateBinding.templateId === null) &&
    prefs.categoryOrder.length === 0 &&
    prefs.pinnedWorkflowIds.length === 0 &&
    prefs.favoriteWorkflowIds.length === 0 &&
    prefs.hiddenWorkflowIds.length === 0 &&
    prefs.hiddenCategoryIds.length === 0 &&
    prefs.recentWorkflowIds.length === 0 &&
    Object.keys(prefs.usageStatistics).length === 0
  )
}
