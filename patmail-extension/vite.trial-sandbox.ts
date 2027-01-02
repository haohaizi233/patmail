import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build, type Plugin } from 'vite'
import type { BuildProfile } from './vite.manifest.ts'

const root = import.meta.dirname

const SANDBOX_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>PatMail Trial Sandbox</title>
  </head>
  <body>
    <script src="./trial-sandbox.js"></script>
  </body>
</html>
`

/**
 * Builds the Phase 14.8 MV3 sandbox page as a fully self-contained classic IIFE
 * containing an inline classic Blob Worker string.
 *
 * Why NOT ES modules?
 * Inside an MV3 opaque-origin ("null") sandbox iframe, <script type="module" crossorigin>
 * and { type: 'module' } Workers trigger CORS requests with Origin: null, which Chromium's
 * chrome-extension:// loader rejects before any script runs.
 */
export function buildTrialSandboxPlugin(profile: BuildProfile): Plugin {
  let built = false
  return {
    name: 'build-trial-sandbox',
    apply: 'build',
    async closeBundle() {
      if (built) return
      built = true

      const target = profile.target ?? 'es2022'
      const workerResult = await build({
        configFile: false,
        logLevel: 'silent',
        define: {
          __PATMAIL_ENABLE_E2E_TEST_HOOKS__: JSON.stringify(profile.enableE2eTestHooks),
        },
        build: {
          write: false,
          emptyOutDir: false,
          target,
          lib: {
            entry: resolve(root, 'src/app/workflow-trials/trial-worker.ts'),
            name: 'PatMailTrialWorker',
            formats: ['iife'],
            fileName: () => 'trial-worker.js',
          },
          rollupOptions: {
            output: {
              inlineDynamicImports: true,
            },
          },
        },
      })

      const outputs = Array.isArray(workerResult) ? workerResult : [workerResult]
      let workerCode = ''
      for (const out of outputs) {
        if ('output' in out) {
          for (const chunk of out.output) {
            if (chunk.type === 'chunk') {
              workerCode = chunk.code
              break
            }
          }
        }
      }
      if (!workerCode) {
        throw new Error('Failed to bundle self-contained PatMailTrialWorker IIFE.')
      }

      const outDir = resolve(root, profile.outDir)
      await build({
        configFile: false,
        logLevel: 'silent',
        define: {
          __PATMAIL_TRIAL_WORKER_CODE__: JSON.stringify(workerCode),
        },
        build: {
          outDir,
          emptyOutDir: false,
          target,
          lib: {
            entry: resolve(root, 'src/app/workflow-trials/sandbox-entry.ts'),
            name: 'PatMailTrialSandbox',
            formats: ['iife'],
            fileName: () => 'trial-sandbox.js',
          },
          rollupOptions: {
            output: {
              inlineDynamicImports: true,
            },
          },
        },
      })

      mkdirSync(outDir, { recursive: true })
      writeFileSync(resolve(outDir, 'trial-sandbox.html'), SANDBOX_HTML, 'utf8')
    },
  }
}
