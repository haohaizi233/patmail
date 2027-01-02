import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

const ROOT = resolve(import.meta.dirname, '..')

test('navigation keeps Workflow Approvals strictly gated behind oceanControl and ocean_release:read', () => {
  const nav = readFileSync(resolve(ROOT, 'src/app/navigation.ts'), 'utf8')
  assert.match(nav, /id:\s*'ocean-approvals'/)
  assert.match(nav, /requiredOceanPermission:\s*'ocean_release:read'/)
  assert.match(nav, /requiresOceanControl:\s*true/)
})

test('usePermissions never falls back to telemetry ROLE_PERMISSIONS or releases:read for ocean permissions', () => {
  const perms = readFileSync(resolve(ROOT, 'src/composables/usePermissions.ts'), 'utf8')
  assert.match(perms, /function hasOceanPermission\(permission: string\): boolean/)
  assert.match(perms, /session\.value\.oceanPermissions/)
  const fnBlock = perms.slice(perms.indexOf('function hasOceanPermission'), perms.indexOf('const canReadOceanApprovals'))
  assert.equal(fnBlock.includes('ROLE_PERMISSIONS'), false)
  assert.equal(fnBlock.includes('releases:read'), false)
})

test('ocean approvals API enforces executionAllowed: false and isolates synthetic redemption purpose', () => {
  const api = readFileSync(resolve(ROOT, 'src/services/ocean-approvals-api.ts'), 'utf8')
  assert.match(api, /item\.executionAllowed !== false/)
  assert.match(api, /ocean\.authorization\.synthetic-redemption\.v1/)
  assert.equal(api.includes('ocean.authorization.production-execution.v1'), false)
})

test('routes lazily load WorkflowApprovalsPage behind oceanControl + oceanPermission guard', () => {
  const routes = readFileSync(resolve(ROOT, 'src/app/routes.ts'), 'utf8')
  assert.match(routes, /path:\s*'\/ocean-approvals'/)
  assert.match(routes, /import\('\.\.\/pages\/administration\/WorkflowApprovalsPage\.vue'\)/)
  assert.match(routes, /to\.meta\?\.oceanControl && !oceanControlEnabled\.value/)
  assert.match(routes, /!hasOceanPermission\(reqOceanPerm\)/)
})
