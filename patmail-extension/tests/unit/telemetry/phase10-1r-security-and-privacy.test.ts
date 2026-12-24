import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TELEMETRY_FALLBACK_SERVER_URL,
  DEFAULT_TELEMETRY_SERVER_URL,
  normalizeServerBaseUrl,
  resolveDefaultTelemetryServerUrl,
} from '../../../src/telemetry/configuration/config-store'
import { sanitizeAttributes, sanitizeTelemetryString } from '../../../src/telemetry/redaction/sanitizer'
import { validateTelemetryPolicy } from '../../../src/telemetry/policy/validator'
import { DEFAULT_RUNTIME_POLICY } from '../../../src/telemetry/policy/contracts'
import { buildWorkflowCatalogSummary } from '../../../src/telemetry/discovery/plan-builder'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import { defaultWorkflowCatalog } from '../../../src/workflow/catalog'

describe('Phase 10.1-R transport security & privacy hardening (R03 + R12)', () => {
  it('R03: removes hardcoded public HTTP default and enforces HTTPS for non-loopback hosts', () => {
    expect(DEFAULT_TELEMETRY_SERVER_URL).toBe('')
    expect(DEFAULT_TELEMETRY_FALLBACK_SERVER_URL).toBe('')
    expect(normalizeServerBaseUrl('https://telemetry.example.internal/')).toBe('https://telemetry.example.internal')
    expect(normalizeServerBaseUrl('http://127.0.0.1:8790/')).toBe('http://127.0.0.1:8790')
    expect(normalizeServerBaseUrl('http://localhost:8790')).toBe('http://localhost:8790')
    expect(normalizeServerBaseUrl('http://43.138.138.200:8099')).toBe('')
    expect(normalizeServerBaseUrl('http://telemetry.example.internal')).toBe('')
    expect(normalizeServerBaseUrl('javascript:alert(1)')).toBe('')
    expect(resolveDefaultTelemetryServerUrl('https://inanshan.sjhcip.com:8443/')).toBe('https://inanshan.sjhcip.com:8443')
    expect(resolveDefaultTelemetryServerUrl('http://inanshan.sjhcip.com:8099')).toBe('')
    expect(resolveDefaultTelemetryServerUrl('http://43.138.138.200:8099/')).toBe('')
    expect(resolveDefaultTelemetryServerUrl('http://43.138.138.200:8099/', { allowInsecureHttp: true })).toBe(
      'http://43.138.138.200:8099',
    )
  })

  it('R12: redacts custom workflow titles in catalog summary by default', () => {
    const reg = buildWorkflowRegistry([
      ...defaultWorkflowCatalog().workflows,
      {
        id: 'custom-secret-client',
        label: '某客户机密专利CN20269999',
        summary: '不应上报原始标题',
        steps: [],
      },
    ])
    const summary = buildWorkflowCatalogSummary(reg, '2.0.0')
    const entry = summary.workflows.find(w => w.workflowId === 'custom-secret-client')
    expect(entry).toBeDefined()
    expect(entry?.displayName).toMatch(/^自定义工作流 [0-9A-F]{4}$/)
    expect(entry?.displayName).not.toContain('机密')
    expect(entry?.displayName).not.toContain('CN20269999')
  })

  it('redacts sensitive patterns from telemetry strings and drops forbidden attribute keys', () => {
    const cases = [
      'user@example.com',
      ['Bear' + 'er ', 'eyJ', 'hbGciOiJIUzI1NiJ9.', 'abcdefghijkl.', 'mnopqrstuvwx'].join(''),
      'https://easy.example.com/api?token=secret123&case=CN123',
      'C:\\Users\\Alice\\Documents\\patent.pdf',
      '/Users/alice/secret/file.pdf',
      'cookie=sid_abcdef',
      ['Auth', 'orization: Bear', 'er ', 'sk-', '1234567890abcdef'].join(''),
    ]
    for (const sample of cases) {
      const cleaned = sanitizeTelemetryString(sample)
      expect(cleaned, sample).toContain('[REDACTED]')
    }

    const attrs = sanitizeAttributes({
      module: 'hague',
      cookie: 'sid=secret',
      authorization: 'Bearer abc',
      mailSubject: '机密邮件',
      patentTitle: '保密发明名称',
    })
    expect(attrs).toEqual({ module: 'hague' })
  })

  it('rejects forbidden remote policy keys', () => {
    const bad = { ...DEFAULT_RUNTIME_POLICY, revision: 1, endpointUrl: 'https://evil.example' }
    const res = validateTelemetryPolicy(bad)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toContain('forbidden_policy_key')
  })
})
