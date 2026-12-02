import { PENDING_CUSTOMER_KEY, querySurfaceOf } from '../../customer/mail-flow'
import type { QuerySurfaceId } from '../../customer/types'

const sources = {
  '/workflow': '工作流',
  '/tasks': '按工作流发文',
  '/customers': '客户管理'
} as const

export function openQueryBinding(customerId: string, surface?: QuerySurfaceId): void {
  const source = location.hash.slice(1)
  const destination = querySurfaceOf(surface).hash
  sessionStorage.setItem(PENDING_CUSTOMER_KEY, customerId)
  location.hash = destination
  if (Object.hasOwn(sources, source)) {
    history.replaceState({ ...history.state, queryBindingSource: source, queryBindingCustomer: customerId }, '')
  }
}

export function queryBindingOrigin(surface: QuerySurfaceId): { label: string; customerId: string } | null {
  if (location.hash.slice(1) !== querySurfaceOf(surface).hash) return null
  const state: unknown = history.state
  if (!state || typeof state !== 'object' || !('queryBindingSource' in state) || !('queryBindingCustomer' in state)) return null
  const { queryBindingSource: source, queryBindingCustomer: customerId } = state
  if (typeof source !== 'string' || !Object.hasOwn(sources, source) || typeof customerId !== 'string') return null
  return { label: sources[source as keyof typeof sources], customerId }
}
