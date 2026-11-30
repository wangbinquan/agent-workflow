import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { daemonProxy, DEFAULT_DAEMON_TARGET, resolveViteDaemonTarget } from './devProxy'

export { DEFAULT_DAEMON_TARGET, resolveViteDaemonTarget }

const here = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig(({ command }) => {
  const daemonTarget = resolveViteDaemonTarget(command)
  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@': path.resolve(here, 'src'),
      },
    },
    server: {
      port: 5174,
      strictPort: true,
      proxy: daemonProxy(daemonTarget),
    },
  }
})
