import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '../../..')
const workflowPath = (name: string) => join(root, '..', '.github', 'workflows', name)
const readWorkflow = (name: string) => readFileSync(workflowPath(name), 'utf8')

interface ProfilesDoc {
  schemaVersion: number
  profiles: Record<string, { description: string; required: string[]; authority: Record<string, string[]> }>
  checks: Record<string, { label: string; description: string }>
}

const profilesDoc: ProfilesDoc = JSON.parse(readFileSync(join(root, 'ci', 'gate-profiles.json'), 'utf8')) as ProfilesDoc

// 工作流内的 job 键（两空格缩进）：过滤掉顶层 on/permissions/concurrency/env 等标量键。
const jobKeys = (text: string) =>
  [...text.matchAll(/^ {2}([a-z][a-z0-9_-]*):\s*$/gm)].map(match => match[1]).filter(name => !['on', 'permissions', 'concurrency', 'env', 'defaults'].includes(name))

describe('Gate Profile 契约（P1-04 / Phase 6.5）', () => {
  it('四套 Profile 齐全且必需检查都注册在 checks 表', () => {
    expect(Object.keys(profilesDoc.profiles).sort()).toEqual(['FAST', 'FULL', 'RELEASE', 'SECURITY'])
    for (const [name, def] of Object.entries(profilesDoc.profiles)) {
      expect(def.required.length, `${name} 必需检查不能为空`).toBeGreaterThan(0)
      for (const check of def.required) {
        expect(profilesDoc.checks[check], `${name} 的必需检查 ${check} 未在 checks 注册`).toBeTruthy()
      }
      for (const [check, jobs] of Object.entries(def.authority)) {
        expect(profilesDoc.checks[check], `authority 引用了未注册检查 ${check}`).toBeTruthy()
        expect(jobs.length, `${check} 的 authority 不能为空`).toBeGreaterThan(0)
      }
    }
  })

  it('每个必需检查都有 authority（不允许无来源放行）', () => {
    for (const [name, def] of Object.entries(profilesDoc.profiles)) {
      for (const check of def.required) {
        expect(def.authority[check], `${name}/${check} 缺少 authority 映射`).toBeTruthy()
      }
    }
  })

  it('工作流漂移检测：Profile 与实际工作流一致', () => {
    const expectations: Array<{ profile: string; workflow: string; gateJob: string }> = [
      { profile: 'FAST', workflow: 'ci.yml', gateJob: 'ci-gate' },
      { profile: 'FULL', workflow: 'e2e.yml', gateJob: 'e2e-gate' },
      { profile: 'SECURITY', workflow: 'security.yml', gateJob: 'security-gate' },
      { profile: 'RELEASE', workflow: 'release-check.yml', gateJob: 'release-check' },
    ]
    for (const { profile, workflow, gateJob } of expectations) {
      const text = readWorkflow(workflow)
      expect(jobKeys(text), `${workflow} 缺少 gate job ${gateJob}`).toContain(gateJob)
      expect(text, `${workflow} 未调用 ${profile} 汇总门禁`).toContain(`--profile=${profile}`)
    }
  })

  it('authority 的 job 实例必须真实存在于对应工作流（含 matrix 显式命名）', () => {
    const workflowOfProfile: Record<string, string> = {
      FAST: 'ci.yml',
      FULL: 'e2e.yml',
      SECURITY: 'security.yml',
      RELEASE: 'release-check.yml',
    }
    for (const [profile, def] of Object.entries(profilesDoc.profiles)) {
      const text = readWorkflow(workflowOfProfile[profile])
      const jobs = new Set(jobKeys(text))
      // matrix 实例名（如 checks-static / e2e-full-functional）来自 EVIDENCE_JOB_INSTANCE 模板；
      // 从工作流文本里提取全部模板展开值。
      const declaredInstances = [...text.matchAll(/EVIDENCE_JOB_INSTANCE:\s*(\S+)/g)].flatMap(match =>
        match[1].includes('${{') ? [] : [match[1]],
      )
      const matrixTemplates = [...text.matchAll(/EVIDENCE_JOB_INSTANCE:\s*(.*\$\{\{[^}]+\}.*)/g)].map(match => match[1])
      for (const [check, instances] of Object.entries(def.authority)) {
        for (const instance of instances) {
          if (jobs.has(instance)) continue
          if (declaredInstances.includes(instance)) continue
          // matrix 模板实例：允许名称以模板前缀开头（e2e-full- / checks- / vitest-shard-）
          const prefixMatch = matrixTemplates.some(template => {
            const prefix = template.split('${{')[0].trim()
            return prefix.length > 0 && instance.startsWith(prefix)
          })
          expect(prefixMatch, `${profile}/${check} 的 authority 实例 ${instance} 在 ${workflowOfProfile[profile]} 中不存在`).toBe(true)
        }
      }
    }
  })

  it('matrix Job 必须显式设置 EVIDENCE_JOB_INSTANCE（不得依赖 GITHUB_JOB 唯一性）', () => {
    const e2e = readWorkflow('e2e.yml')
    for (const matrixJob of ['checks', 'e2e-full', 'coverage-shard']) {
      const jobBody = e2e.slice(e2e.indexOf(`  ${matrixJob}:`), e2e.indexOf(`  ${matrixJob}:`) + 2000)
      expect(jobBody, `${matrixJob} 必须设置 EVIDENCE_JOB_INSTANCE`).toContain('EVIDENCE_JOB_INSTANCE')
    }
  })

  it('门禁下载必须命名空间隔离（merge-multiple: false）', () => {
    for (const workflow of ['ci.yml', 'e2e.yml', 'security.yml']) {
      const text = readWorkflow(workflow)
      const downloadBlocks = [...text.matchAll(/download-artifact[\s\S]{0,400}?path:/g)].map(match => match[0])
      const gateDownload = downloadBlocks.find(block => block.includes('pattern: report-*'))
      expect(gateDownload, `${workflow} 缺少 report-* 下载`).toBeTruthy()
      expect(gateDownload, `${workflow} 的 report-* 下载必须显式 merge-multiple: false`).toContain('merge-multiple: false')
    }
  })

  it('E2E 组报告必须携带证据身份（run-e2e 写入 identity 块）', () => {
    const runE2e = readFileSync(join(root, 'scripts/ci/run-e2e.mjs'), 'utf8')
    expect(runE2e).toContain('buildEvidenceContext')
    expect(runE2e).toContain('identityBlock')
  })

  it('Vitest 分片证据链存在（shard 证据 + 完整性校验 + 覆盖率门禁证据）', () => {
    const evidence = readFileSync(join(root, 'scripts/ci/vitest-evidence.mjs'), 'utf8')
    expect(evidence).toContain('--shard')
    expect(evidence).toContain('--merged')
    expect(evidence).toContain('--coverage-gate')
    expect(evidence).toContain('相互覆盖')
    const e2e = readWorkflow('e2e.yml')
    expect(e2e).toContain('vitest-evidence.mjs --shard')
    expect(e2e).toContain('vitest-evidence.mjs --merged')
    expect(e2e).toContain('vitest-evidence.mjs --coverage-gate')
  })
})
