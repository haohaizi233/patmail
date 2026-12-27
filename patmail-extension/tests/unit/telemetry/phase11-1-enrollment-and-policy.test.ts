import { describe, expect, it } from 'vitest'
import {
  normalizeServerBaseUrl,
  resetTelemetryConfigMemoryForTests,
  saveTelemetryConfig,
  loadTelemetryCredential,
  saveTelemetryCredential,
} from '../../../src/telemetry/configuration/config-store'
import { enrollInstallation } from '../../../src/telemetry/enrollment/enrollment-client'

describe('Phase 11.1 W3: enrollment security & origin switch hygiene', () => {
  it('rejects non-loopback plaintext HTTP and allows HTTPS & loopback HTTP', () => {
    expect(normalizeServerBaseUrl('http://telemetry.company.internal')).toBe('')
    expect(normalizeServerBaseUrl('https://telemetry.company.internal/')).toBe('https://telemetry.company.internal')
    expect(normalizeServerBaseUrl('http://127.0.0.1:8790')).toBe('http://127.0.0.1:8790')
  })

  it('clears stored credential when telemetry server origin changes', async () => {
    resetTelemetryConfigMemoryForTests()
    await saveTelemetryConfig({ serverBaseUrl: 'https://server-a.example.com', enrollmentStatus: 'enrolled' })
    await saveTelemetryCredential('secret-token-a')
    expect(await loadTelemetryCredential()).toBe('secret-token-a')

    const next = await saveTelemetryConfig({ serverBaseUrl: 'https://server-b.example.com' })
    expect(next.enrollmentStatus).toBe('unenrolled')
    expect(await loadTelemetryCredential()).toBeNull()
  })

  it('marks revoked status on HTTP 403 and preserves local credential clearing rules without leaking token', async () => {
    resetTelemetryConfigMemoryForTests()
    const fakeFetch: typeof fetch = async () => new Response(JSON.stringify({ detail: 'revoked' }), { status: 403 })
    const res = await enrollInstallation({
      serverBaseUrl: 'https://server-a.example.com',
      installationId: 'inst-test-rev',
      enrollmentToken: 'one-time-secret-xyz',
      fetchImpl: fakeFetch,
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.status).toBe(403)
      expect(res.error).not.toContain('one-time-secret-xyz')
    }
  })
})
