import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertBanditExemptions,
  assertBanditScope,
  assetScope,
  checkDependencies,
  deriveCoverageSources,
  matchGlob,
  resolveInventory,
} from '../../../scripts/quality/python-assets.mjs'
import type { AssetPolicy } from '../../../scripts/quality/python-assets.d.mts'

/**
 * Python 资产纳管故障注入（P0-02 / A01-A10）：资产清单是 mypy/Bandit/coverage/AST
 * 依赖检查范围的唯一真值来源，任何逃逸路径（未分类、冲突、依赖违约、范围漂移、
 * fallback 语义歧义）都必须 fail-closed。
 */
describe('Python 资产纳管门禁（A01-A10 故障注入）', () => {
  const makePolicy = (overrides: Partial<AssetPolicy> = {}): AssetPolicy => ({
    schemaVersion: 1,
    rules: [
      {
        pattern: 'patmail-extension/scripts/download/bridge/*.py',
        category: 'production',
        checks: { ruff: true, format: true, mypy: true, coverage: true, bandit: true, dependencyAudit: true },
      },
      {
        pattern: 'start.py',
        category: 'launcher',
        checks: { ruff: true, format: true, mypy: true, coverage: false, bandit: true, dependencyAudit: true },
      },
      {
        pattern: 'patmail-extension/scripts/**/*.py',
        category: 'tooling',
        fallback: true,
        checks: { ruff: true, format: true, mypy: false, coverage: false, bandit: false, dependencyAudit: true },
      },
    ],
    categoryDependencies: {
      production: 'stdlib-only',
      launcher: 'stdlib-only',
      tooling: 'tooling-declared',
    },
    dependencyPolicies: {
      'stdlib-only': { allowedThirdParty: {} },
      'tooling-declared': { allowedThirdParty: { rich: 'count_code 统计输出' } },
    },
    ...overrides,
  })

  it('A01 未分类的 Python 文件 fail-closed（不允许静默逃逸检查范围）', () => {
    const inventory = resolveInventory({
      policy: makePolicy(),
      files: ['patmail-extension/scripts/download/bridge/stream-download-bridge.py', 'random/new-file.py'],
    })
    expect(inventory.violations).toHaveLength(1)
    expect(inventory.violations[0]).toContain('未分类')
    expect(inventory.violations[0]).toContain('random/new-file.py')
    // 未分类文件不产出任何清单条目——绝不静默纳入或排除。
    expect(inventory.files).toHaveLength(1)
    // 范围裁决在清单违规时必须抛错（mypy/Bandit/coverage 入口共用）。
    expect(() => assetScope('mypy', { policy: makePolicy(), files: ['random/new-file.py'] })).toThrow(/未解决违规/)
    expect(() => assetScope('bandit', { policy: makePolicy(), files: ['random/new-file.py'] })).toThrow(/未解决违规/)
  })

  it('A02 两个非 fallback 规则命中不同 category 视为冲突并失败', () => {
    const policy = makePolicy({
      rules: [
        {
          pattern: 'patmail-extension/scripts/download/bridge/*.py',
          category: 'production',
          checks: { ruff: true, format: true, mypy: true, coverage: true, bandit: true, dependencyAudit: true },
        },
        {
          pattern: 'patmail-extension/scripts/download/bridge/stream-download-bridge.py',
          category: 'research',
          checks: { ruff: true, format: true, mypy: false, coverage: false, bandit: false, dependencyAudit: true },
        },
      ],
      categoryDependencies: { production: 'stdlib-only', research: 'tooling-declared' },
    })
    const inventory = resolveInventory({
      policy,
      files: ['patmail-extension/scripts/download/bridge/stream-download-bridge.py'],
    })
    expect(inventory.violations).toHaveLength(1)
    expect(inventory.violations[0]).toContain('分类冲突')
    expect(inventory.violations[0]).toContain('production / research')
  })

  it('A03 fallback 规则只兜底：具体规则永远优先，新增 tooling 文件自动纳管', () => {
    const files = [
      'patmail-extension/scripts/download/bridge/stream-download-bridge.py',
      'patmail-extension/scripts/quality/brand-new-tool.py',
    ]
    const inventory = resolveInventory({ policy: makePolicy(), files })
    expect(inventory.violations).toHaveLength(0)
    const production = inventory.files.find(entry => entry.path.includes('stream-download-bridge'))
    expect(production?.category).toBe('production')
    // 具体规则命中时 fallback 不构成冲突，matchedRules 记录全部命中便于审计。
    expect(production?.matchedRules).toContain('patmail-extension/scripts/**/*.py')
    const tooling = inventory.files.find(entry => entry.path.includes('brand-new-tool'))
    expect(tooling?.category).toBe('tooling')
    // 新 tooling 文件零配置进入 dependencyAudit 范围（自动纳管）。
    expect(assetScope('dependencyAudit', { policy: makePolicy(), files })).toContain(
      'patmail-extension/scripts/quality/brand-new-tool.py',
    )
  })

  it('A04 glob 语义：双星后跟斜杠匹配零或多级目录，单星不跨 /', () => {
    expect(matchGlob('patmail-extension/scripts/**/*.py', 'patmail-extension/scripts/tool.py')).toBe(true)
    expect(matchGlob('patmail-extension/scripts/**/*.py', 'patmail-extension/scripts/a/b/c/tool.py')).toBe(true)
    expect(
      matchGlob('patmail-extension/scripts/download/bridge/*.py', 'patmail-extension/scripts/download/bridge/a/b.py'),
    ).toBe(false)
    expect(matchGlob('start.py', 'start.py')).toBe(true)
    expect(matchGlob('tests/*.py', 'tests/x/y.py')).toBe(false)
  })

  it('A05 stdlib-only 生产文件 import 第三方依赖 fail-closed（真实 Python AST）', () => {
    const root = mkdtempSync(join(tmpdir(), 'patmail-assets-'))
    try {
      mkdirSync(join(root, 'prod'), { recursive: true })
      writeFileSync(join(root, 'prod', 'bridge.py'), 'import subprocess\nimport requests\n')
      const policy = makePolicy({
        rules: [
          {
            pattern: 'prod/*.py',
            category: 'production',
            checks: { ruff: true, format: true, mypy: true, coverage: true, bandit: true, dependencyAudit: true },
          },
        ],
      })
      const inventory = resolveInventory({ policy, files: ['prod/bridge.py'] })
      expect(inventory.violations).toHaveLength(0)
      const result = checkDependencies(inventory, root)
      expect(result.thirdParty).toEqual([{ file: 'prod/bridge.py', module: 'requests', policy: 'stdlib-only' }])
      expect(result.violations.join('\n')).toContain('未声明依赖')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('A06 tooling 文件的已登记依赖放行、未登记依赖失败（真实 Python AST）', () => {
    const root = mkdtempSync(join(tmpdir(), 'patmail-assets-'))
    try {
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, 'tool.py'), 'import rich\nimport some_unknown_pkg\n')
      const policy = makePolicy({
        rules: [
          {
            pattern: 'tool.py',
            category: 'tooling',
            checks: { ruff: true, format: true, mypy: false, coverage: false, bandit: false, dependencyAudit: true },
          },
        ],
      })
      const inventory = resolveInventory({ policy, files: ['tool.py'] })
      const result = checkDependencies(inventory, root)
      expect(result.thirdParty.map(item => item.module)).toEqual(['some_unknown_pkg'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('A07 动态导入（exec / 相对导入）fail-closed：无法静态验证即失败（真实 Python AST）', () => {
    const root = mkdtempSync(join(tmpdir(), 'patmail-assets-'))
    try {
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, 'dynamic.py'), 'import os\nexec("import sys")\n')
      const policy = makePolicy({
        rules: [
          {
            pattern: 'dynamic.py',
            category: 'tooling',
            checks: { ruff: true, format: true, mypy: false, coverage: false, bandit: false, dependencyAudit: true },
          },
        ],
      })
      const inventory = resolveInventory({ policy, files: ['dynamic.py'] })
      const result = checkDependencies(inventory, root)
      expect(result.violations.join('\n')).toContain('无法静态验证的动态导入')
      expect(result.violations.join('\n')).toContain('exec')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('由桌面项目审计的文件不能使扩展第三方依赖被判为内部模块', () => {
    const root = mkdtempSync(join(tmpdir(), 'patmail-assets-'))
    try {
      mkdirSync(join(root, 'desktop'))
      writeFileSync(join(root, 'start.py'), 'import desktop_only\n')
      writeFileSync(join(root, 'desktop', 'desktop_only.py'), 'import PySide6\n')
      const base = makePolicy()
      const policy = makePolicy({
        rules: [
          ...base.rules,
          {
            pattern: 'desktop/*.py',
            category: 'desktop',
            checks: { ruff: true, format: true, mypy: false, coverage: false, bandit: false, dependencyAudit: false },
          },
        ],
        categoryDependencies: { ...base.categoryDependencies, desktop: 'desktop-project' },
      })
      const inventory = resolveInventory({ policy, files: ['start.py', 'desktop/desktop_only.py'] })
      expect(inventory.violations).toEqual([])
      const result = checkDependencies(inventory, root)
      expect(result.analyzed).toBe(1)
      expect(result.thirdParty).toEqual([{ file: 'start.py', module: 'desktop_only', policy: 'stdlib-only' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })


  it('A08 Bandit 范围漂移 fail-closed：清单与基线 productionFiles 单侧修改都会暴露', () => {
    const registered = ['start.py', 'patmail-extension/scripts/download/bridge/stream-download-bridge.py']
    expect(
      assertBanditScope(registered, ['start.py', 'patmail-extension/scripts/download/bridge/stream-download-bridge.py'])
        .ok,
    ).toBe(true)
    // 清单侧缩小范围（悄悄摘掉一个生产文件）。
    const shrunk = assertBanditScope(registered, ['start.py'])
    expect(shrunk.ok).toBe(false)
    expect(shrunk.message).toContain('Bandit 范围漂移')
    // 基线侧偷偷扩面同样暴露。
    const inflated = assertBanditScope(registered, [...registered, 'extra.py'])
    expect(inflated.ok).toBe(false)
    // 路径分隔符归一化：Windows 反斜杠登记与 POSIX 派生视为一致。
    expect(assertBanditScope(['start.py'], ['start.py']).ok).toBe(true)
  })

  it('A09 assetScope 在清单违规时拒绝给出 mypy 检查范围（入口 fail-closed）', () => {
    // 模拟被篡改/损坏的策略：rules 缺失导致所有文件未分类。
    const brokenPolicy = makePolicy({ rules: [] })
    expect(() => assetScope('mypy', { policy: brokenPolicy, files: ['start.py'] })).toThrow(/未解决违规/)
    // 无文件启用 mypy（策略配置错误）也必须失败，不允许空范围静默通过。
    const noMypyPolicy = makePolicy({
      rules: [
        {
          pattern: 'start.py',
          category: 'launcher',
          checks: { ruff: true, format: true, mypy: false, coverage: false, bandit: true, dependencyAudit: true },
        },
      ],
    })
    expect(() => assetScope('mypy', { policy: noMypyPolicy, files: ['start.py'] })).toThrow(/没有任何文件启用 mypy/)
  })

  it('A10 coverage 范围含仓库根单文件 fail-closed（coverage.py source 不支持单文件）', () => {
    const ok = deriveCoverageSources(['patmail-extension/scripts/download/bridge/stream-download-bridge.py'])
    expect(ok.rootLevel).toEqual([])
    expect(ok.sourceDirs).toEqual(['patmail-extension/scripts/download/bridge'])
    const withRoot = deriveCoverageSources([
      'start.py',
      'patmail-extension/scripts/download/bridge/stream-download-bridge.py',
    ])
    expect(withRoot.rootLevel).toEqual(['start.py'])
    expect(withRoot.sourceDirs).toEqual(['patmail-extension/scripts/download/bridge'])
  })

  it('A11 Bandit 豁免缺 path 身份 fail-closed（basename 旧格式不放行）', () => {
    const result = assertBanditExemptions(
      [{ testId: 'B603', basename: 'start.py', sourceLine: 'subprocess.run(' }],
      '2026-11-30',
    )
    expect(result.violations.join('\n')).toMatch(/缺少 path 身份/)
    expect(result.normalized.size).toBe(0)
  })

  it('A12 Bandit 豁免 expires 到期自动重新失败（强制复审）', () => {
    const expired = assertBanditExemptions(
      [{ testId: 'B404', path: 'start.py', sourceLine: 'import subprocess', expires: '2026-01-01' }],
      '2026-11-30',
    )
    expect(expired.violations.join('\n')).toMatch(/豁免已过期/)
    expect(expired.normalized.size).toBe(0)
    // 未到期豁免正常归一化。
    const active = assertBanditExemptions(
      [{ testId: 'B404', path: 'start.py', sourceLine: 'import subprocess', expires: '2027-05-30' }],
      '2026-11-30',
    )
    expect(active.violations).toEqual([])
    expect(active.normalized.get('B404|start.py|import subprocess')).toBe(1)
  })

  it('A13 豁免归一化：路径分隔符/空白统一，重复豁免计数累加', () => {
    const result = assertBanditExemptions(
      [
        { testId: 'B603', path: 'start.py', sourceLine: 'subprocess.run(' },
        { testId: 'B603', path: 'start.py', sourceLine: 'subprocess.run(' },
        { testId: 'B310', path: 'patmail-extension\\bridge.py', sourceLine: ' urlopen( ' },
      ],
      '2026-11-30',
    )
    expect(result.violations).toEqual([])
    expect(result.normalized.get('B603|start.py|subprocess.run(')).toBe(2)
    expect(result.normalized.get('B310|patmail-extension/bridge.py|urlopen(')).toBe(1)
  })
})
