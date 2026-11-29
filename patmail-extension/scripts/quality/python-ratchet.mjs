/**
 * Python 诊断棘轮的通用指纹与比对内核（Ruff / mypy 共用）。
 *
 * 设计要点（与 ESLint ratchet 一致的防退化语义）：
 *   - 诊断身份不依赖行号/列号：由 code + 规则消息 + 触发行源码内容 + 文件 basename 归一化。
 *     文件内插入/删除代码导致行号漂移时指纹不变；同一规则在同文件的多处出现按出现序号区分。
 *   - 基线只冻结「存量诊断」：当前出现的任何不在基线中的指纹都是新债务，必须阻断。
 *   - 数量相等也不放行：修复一个旧诊断同时引入一个新诊断，新指纹不在基线 → 阻断。
 *   - 基线缩减必须显式 --update；门禁本身永不扩大基线。
 */
import { createHash } from 'node:crypto'

const strip = text => String(text ?? '').replace(/\s+/g, ' ').trim()

/**
 * 为单条诊断生成稳定指纹。
 * @param {object} d 规范化诊断：{ code, message, basename, sourceLine }
 * @param {number} occurrence 同 code+message+basename+sourceLine 内的出现序号（从 0 起）
 */
export function diagnosticFingerprint(d, occurrence = 0) {
  const canonical = [strip(d.code), strip(d.message), strip(d.basename), strip(d.sourceLine), occurrence].join('\u0001')
  return createHash('sha256').update(canonical).digest('hex')
}

/** 从一组诊断生成带出现序号的指纹集合（Set）。 */
export function fingerprintSet(diagnostics) {
  const seen = new Map()
  const out = new Set()
  for (const d of diagnostics) {
    const base = [strip(d.code), strip(d.message), strip(d.basename), strip(d.sourceLine)].join('\u0001')
    const occurrence = seen.get(base) ?? 0
    seen.set(base, occurrence + 1)
    out.add(diagnosticFingerprint(d, occurrence))
  }
  return out
}

/**
 * 比对当前诊断指纹与基线。
 * @returns {{ newDiagnostics: string[], fixedDiagnostics: string[], pass: boolean }}
 */
export function compareFingerprints(currentSet, baselineSet) {
  const newDiagnostics = [...currentSet].filter(fp => !baselineSet.has(fp)).sort()
  const fixedDiagnostics = [...baselineSet].filter(fp => !currentSet.has(fp)).sort()
  return { newDiagnostics, fixedDiagnostics, pass: newDiagnostics.length === 0 }
}

/** 归一化诊断元数据为指纹可读描述（用于报告）。 */
export function describe(d) {
  return `${strip(d.code)} ${strip(d.basename)} ${strip(d.message)}`
}
