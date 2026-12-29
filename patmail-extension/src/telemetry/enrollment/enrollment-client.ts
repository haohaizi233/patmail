import {
  loadTelemetryConfig,
  normalizeServerBaseUrl,
  saveTelemetryConfig,
  saveTelemetryCredential,
  type TelemetryInstallationConfig,
} from '../configuration/config-store'
import { TelemetryOutboxStore } from '../persistence/indexed-db'

export interface EnrollClientOptions {
  serverBaseUrl: string
  installationId: string
  enrollmentToken: string
  extensionVersion?: string
  compatibilityTarget?: string
  fetchImpl?: typeof fetch
  store?: TelemetryOutboxStore
  onBeforeOrgSwitch?: () => Promise<void> | void
}

export type EnrollClientResult =
  | { ok: true; config: TelemetryInstallationConfig }
  | { ok: false; error: string; status?: number }

/**
 * Performs authorized one-time terminal enrollment against Telemetry Server.
 * Credentials are stored strictly inside local credential storage and never logged or echoed back.
 */
export async function enrollInstallation(options: EnrollClientOptions): Promise<EnrollClientResult> {
  const baseUrl = normalizeServerBaseUrl(options.serverBaseUrl)
  if (!baseUrl) {
    return { ok: false, error: '服务器地址无效（需为 http/https）' }
  }
  const enrollmentToken = options.enrollmentToken.trim()
  if (!enrollmentToken) {
    return { ok: false, error: '请输入管理员签发的一次性注册凭证' }
  }

  const fetcher = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  await saveTelemetryConfig({
    serverBaseUrl: baseUrl,
    installationId: options.installationId,
    enrollmentStatus: 'enrolling',
  })

  try {
    const resp = await fetcher(`${baseUrl}/api/v1/installations/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: options.installationId,
        enrollmentToken,
        extensionVersion: options.extensionVersion ?? '2.0.0',
        compatibilityTarget: options.compatibilityTarget ?? 'chrome114+',
      }),
    })

    if (!resp.ok) {
      const status = resp.status
      const errStatus = status === 403 ? 'revoked' : status === 401 ? 'unenrolled' : 'blocked'
      await saveTelemetryConfig({ enrollmentStatus: errStatus })
      return {
        ok: false,
        status,
        error:
          status === 409
            ? '该终端已完成注册，禁止重复覆盖'
            : status === 403
              ? '该终端已被撤销，请联系管理员处理'
              : status === 401
                ? '注册凭证无效、已过期或已使用'
                : `注册失败（HTTP ${status}）`,
      }
    }

    const body = (await resp.json()) as {
      installationId?: string
      organizationId?: string
      departmentId?: string | null
      token?: string
    }
    if (!body.token || !body.organizationId) {
      await saveTelemetryConfig({ enrollmentStatus: 'unenrolled' })
      return { ok: false, error: '服务器返回的注册响应格式无效' }
    }

    const store = options.store ?? new TelemetryOutboxStore()
    const prevCfg = await loadTelemetryConfig().catch(() => null)
    const instBefore = await store.getOrCreateInstallation().catch(() => null)
    const prevOrgId = prevCfg?.organizationId ?? instBefore?.organizationId
    if (prevOrgId && prevOrgId !== body.organizationId) {
      try {
        store.beginOrgSwitch()
        await options.onBeforeOrgSwitch?.()
        await store.quarantineForOrgChange(body.organizationId)
      } catch (qErr) {
        await saveTelemetryConfig({ enrollmentStatus: 'blocked' })
        return {
          ok: false,
          error: `跨组织队列隔离失败，已中止切换以防数据串组织：${qErr instanceof Error ? qErr.message : String(qErr)}`,
        }
      }
    } else {
      await store.setInstallationOrganization(body.organizationId).catch(() => undefined)
    }
    await saveTelemetryCredential(body.token)
    const config = await saveTelemetryConfig({
      serverBaseUrl: baseUrl,
      installationId: options.installationId,
      enrollmentStatus: 'enrolled',
      organizationId: body.organizationId,
      departmentId: body.departmentId ?? undefined,
      credentialRef: `cred_${options.installationId.slice(0, 8)}`,
    })
    return { ok: true, config }
  } catch (err) {
    await saveTelemetryConfig({ enrollmentStatus: 'unenrolled' })
    return {
      ok: false,
      error: err instanceof Error ? err.message : '无法连接到遥测服务器',
    }
  }
}

export async function autoEnrollInstallation(
  options: Omit<EnrollClientOptions, 'enrollmentToken'>
): Promise<EnrollClientResult> {
  const baseUrl = normalizeServerBaseUrl(options.serverBaseUrl)
  if (!baseUrl) {
    return { ok: false, error: '服务器地址无效（需为 http/https）' }
  }
  const fetcher = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  try {
    const resp = await fetcher(`${baseUrl}/api/v1/installations/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: options.installationId,
        extensionVersion: options.extensionVersion ?? '2.0.0',
        compatibilityTarget: options.compatibilityTarget ?? 'chrome114+',
      }),
    })
    if (!resp.ok) {
      return { ok: false, status: resp.status, error: `自动注册未启用或被拒绝（HTTP ${resp.status}）` }
    }
    const body = (await resp.json()) as {
      organizationId?: string
      departmentId?: string | null
      token?: string
    }
    if (!body.token || !body.organizationId) {
      return { ok: false, error: '服务器返回的注册响应格式无效' }
    }
    const store = options.store ?? new TelemetryOutboxStore()
    const prevCfg = await loadTelemetryConfig().catch(() => null)
    const instBefore = await store.getOrCreateInstallation().catch(() => null)
    const prevOrgId = prevCfg?.organizationId ?? instBefore?.organizationId
    if (prevOrgId && prevOrgId !== body.organizationId) {
      try {
        store.beginOrgSwitch()
        await options.onBeforeOrgSwitch?.()
        await store.quarantineForOrgChange(body.organizationId)
      } catch (qErr) {
        await saveTelemetryConfig({ enrollmentStatus: 'blocked' })
        return {
          ok: false,
          error: `跨组织队列隔离失败，已中止切换以防数据串组织：${qErr instanceof Error ? qErr.message : String(qErr)}`,
        }
      }
    } else {
      await store.setInstallationOrganization(body.organizationId).catch(() => undefined)
    }
    await saveTelemetryCredential(body.token)
    const config = await saveTelemetryConfig({
      serverBaseUrl: baseUrl,
      installationId: options.installationId,
      enrollmentStatus: 'enrolled',
      organizationId: body.organizationId,
      departmentId: body.departmentId ?? undefined,
      credentialRef: `cred_${options.installationId.slice(0, 8)}`,
    })
    return { ok: true, config }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '无法连接到遥测服务器' }
  }
}

export async function testTelemetryConnection(
  serverBaseUrl: string,
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const baseUrl = normalizeServerBaseUrl(serverBaseUrl)
  if (!baseUrl) return { ok: false, latencyMs: 0, error: '服务器地址无效' }
  const fetcher = fetchImpl ?? globalThis.fetch.bind(globalThis)
  const started = Date.now()
  try {
    const resp = await fetcher(`${baseUrl}/healthz`, { method: 'GET' })
    const latencyMs = Math.max(0, Date.now() - started)
    if (!resp.ok) return { ok: false, latencyMs, error: `HTTP ${resp.status}` }
    return { ok: true, latencyMs }
  } catch (err) {
    return { ok: false, latencyMs: Math.max(0, Date.now() - started), error: err instanceof Error ? err.message : '连接失败' }
  }
}
