import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { copyManifestPlugin, resolveBuildProfile } from './vite.manifest.ts'
import { buildTrialSandboxPlugin } from './vite.trial-sandbox.ts'

const root = import.meta.dirname

export default defineConfig(({ mode }) => {
  const profile = resolveBuildProfile(mode)
  return {
    base: './',
    server: { fs: { allow: [resolve(root, '..')] } },
    publicDir: resolve(root, '../public'),
    plugins: [vue(), copyManifestPlugin(profile), buildTrialSandboxPlugin(profile)],
    define: {
      __PATMAIL_ENABLE_E2E_TEST_HOOKS__: JSON.stringify(profile.enableE2eTestHooks),
    },
    worker: {
      format: 'es',
      // PDF.js also imports the worker module on the main thread if a Worker cannot start.
      plugins: () => [{
        name: 'preserve-pdf-worker-exports',
        options(options) {
          return { ...options, preserveEntrySignatures: 'strict' }
        },
      }],
    },
    build: {
      outDir: profile.outDir,
      emptyOutDir: true,
      ...(profile.target ? { target: profile.target, cssTarget: profile.target } : {}),
      // 插件在本机 unpacked 加载，体积不影响运行；文档、mermaid 图表和 sql.js
      // 本来就是整包进来的，拆不薄，这里只把 "chunk 过大" 的提示关掉。
      chunkSizeWarningLimit: 5120,
      rollupOptions: {
        input: {
          popup: resolve(root, 'src/popup/index.html'),
          background: resolve(root, 'src/background/index.ts'),
          app: resolve(root, 'app.html')
        },
        output: {
          entryFileNames: '[name].js',
          chunkFileNames: 'chunks/[name]-[hash].js',
          assetFileNames: 'assets/[name][extname]'
        }
      }
    }
  }
})
