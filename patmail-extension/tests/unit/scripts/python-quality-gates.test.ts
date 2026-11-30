import { describe, expect, it } from 'vitest'
import {
  RATCHET_SCHEMA_VERSION,
  baselineIntegrity,
  compareFingerprints,
  diagnosticFingerprint,
  fingerprintSet,
  verifyBaselineIntegrity,
} from '../../../scripts/quality/python-ratchet.mjs'
import type { BaselineLike } from '../../../scripts/quality/python-ratchet.d.mts'

type Diagnostic = { code: string; message: string; path: string; sourceLine: string }

describe('Python Ruff/mypy ratchet 指纹内核（v2：完整路径身份）', () => {
  const old: Diagnostic = {
    code: 'SIM105',
    message: 'suppressible',
    path: 'patmail-extension/scripts/bridge.py',
    sourceLine: 'try: pass',
  }
  const fresh: Diagnostic = {
    code: 'F401',
    message: 'unused import',
    path: 'patmail-extension/scripts/bridge.py',
    sourceLine: 'import sys',
  }

  it('指纹稳定：相同诊断多次生成一致', () => {
    expect(fingerprintSet([old])).toEqual(fingerprintSet([old]))
    expect(diagnosticFingerprint(old)).toBe(diagnosticFingerprint(old))
  })

  it('行号/列号不进入指纹：仅内容变化才改变身份', () => {
    const movedLine = { ...old, sourceLine: '\ttry: pass  ' }
    expect(fingerprintSet([movedLine])).toEqual(fingerprintSet([old]))
    const changed = { ...old, sourceLine: 'try: raise' }
    expect(fingerprintSet([changed])).not.toEqual(fingerprintSet([old]))
  })

  it('同文件同规则多处出现按序号区分', () => {
    const set = fingerprintSet([old, old])
    expect(set.size).toBe(2)
  })

  it('新增诊断阻断，即使总数不变（修一条旧、增一条新）', () => {
    const baseline = fingerprintSet([old])
    const current = fingerprintSet([fresh]) // 总数同为 1
    const result = compareFingerprints(current, baseline)
    expect(result.pass).toBe(false)
    expect(result.newDiagnostics).toHaveLength(1)
    expect(result.fixedDiagnostics).toHaveLength(1)
  })

  it('存量诊断按基线放行；全部修复后 fixedDiagnostics 驱动同轮收紧', () => {
    const baseline = fingerprintSet([old, fresh])
    expect(compareFingerprints(fingerprintSet([old]), baseline).pass).toBe(true)
    const fixed = compareFingerprints(fingerprintSet([]), baseline)
    expect(fixed.pass).toBe(true)
    expect(fixed.fixedDiagnostics).toHaveLength(2)
  })

  it('P1-03：path 参与身份——不同目录的同名同名诊断互不混淆', () => {
    const inScripts = { ...old, path: 'patmail-extension/scripts/bridge.py' }
    const inTools = { ...old, path: 'patmail-extension/tools/bridge.py' }
    expect(diagnosticFingerprint(inScripts)).not.toBe(diagnosticFingerprint(inTools))
    // 基线只含 scripts 版本时，tools 目录的同一诊断是新增（阻断），不会因 basename 相同被误放行。
    const baseline = fingerprintSet([inScripts])
    expect(compareFingerprints(fingerprintSet([inTools]), baseline).pass).toBe(false)
  })

  it('缺少 path 的诊断拒绝生成指纹（basename 不再参与身份）', () => {
    // 故障注入：故意构造缺少 path 的旧格式诊断（basename 不参与 v2 身份）。
    const legacy = { code: 'F401', message: 'x', basename: 'bridge.py', sourceLine: 'import sys' }
    expect(() => diagnosticFingerprint(legacy as unknown as Diagnostic)).toThrow(/path/)
  })

  it('基线防篡改：schemaVersion/格式/自洽性/integrity 多层校验', () => {
    const fps = [...fingerprintSet([old, fresh])].sort()
    const buildBaseline = (overrides: Record<string, unknown> = {}): BaselineLike => ({
      schemaVersion: RATCHET_SCHEMA_VERSION,
      tool: 'ruff',
      count: fps.length,
      fingerprints: fps,
      details: [old, fresh],
      meta: { integrity: baselineIntegrity(fps) },
      ...overrides,
    })
    expect(verifyBaselineIntegrity(buildBaseline())).toEqual([])
    // 旧语义基线（schemaVersion 缺失/1）拒绝放行。
    expect(verifyBaselineIntegrity(buildBaseline({ schemaVersion: undefined })).join(' ')).toMatch(/schemaVersion/)
    // count 与指纹数量不一致。
    expect(verifyBaselineIntegrity(buildBaseline({ count: 99 })).join(' ')).toMatch(/count/)
    // 塞入非法指纹。
    expect(verifyBaselineIntegrity(buildBaseline({ fingerprints: [...fps, 'deadbeef'] })).join(' ')).toMatch(/非法指纹/)
    // details 与 fingerprints 不自洽（手改指纹）。
    const forgedFps = [...fingerprintSet([{ ...old, code: 'E501' }]), ...fingerprintSet([fresh])].sort()
    expect(
      verifyBaselineIntegrity(buildBaseline({ fingerprints: forgedFps, count: forgedFps.length })).join(' '),
    ).toMatch(/不自洽/)
    // integrity 摘要不匹配（改指纹未重算摘要）。
    expect(verifyBaselineIntegrity(buildBaseline({ meta: { integrity: '0'.repeat(64) } })).join(' ')).toMatch(/integrity/)
  })
})
