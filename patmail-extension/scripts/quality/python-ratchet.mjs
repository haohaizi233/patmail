/**
 * Python 诊断棘轮的通用指纹与比对内核（Ruff / mypy 共用）。
 *
 * 设计要点（与 ESLint ratchet 一致的防退化语义，指纹 v2 / P1-03）：
 *   - 诊断身份不依赖行号/列号：由 code + 规则消息 + 触发行源码内容 + **完整相对路径** 归一化。
 *     文件内插入/删除代码导致行号漂移时指纹不变；basename 不再参与身份——两个目录下的
 *     同名文件互不混淆，旧 basename 指纹在 v2 下一律失效（基线必须随语义升级重新生成）。
 *   - 基线只冻结「存量诊断」：当前出现的任何不在基线中的指纹都是新债务，必须阻断。
 *   - 数量相等也不放行：修复一个旧诊断同时引入一个新诊断，新指纹不在基线 → 阻断。
 *   - 技术债单调递减：已修复诊断必须同轮收紧基线（门禁检测到基线外缩即失败），
 *     修复后的指纹离开基线——同一条诊断日后复活会作为新增再次阻断，杜绝无授权复活。
 *   - 基线防篡改：verifyBaselineIntegrity 校验 schemaVersion/count/指纹格式/自洽性；
 *     基线变更在 PR diff 中可见，禁止在门禁进程中静默改写。
 */
import { createHash } from 'node:crypto'

export const RATCHET_SCHEMA_VERSION = 2

const strip = text =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * 为单条诊断生成稳定指纹。
 * @param {object} d 规范化诊断：{ code, message, path, sourceLine }（path 为仓库相对路径，必填）
 * @param {number} occurrence 同 code+message+path+sourceLine 内的出现序号（从 0 起）
 */
export function diagnosticFingerprint(d, occurrence = 0) {
  const path = strip(d.path)
  if (!path) throw new Error('诊断缺少 path（指纹 v2 要求完整相对路径身份；basename 跨目录会混淆）')
  const canonical = [strip(d.code), strip(d.message), path, strip(d.sourceLine), occurrence].join('\u0001')
  return createHash('sha256').update(canonical).digest('hex')
}

/** 从一组诊断生成带出现序号的指纹集合（Set）。 */
export function fingerprintSet(diagnostics) {
  const seen = new Map()
  const out = new Set()
  for (const d of diagnostics) {
    const base = [strip(d.code), strip(d.message), strip(d.path), strip(d.sourceLine)].join('\u0001')
    const occurrence = seen.get(base) ?? 0
    seen.set(base, occurrence + 1)
    out.add(diagnosticFingerprint(d, occurrence))
  }
  return out
}

/**
 * 比对当前诊断指纹与基线。
 * @returns {{ newDiagnostics: string[], fixedDiagnostics: string[], pass: boolean, strictlyDecreasing: boolean }}
 */
export function compareFingerprints(currentSet, baselineSet) {
  const newDiagnostics = [...currentSet].filter(fp => !baselineSet.has(fp)).sort()
  const fixedDiagnostics = [...baselineSet].filter(fp => !currentSet.has(fp)).sort()
  return {
    newDiagnostics,
    fixedDiagnostics,
    pass: newDiagnostics.length === 0,
    // 单调递减：无新增且基线有缩减（缩减必须由 --update 显式落地后才满足）。
    strictlyDecreasing:
      newDiagnostics.length === 0 && fixedDiagnostics.length === 0 ? null : newDiagnostics.length === 0,
  }
}

/** 归一化诊断元数据为指纹可读描述（用于报告）。 */
export function describe(d) {
  return `${strip(d.code)} ${strip(d.path ?? d.basename)} ${strip(d.message)}`
}

/** 基线完整性摘要：指纹集合的确定性 SHA-256（写入端计算，校验端比对）。 */
export function baselineIntegrity(fingerprints) {
  return createHash('sha256')
    .update(JSON.stringify([...fingerprints].sort()))
    .digest('hex')
}

const HEX64 = /^[0-9a-f]{64}$/

/**
 * 基线防篡改校验：结构与自洽性双重检查，任何一项失败即拒绝该基线。
 * @returns {string[]} 问题列表（空数组 = 基线可信）
 */
export function verifyBaselineIntegrity(baseline) {
  const problems = []
  if (!baseline || typeof baseline !== 'object') return ['基线不是对象']
  if (baseline.schemaVersion !== RATCHET_SCHEMA_VERSION) {
    problems.push(
      `基线 schemaVersion=${baseline.schemaVersion} 不受支持（当前 v${RATCHET_SCHEMA_VERSION}；指纹语义已升级，请用 --update 重新生成）`,
    )
    return problems
  }
  if (baseline.tool !== 'ruff') problems.push(`基线 tool=${baseline.tool} 不是 ruff（基线文件与检查脚本不匹配）`)
  if (!Array.isArray(baseline.fingerprints)) {
    problems.push('基线结构损坏：fingerprints 缺失')
    return problems
  }
  if (typeof baseline.count !== 'number' || baseline.count !== baseline.fingerprints.length) {
    problems.push(`基线 count=${baseline.count} 与 fingerprints 数量 ${baseline.fingerprints.length} 不一致`)
  }
  for (const fp of baseline.fingerprints) {
    if (!HEX64.test(fp)) {
      problems.push('基线包含非法指纹（非 64 位十六进制）')
      break
    }
  }
  if (new Set(baseline.fingerprints).size !== baseline.fingerprints.length) {
    problems.push('基线包含重复指纹')
  }
  // 自洽性：details 能重算出与 fingerprints 完全一致的指纹集合。
  if (Array.isArray(baseline.details)) {
    if (baseline.details.length !== baseline.fingerprints.length) {
      problems.push(
        `基线 details 数量 ${baseline.details.length} 与 fingerprints 数量 ${baseline.fingerprints.length} 不一致`,
      )
    } else {
      try {
        const recomputed = fingerprintSet(baseline.details)
        const declared = new Set(baseline.fingerprints)
        const missing = [...recomputed].filter(fp => !declared.has(fp))
        if (missing.length > 0)
          problems.push(`基线 details 与 fingerprints 不自洽（${missing.length} 条无法对应；指纹被手改）`)
      } catch (error) {
        problems.push(`基线 details 重算失败：${error.message}`)
      }
    }
  }
  // 完整性摘要（写入端记录；手工改指纹而不重算摘要会被发现）。
  if (baseline.meta?.integrity && baseline.meta.integrity !== baselineIntegrity(baseline.fingerprints)) {
    problems.push('基线 integrity 摘要不匹配（fingerprints 被修改未重新生成）')
  }
  return problems
}
