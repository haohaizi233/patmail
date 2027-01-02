import { requestJson } from './api-client'

export interface RuntimeConfigResponse {
  protocolVersion?: number
  organizationId: string
  timezone: string
  reportTimezone: string
  windowStart: string
  windowEnd: string
  policyId: string
  policyRevision: number
  effectiveWindow?: Record<string, unknown>
  maxBatchEvents: number
  maxBatchBytes: number
  catalogSchemaVersion?: number | null
  catalogVersion?: string | null
  catalogDigest?: string | null
  catalogRevision?: number
  workflowCount: number
  metricCount: number
  legacyWorkflowCount?: number
  supportsCatalogQuarantine?: boolean
  supportsSyncSessionReceipts?: boolean
  supportsScheduledEmptyChecks?: boolean
  supportsIdentityProtocol?: boolean
  oceanControlEnabled?: boolean
  protocolCapabilities?: string[]
}

export interface AuthMeResponse {
  userId: string
  organizationId: string
  roles: string[]
  departmentIds: string[]
  permissions?: string[]
  oceanPermissions?: string[]
}

export function fetchRuntimeConfig(token: string, signal?: AbortSignal): Promise<RuntimeConfigResponse> {
  return requestJson<RuntimeConfigResponse>('GET', '/api/v1/telemetry/config', token, { signal })
}

export function fetchAuthMe(token: string, signal?: AbortSignal): Promise<AuthMeResponse> {
  return requestJson<AuthMeResponse>('GET', '/api/v1/auth/me', token, { signal })
}
