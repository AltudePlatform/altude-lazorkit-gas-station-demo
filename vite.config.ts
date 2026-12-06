import { existsSync, readFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import { createDemoProxy } from './server/proxy'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const proxy = createDemoProxy(env.ALTUDE_API_KEY?.trim() ?? '')
  const cert = '.env.localhost.pem'
  const key = '.env.localhost.key'
  const https = existsSync(cert) && existsSync(key)
    ? { cert: readFileSync(cert), key: readFileSync(key) }
    : undefined
  const local = { host: 'localhost', port: 5000, strictPort: true, https }
  return {
    plugins: [react(), {
      name: 'local-altude-demo',
      configureServer: server => { server.middlewares.use(proxy) },
      configurePreviewServer: server => { server.middlewares.use(proxy) },
    }],
    define: { global: 'globalThis' },
    server: local,
    preview: local,
  }
})
