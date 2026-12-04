import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import { createDemoProxy } from './server/proxy'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const proxy = createDemoProxy(env.ALTUDE_API_KEY?.trim() ?? '')
  return {
    plugins: [react(), {
      name: 'local-altude-demo',
      configureServer: server => { server.middlewares.use(proxy) },
      configurePreviewServer: server => { server.middlewares.use(proxy) },
    }],
    define: { global: 'globalThis' },
    server: { host: 'localhost', port: 5000, strictPort: true },
    preview: { host: 'localhost', port: 5000, strictPort: true },
  }
})
