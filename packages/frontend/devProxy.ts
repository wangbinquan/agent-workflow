import type { ProxyOptions } from 'vite'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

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
      console.log('[vite] waiting for daemon to publish .daemon.info …')
      logged = true
    }
    syncSleep(250)
  }
  console.warn(`[vite] daemon never appeared, falling back to ${DEFAULT_DAEMON_TARGET}`)
  return DEFAULT_DAEMON_TARGET
}

/**
 * RFC-632 / RFC-635: Production `vite build` never serves a dev proxy and must never
 * block 30s waiting for `.daemon.info`. Only `command === 'serve'` probes it.
 * Lives in `devProxy.ts` (zero runtime Vite dependency) so backend slim-install tests
 * can import it without `packages/frontend/node_modules`.
 */
export function resolveViteDaemonTarget(
  command: 'serve' | 'build',
  probe: () => string = resolveDaemonTarget,
): string {
  if (command !== 'serve') return DEFAULT_DAEMON_TARGET
  const daemonTarget = probe()
  console.log(`[vite] proxying /api and /ws → ${daemonTarget}`)
  return daemonTarget
}

/**
 * The dev server's proxy to the daemon. `xfwd` forwards the browser-facing
 * host: without `publicBaseUrl` the daemon builds OIDC redirect URIs from
 * `X-Forwarded-Host`, and Vite's string shorthand rewrites `Host` to the
 * daemon's address while forwarding nothing, so the login page's
 * identity-provider button returned the browser to the daemon port, which
 * serves no pages in dev (2026-10-29).
 */
export function daemonProxy(target: string): Record<string, ProxyOptions> {
  return {
    '/api': { target, changeOrigin: true, xfwd: true },
    '/ws': { target, ws: true, changeOrigin: true },
  }
}
