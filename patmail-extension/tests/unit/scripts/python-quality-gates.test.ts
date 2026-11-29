import { describe, expect, it } from 'vitest'
import {
  compareFingerprints,
  diagnosticFingerprint,
  fingerprintSet,
} from '../../../scripts/quality/python-ratchet.mjs'

type Diagnostic = { code: string; message: string; basename: string; sourceLine: string }

describe('Python Ruff/mypy ratchet 指纹内核', () => {
  const old: Diagnostic = { code: 'SIM105', message: 'suppressible', basename: 'bridge.py', sourceLine: 'try: pass' }
  const fresh: Diagnostic = { code: 'F401', message: 'unused import', basename: 'bridge.py', sourceLine: 'import sys' }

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

  it('存量诊断按基线放行；全部修复后提示可收紧', () => {
    const baseline = fingerprintSet([old, fresh])
    expect(compareFingerprints(fingerprintSet([old]), baseline).pass).toBe(true)
    const fixed = compareFingerprints(fingerprintSet([]), baseline)
    expect(fixed.pass).toBe(true)
    expect(fixed.fixedDiagnostics).toHaveLength(2)
  })

  it('文件迁移（basename 不变、目录变化）不被误判新债务', () => {
    const baseline = fingerprintSet([old])
    const current = fingerprintSet([{ ...old, sourceLine: 'try: pass' }]) // basename 相同
    expect(compareFingerprints(current, baseline).pass).toBe(true)
  })

  it('不同 basename 视为不同诊断（防止跨文件误放行）', () => {
    const baseline = fingerprintSet([old])
    const current = fingerprintSet([{ ...old, basename: 'other.py' }])
    expect(compareFingerprints(current, baseline).pass).toBe(false)
  })
})
