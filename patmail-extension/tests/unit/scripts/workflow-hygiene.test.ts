import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const repoRoot = join(__dirname, '../../../..')
const extensionRoot = join(__dirname, '../../..')
const workflowsDir = join(repoRoot, '.github', 'workflows')

const workflowFiles = readdirSync(workflowsDir)
  .filter(name => /\.ya?ml$/i.test(name))
  .sort()

function parseJobBlocks(text: string): Array<{ name: string; body: string }> {
  const lines = text.split(/\r?\n/)
  const jobsIndex = lines.findIndex(line => /^jobs:\s*$/.test(line))
  if (jobsIndex < 0) return []
  const blocks: Array<{ name: string; body: string }> = []
  let currentName: string | null = null
  let currentLines: string[] = []
  for (let i = jobsIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^[a-zA-Z]/.test(line)) break
    const jobMatch = /^ {2}([a-z][a-z0-9_-]*):\s*$/.exec(line)
    if (jobMatch) {
      if (currentName) blocks.push({ name: currentName, body: currentLines.join('\n') })
      currentName = jobMatch[1]
      currentLines = []
      continue
    }
    if (currentName) currentLines.push(line)
  }
  if (currentName) blocks.push({ name: currentName, body: currentLines.join('\n') })
  return blocks
}

describe('GitHub Actions Workflow 静态护栏', () => {
  it('所有工作流均声明顶层最小权限且不使用危险触发器', () => {
    expect(workflowFiles.length).toBeGreaterThanOrEqual(8)
    for (const file of workflowFiles) {
      const text = readFileSync(join(workflowsDir, file), 'utf8')
      expect(text, `${file} 缺少顶层 permissions: 声明`).toMatch(/^permissions:\s*$/m)
      expect(text, `${file} 禁止使用 pull_request_target`).not.toContain('pull_request_target')
      expect(text, `${file} 禁止使用 write-all 权限`).not.toMatch(/permissions:\s*write-all/)
    }
  })

  it('所有声明 runs-on 的 Job 必须设置合理 timeout-minutes（1..60）', () => {
    for (const file of workflowFiles) {
      const text = readFileSync(join(workflowsDir, file), 'utf8')
      const jobs = parseJobBlocks(text)
      expect(jobs.length, `${file} 未解析出任何 job`).toBeGreaterThan(0)
      for (const job of jobs) {
        if (!/^ {4}runs-on:/m.test(job.body)) continue
        const match = /^ {4}timeout-minutes:\s*(\d+)\s*$/m.exec(job.body)
        expect(match, `${file}#${job.name} 缺少 timeout-minutes`).toBeTruthy()
        const minutes = Number(match?.[1] ?? 0)
        expect(minutes, `${file}#${job.name} timeout-minutes=${minutes} 超出 1..60 范围`).toBeGreaterThanOrEqual(1)
        expect(minutes, `${file}#${job.name} timeout-minutes=${minutes} 超出 1..60 范围`).toBeLessThanOrEqual(60)
      }
    }
  })

  it('所有第三方 Action 引用均锁定完整 40 位 Commit SHA', () => {
    for (const file of workflowFiles) {
      const text = readFileSync(join(workflowsDir, file), 'utf8')
      for (const line of text.split(/\r?\n/)) {
        const match = /^\s*(?:-\s*)?uses:\s*(\S+)/.exec(line)
        if (!match) continue
        const ref = match[1].replace(/^['"]|['"]$/g, '')
        if (ref.startsWith('./')) continue
        expect(ref, `${file} 存在未锁定 40 位 SHA 的 Action 引用：${ref}`).toMatch(/@[0-9a-f]{40}$/)
      }
    }
  })

  it('e2e.yml 的 full matrix 分片与 ci-report.mjs requiredGroups / run-e2e.mjs 保持一致', () => {
    const e2eYml = readFileSync(join(workflowsDir, 'e2e.yml'), 'utf8')
    const matrixMatch = /e2e-full:[\s\S]*?group:\s*\[([^\]]+)\]/.exec(e2eYml)
    expect(matrixMatch, 'e2e.yml 缺少 e2e-full matrix.group 定义').toBeTruthy()
    const matrixGroups = (matrixMatch?.[1] ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)

    const ciReport = readFileSync(join(extensionRoot, 'scripts/ci/ci-report.mjs'), 'utf8')
    const reqMatch = /const requiredGroups = \[([^\]]+)\]/.exec(ciReport)
    expect(reqMatch, 'ci-report.mjs 缺少 requiredGroups 定义').toBeTruthy()
    const requiredFullGroups = (reqMatch?.[1] ?? '')
      .split(',')
      .map(s => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
      .filter(name => name !== 'legacy')

    expect(matrixGroups.sort()).toEqual(requiredFullGroups.sort())

    const runE2e = readFileSync(join(extensionRoot, 'scripts/ci/run-e2e.mjs'), 'utf8')
    expect(runE2e).toContain('GROUPS[\'full-lifetime\']')
    expect(runE2e).toContain('GROUPS[`full-functional-${i + 1}`]')
  })
})
