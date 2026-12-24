import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5178,
    proxy: {
      '/api': 'http://127.0.0.1:8790',
      '/healthz': 'http://127.0.0.1:8790',
      '/readyz': 'http://127.0.0.1:8790',
    },
  },
})
