import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { defaultWorkflowCatalog } from '../../src/workflow/catalog'
import { SYSTEM_METADATA, WORKFLOW_CATEGORIES } from '../../src/workflow/registry/metadata'
import { buildWorkflowRegistry } from '../../src/workflow/registry/registry'
import { isWorkflowRoleId, WORKFLOW_CUSTOMER_REGISTRY } from '../../src/workflow/registry/taxonomy'
import { buildCustomerTemplate } from '../../src/workflow/templates/customer-factory'
import { resolveTemplateMatch } from '../../src/workflow/templates/matcher'
import { buildBuiltinTemplates } from '../../src/workflow/templates/registry'

describe('Workspace Template Governance & Purity', () => {
  const registry = buildWorkflowRegistry(defaultWorkflowCatalog().workflows)
  const builtins = buildBuiltinTemplates(registry)

  it('has unique system workflow IDs and complete business metadata', () => {
    const ids = registry.workflows.map(w => w.metadata.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const w of registry.workflows) {
      if (w.metadata.source === 'system') {
        expect(Object.hasOwn(SYSTEM_METADATA, w.metadata.id)).toBe(true)
        expect(WORKFLOW_CATEGORIES.some(c => c.id === w.metadata.categoryId)).toBe(true)
        for (const roleId of w.metadata.roleIds) {
          expect(isWorkflowRoleId(roleId)).toBe(true)
        }
      }
    }
  })

  it('has unique, deterministic system templates with valid category/customer/updateMode references', () => {
    const ids = builtins.map(t => t.id)
    expect(new Set(ids).size).toBe(ids.length)

    const validCategories = new Set(registry.categories.map(c => c.id))
    const validCustomers = new Set(Object.keys(WORKFLOW_CUSTOMER_REGISTRY))

    for (const tpl of builtins) {
      expect(['follow', 'manual', 'frozen']).toContain(tpl.defaultUpdateMode ?? 'follow')
      for (const custId of tpl.customerIds) {
        expect(validCustomers.has(custId)).toBe(true)
      }
      if (tpl.rules) {
        for (const catId of tpl.rules.categoryIds) {
          expect(validCategories.has(catId)).toBe(true)
        }
        for (const roleId of tpl.rules.roleIds ?? []) {
          expect(isWorkflowRoleId(roleId)).toBe(true)
        }
      }
      const match1 = resolveTemplateMatch(tpl, registry)
      const match2 = resolveTemplateMatch(tpl, registry)
      expect(match1.matchedWorkflowIds).toEqual(match2.matchedWorkflowIds)
      expect(match1.resolvedLayout).toEqual(match2.resolvedLayout)
    }

    // Customer template factory is deterministic across repeated calls
    for (const custId of Object.keys(WORKFLOW_CUSTOMER_REGISTRY)) {
      const a = buildCustomerTemplate(custId, registry)
      const b = buildCustomerTemplate(custId, registry)
      expect(a).toEqual(b)
    }
  })

  it('keeps src/workflow/workspace/ pure without Chrome Storage, DOM, or Date.now() dependencies', () => {
    const workspaceDir = resolve(__dirname, '../../src/workflow/workspace')
    const files = readdirSync(workspaceDir).filter(f => f.endsWith('.ts'))
    expect(files.length).toBeGreaterThanOrEqual(4)
    for (const file of files) {
      const content = readFileSync(join(workspaceDir, file), 'utf8')
      expect(content).not.toMatch(/\bchrome\.storage\b/)
      expect(content).not.toMatch(/\bdocument\./)
      expect(content).not.toMatch(/\bwindow\./)
      expect(content).not.toMatch(/\bDate\.now\s*\(/)
    }
  })
})
