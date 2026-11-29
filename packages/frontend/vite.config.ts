import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { daemonProxy } from './devProxy'

const here = path.dirname(fileURLToPath(import.meta.url))
const appHome = process.env.AGENT_WORKFLOW_HOME ?? path.join(homedir(), '.agent-workflow')
const infoPath = path.join(appHome, '.daemon.info')

export const DEFAULT_DAEMON_TARGET = 'http://127.0.0.1:7456'

// The root dev launcher starts Vite after backend health succeeds. Standalone
// package dev still resolves its proxy target once at config-load time; reading
// .daemon.info before the daemon has (re)written it, it would lock onto the
// hardcoded fallback (port 7456) for the whole session even though the daemon
// is actually on a different port. We block here until the file exists AND
// its recorded pid is a live process — that means the info is current — then
// trust it. Sync sleep via Atomics.wait so we don't peg the CPU.
function syncSleep(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, ms)
}

function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readDaemonTarget(): string | null {
  try {
    if (!existsSync(infoPath)) return null
    const info = JSON.parse(readFileSync(infoPath, 'utf-8')) as {
      pid?: number
      host?: string
      port?: number
      url?: string
    }
    if (typeof info.pid !== 'number' || !pidAlive(info.pid)) return null
    if (typeof info.url === 'string' && info.url !== '') {
      return info.url.replace(/\/$/, '')
    }
    if (typeof info.host === 'string' && typeof info.port === 'number') {
      return `http://${info.host}:${info.port}`
    }
    return null
  } catch {
    return null
  }
}

function resolveDaemonTarget(): string {
  const deadline = Date.now() + 30_000
  let logged = false
  while (Date.now() < deadline) {
    const target = readDaemonTarget()
    if (target) return target
    if (!logged) {
      // eslint-disable-next-line no-console
      console.log('[vite] waiting for daemon to publish .daemon.info …')
      logged = true
    }
    syncSleep(250)
  }
  // eslint-disable-next-line no-console
  console.warn(`[vite] daemon never appeared, falling back to ${DEFAULT_DAEMON_TARGET}`)
  return DEFAULT_DAEMON_TARGET
}

/**
 * RFC-632: Production `vite build` never serves a dev proxy and must never
 * block 30s waiting for `.daemon.info`. Only `command === 'serve'` probes it.
 */
export function resolveViteDaemonTarget(
  command: 'serve' | 'build',
  probe: () => string = resolveDaemonTarget,
): string {
  if (command !== 'serve') return DEFAULT_DAEMON_TARGET
  const daemonTarget = probe()
  // eslint-disable-next-line no-console
  console.log(`[vite] proxying /api and /ws → ${daemonTarget}`)
  return daemonTarget
}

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
