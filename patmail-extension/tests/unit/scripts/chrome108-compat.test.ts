import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyChrome108Dist } from '../../../scripts/build/verify-chrome108.mjs'

describe('verifyChrome108Dist 静态兼容审计', () => {
  let distDir: string

  const writeValidFixture = () => {
    mkdirSync(join(distDir, 'icons'), { recursive: true })
    writeFileSync(
      join(distDir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        minimum_chrome_version: '108',
        background: { service_worker: 'background.js', type: 'module' },
        content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['content.js'] }],
        icons: { '16': 'icons/icon16.png' },
      }),
    )
    writeFileSync(join(distDir, 'background.js'), 'export const ok = true\n')
    writeFileSync(join(distDir, 'content.js'), 'console.log("ok")\n')
    writeFileSync(join(distDir, 'app.html'), '<!doctype html><html></html>\n')
    writeFileSync(join(distDir, 'popup.js'), 'console.log("popup")\n')
    writeFileSync(join(distDir, 'icons/icon16.png'), Buffer.from([1, 2, 3]))
  }

  beforeEach(() => {
    distDir = mkdtempSync(join(tmpdir(), 'chrome108-dist-'))
    writeValidFixture()
  })

  afterEach(() => {
    rmSync(distDir, { recursive: true, force: true })
  })

  it('合法 dist-chrome108 夹具通过校验', () => {
    const res = verifyChrome108Dist(distDir)
    expect(res.ok, res.problems.join('; ')).toBe(true)
    expect(res.minimumChromeVersion).toBe('108')
  })

  it('minimum_chrome_version 不是 108 时失败', () => {
    writeFileSync(
      join(distDir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        minimum_chrome_version: '114',
        background: { service_worker: 'background.js' },
      }),
    )
    const res = verifyChrome108Dist(distDir)
    expect(res.ok).toBe(false)
    expect(res.problems.join('\n')).toContain('minimum_chrome_version')
  })

  it('manifest 含 side_panel 或缺少关键入口时失败', () => {
    writeFileSync(
      join(distDir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        minimum_chrome_version: '108',
        side_panel: { default_path: 'app.html' },
        background: { service_worker: 'background.js' },
      }),
    )
    rmSync(join(distDir, 'popup.js'))
    const res = verifyChrome108Dist(distDir)
    expect(res.ok).toBe(false)
    expect(res.problems.join('\n')).toContain('side_panel')
    expect(res.problems.join('\n')).toContain('popup.js')
  })

  it('检测到未特性检测的 Chrome 109+ API 调用或 RegExp /v 标志时失败', () => {
    writeFileSync(join(distDir, 'background.js'), 'export const grouped = Object.groupBy([], x => x)\n')
    const apiRes = verifyChrome108Dist(distDir)
    expect(apiRes.ok).toBe(false)
    expect(apiRes.problems.join('\n')).toContain('Object.groupBy')

    writeFileSync(join(distDir, 'background.js'), 'export const re = /[a--b]/v\n')
    const regexRes = verifyChrome108Dist(distDir)
    expect(regexRes.ok).toBe(false)
    expect(regexRes.problems.join('\n')).toContain('/v')
  })

  it('未 polyfill 的 toSpliced / AbortSignal.any 失败；含 polyfill 守卫及 Vue 被动代理包装可通过', () => {
    writeFileSync(join(distDir, 'background.js'), 'export const a = arr.toSpliced(0, 1)\n')
    expect(verifyChrome108Dist(distDir).ok).toBe(false)

    writeFileSync(join(distDir, 'background.js'), 'export const s = AbortSignal.any([])\n')
    expect(verifyChrome108Dist(distDir).ok).toBe(false)

    writeFileSync(
      join(distDir, 'background.js'),
      [
        'if (typeof Array.prototype.toSpliced !== "function") Object.defineProperty(Array.prototype, "toSpliced", { value() {} })',
        'if (typeof AbortSignal.any !== "function") Object.defineProperty(AbortSignal, "any", { value() {} })',
        'export const proxy = { toSorted(e) { return raw(this).toSorted(e) }, toReversed() { return raw(this).toReversed() } }',
        'export const a = [1, 2].toSpliced(0, 1)',
        'export const s = AbortSignal.any([])',
      ].join('\n'),
    )
    const okRes = verifyChrome108Dist(distDir)
    expect(okRes.ok, okRes.problems.join('; ')).toBe(true)
  })
})
