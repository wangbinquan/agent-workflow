// RFC-379 also locks the canonical lifecycle order of every real spawned SQLite daemon.
import { DAEMON_BOOT_STEPS } from '../src/bootstrap/daemonLifecycleProgram'
import { DEMO_AGENT_ID } from '../src/modules/resource-catalog/composition/demoResourceCatalogSeed'
// RFC-226 regression: OpenCode is an optional runtime. Daemon startup must
// neither execute its configured binary nor fail because that binary is
// missing/incompatible; version admission belongs to explicit runtime checks.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyConfigPatch, loadConfig } from '../src/platform/configuration/fileConfiguration'
import { statMetadataIsAuthoritative } from '@/platform/execution/local/fileTrust'
import { eventually } from './helpers/eventually'
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'

// Tests 1-3 share one daemon and complete the RFC-221 bootstrap handoff in
// beforeAll, avoiding the ~400ms spawn-to-ready cost three times. The config-PUT
// test runs LAST because it mutates config; lifecycle tests keep independent
// per-test daemons below.
describe('daemon start — HTTP contract on a shared bootstrapped daemon (M1 P-1-01..P-1-04)', () => {
  let tmp: string
  let child: ReturnType<typeof spawnDaemon>
  let url: string
  let token: string
  let sessionToken: string

  // 钩子预算必须**大于它体内 await 的那个 deadline**——否则内层的预算永远用不上。
  // 这个 beforeAll 里 `waitForReady(child.stdout, 10_000)` 自带 10s，而 bun 的钩子默认只有
  // **5s**，于是 macOS runner 一慢就是钩子先死：报出来是 `(unnamed)` + 耗时 ≈5000ms，看不出
  // 是哪一步（W41 一次、2026-09-11 CI macOS shard 6 又一次；下面的 stage 打点就是上次为定位加的，
  // 这次打到 `operation-04-enter` 就断了，`operation-04` 正是 waitForReady）。
  // 文件里其余 `waitForReady(…, 10_000)` 的调用方都在带 15s–30s 显式超时的 test 里，只有这个
  // 钩子一直吃默认值。给足 60s：本来就只在真的起不来时才会用到，起得来时一秒都不多花。
  beforeAll(async () => {
    // W41 macOS reported a 5002.62 ms hook timeout; record only existing operation progress.
    const setupStartedAt = (() => {
      try {
        return performance.now()
      } catch {
        return undefined
      }
    })()
    const reportSetupStage = (stage: string): void => {
      try {
        if (setupStartedAt === undefined) return
        console.error(
          `[daemon-start setup] ${stage} elapsedMs=${(performance.now() - setupStartedAt).toFixed(2)}`,
        )
      } catch {
        // Diagnostic failures must not replace the original setup result.
      }
    }

    reportSetupStage('operation-01-enter')
    tmp = mkdtempSync(join(tmpdir(), 'aw-daemon-'))
    reportSetupStage('operation-01-complete')

    reportSetupStage('operation-02-enter')
    const env = { ...(process.env as Record<string, string>), AGENT_WORKFLOW_HOME: tmp }
    reportSetupStage('operation-02-complete')

    reportSetupStage('operation-03-enter')
    child = spawnDaemon(env)
    reportSetupStage('operation-03-complete')
    reportSetupStage('operation-04-enter')
    ;({ url, token } = await waitForReady(child.stdout, 10_000))
    reportSetupStage('operation-04-complete')

    // RFC-221: the daemon token is bootstrap-only. Complete the one-way
    // handoff once, then exercise the normal API contract with an admin
    // session rather than relying on a credential that must now be retired.
    reportSetupStage('operation-05-enter')
    const bootstrap = await fetch(`${url}api/auth/bootstrap/admin`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        username: 'daemon-test-admin',
        displayName: 'Daemon test admin',
        password: 'correctPassword123',
      }),
    })
    reportSetupStage('operation-05-complete')

    reportSetupStage('operation-06-enter')
    if (bootstrap.status !== 201) {
      throw new Error(`bootstrap admin failed: ${bootstrap.status} ${await bootstrap.text()}`)
    }
    reportSetupStage('operation-06-complete')

    reportSetupStage('operation-07-enter')
    const login = await fetch(`${url}api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'daemon-test-admin',
        password: 'correctPassword123',
      }),
    })
    reportSetupStage('operation-07-complete')

    reportSetupStage('operation-08-enter')
    if (login.status !== 200) {
      throw new Error(`admin login failed: ${login.status} ${await login.text()}`)
    }
    reportSetupStage('operation-08-complete')

    reportSetupStage('operation-09-enter')
    ;({ sessionToken } = (await login.json()) as { sessionToken: string })
    reportSetupStage('operation-09-complete')
  }, 60_000)

  afterAll(async () => {
    child.kill('SIGTERM')
    await child.exited
    rmSync(tmp, { recursive: true, force: true })
  }, 30_000)

  test('serves /health with full schema after successful startup', async () => {
    // /health is public and returns the full schema per design.md §4.2.2.
    const res = await fetch(`${url}health`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.opencodeVersion).toBeNull()
    expect(typeof body.dbVersion).toBe('number')
    expect(typeof body.uptime).toBe('number')
    expect(body.runningTasks).toBe(0)
    // Token sanity-check just to use the variable (auth covered below).
    expect(token).toMatch(/^[0-9a-f]{64}$/)
  })

  test('/api/* unauthorized returns 401; route-not-found also uses standard schema', async () => {
    const unauthRes = await fetch(`${url}api/whoami`)
    expect(unauthRes.status).toBe(401)
    const unauth = (await unauthRes.json()) as Record<string, unknown>
    expect(unauth.code).toBe('unauthorized')

    const retired = await fetch(`${url}api/whoami`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(retired.status).toBe(401)

    const okRes = await fetch(`${url}api/whoami`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    })
    expect(okRes.status).toBe(200)

    const nfRes = await fetch(`${url}api/no-such-route`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    })
    expect(nfRes.status).toBe(404)
    const nf = (await nfRes.json()) as Record<string, unknown>
    expect(nf.code).toBe('route-not-found')
  })

  // `rfc307-demo-seed` offers the samples itself; that the daemon does so was watched by nothing (RFC-739).
  test('a new installation has the samples: the agent, and a template staffed with it', async () => {
    const read = async (path: string) => {
      const headers = { Authorization: `Bearer ${sessionToken}` }
      return (await (await fetch(`${url}api/${path}`, { headers })).json()) as unknown
    }
    expect(await read('agents')).toContainEqual(expect.objectContaining({ id: DEMO_AGENT_ID }))
    expect(await read('capability-templates')).toEqual([
      expect.objectContaining({ agentBySlot: { reviewer: DEMO_AGENT_ID } }),
    ])
  })

  // Implementation gate of RFC-739: these steps could be lost, or taken by the session as well (only a session that a
  // provider switch moves to takes its own), and nothing noticed.
  test('the last steps of a start are taken after it answers, and once', async () => {
    const log = () => readFileSync(join(tmp, 'logs', 'daemon.log'), 'utf8')
    const said = (text: string) => log().split(text).length - 1
    const verified = 'boot snapshot reverify verified='
    // The start does not wait for the verification; a new installation has nothing to verify, so it is soon done.
    await eventually(
      async () => said(verified),
      (times) => times > 0,
      { what: verified },
    )
    const hint = 'first multi-user run? create your admin'
    expect([said('listening url='), said(verified), said(hint)]).toEqual([1, 1, 1])
    for (const step of [verified, hint])
      expect(log().indexOf(step)).toBeGreaterThan(log().indexOf('listening url='))
  })

  // LAST: mutates config (PUT). Keep after the read-only tests above.
  test('GET /api/config returns full DEFAULT_CONFIG; PUT merges patch', async () => {
    const auth = { Authorization: `Bearer ${sessionToken}` }

    // Initial GET.
    const getRes = await fetch(`${url}api/config`, { headers: auth })
    expect(getRes.status).toBe(200)
    const cfg = (await getRes.json()) as Record<string, unknown>
    expect(cfg.$schema_version).toBe(1)
    expect(cfg.maxConcurrentNodes).toBe(4)
    expect(cfg.bindHost).toBe('127.0.0.1')
    expect(cfg.theme).toBe('system')
    expect(cfg.language).toBe('zh-CN')

    // RFC-224 validates the complete merged system-agent execution policy on
    // every config write. RFC-239's change-narrative agent has no legacy model
    // field and inherits the default runtime, so first make that runtime an
    // explicit valid profile instead of relying on OpenCode's implicit model.
    const runtimeRes = await fetch(`${url}api/runtimes/opencode`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test/model' }),
    })
    expect(runtimeRes.status).toBe(200)

    // PUT a patch — change theme + maxConcurrentNodes. Keep the three
    // transitional legacy model fields explicit as part of this fixture.
    const putRes = await fetch(`${url}api/config`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        theme: 'dark',
        maxConcurrentNodes: 8,
        memoryDistillModel: 'test/model',
        commitPushModel: 'test/model',
        mergeAgentModel: 'test/model',
      }),
    })
    expect(putRes.status).toBe(200)
    const updated = (await putRes.json()) as Record<string, unknown>
    expect(updated.theme).toBe('dark')
    expect(updated.maxConcurrentNodes).toBe(8)
    expect(updated.bindHost).toBe('127.0.0.1') // preserved

    // GET again confirms persistence.
    const reread = (await (await fetch(`${url}api/config`, { headers: auth })).json()) as Record<
      string,
      unknown
    >
    expect(reread.theme).toBe('dark')
    expect(reread.maxConcurrentNodes).toBe(8)

    // Invalid patch — wrong type.
    const badRes = await fetch(`${url}api/config`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ maxConcurrentNodes: -1 }),
    })
    expect(badRes.status).toBe(422)
    const badBody = (await badRes.json()) as Record<string, unknown>
    expect(badBody.ok).toBe(false)
    expect(badBody.code).toBe('config-invalid')
  })
})

// Lifecycle tests need independent daemon processes (restart / second-instance
// lock), so they keep a fresh home + their own spawns per test, bounded to 3
// concurrent lifecycle daemons to avoid runner contention.
describe('daemon start — lifecycle (per-test daemon)', () => {
  const MAX_CONCURRENT_LIFECYCLE = 3
  let activeLifecycle = 0
  const waitingLifecycle: Array<() => void> = []

  async function withTempHome<T>(
    fn: (tmp: string, env: Record<string, string>) => Promise<T>,
  ): Promise<T> {
    while (activeLifecycle >= MAX_CONCURRENT_LIFECYCLE) {
      await new Promise<void>((resolveWait) => waitingLifecycle.push(resolveWait))
    }
    activeLifecycle++
    const tmp = mkdtempSync(join(tmpdir(), 'aw-daemon-'))
    const env = { ...(process.env as Record<string, string>), AGENT_WORKFLOW_HOME: tmp }
    try {
      return await fn(tmp, env)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
      activeLifecycle--
      waitingLifecycle.shift()?.()
    }
  }

  // Two full daemon boots, and each `waitForReady` below already grants ten
  // seconds — so the case declared a twenty-second intent inside bun's default
  // five, and those inner budgets could never be reached. It passed only while
  // boots were fast; on a macOS runner hosting four shards, two boots (each
  // running migrations and writing a pre-migration backup) exceed five seconds
  // and it died at 5029ms with the daemon still starting.
  //
  // Raising the budget is right HERE because nothing about the assertion is
  // time-dependent: the token either survives a restart or it does not. That is
  // the distinction between a timeout caused by a race (never paper over it)
  // and one caused by work that outgrew its allowance.
  test.concurrent(
    'token + config persist across daemon restarts',
    async () => {
      await withTempHome(async (tmp, env) => {
        let token1: string
        {
          const child = spawnDaemon(env)
          try {
            ;({ token: token1 } = await waitForReady(child.stdout, 25_000))
          } finally {
            child.kill('SIGTERM')
            await child.exited
          }
        }
        {
          const child = spawnDaemon(env)
          try {
            const { token: token2 } = await waitForReady(child.stdout, 25_000)
            expect(token2).toBe(token1)
          } finally {
            child.kill('SIGTERM')
            await child.exited
          }
        }

        // Token file mode preserved across restarts.
        const tokenFile = join(tmp, 'token')
        expect(existsSync(tokenFile)).toBe(true)
        // RFC-254 T32: same reasoning as `auth-token.test.ts` — on Windows `chmod`
        // is a no-op and `stat` synthesizes 0o666 for everything, so 0o600 is not a
        // fact about this file there. What this assertion is really for — that a
        // restart PRESERVES the token file rather than recreating it wide open — is
        // asserted on both platforms by pinning whichever value the platform can
        // actually report.
        expect(statSync(tokenFile).mode & 0o777).toBe(
          statMetadataIsAuthoritative(process.platform) ? 0o600 : 0o666,
        )

        // Daemon log accumulated info.
        const logFile = join(tmp, 'logs', 'daemon.log')
        expect(existsSync(logFile)).toBe(true)
        const logged = readFileSync(logFile, 'utf-8')
        expect(logged).toContain('lock acquired')
        expect(logged).not.toContain('opencode probe ok')
        expect(logged).toContain('db ready')
      })
    },
    60_000,
  )

  test.concurrent(
    'missing OpenCode binary does not block startup and health reports not probed',
    async () => {
      await withTempHome(async (tmp, env) => {
        const configPath = join(tmp, 'config.json')
        loadConfig(configPath)
        applyConfigPatch(configPath, { opencodePath: join(tmp, 'missing-opencode') })

        const child = spawnDaemon(env)
        try {
          const { url } = await waitForReady(child.stdout, 25_000)
          const res = await fetch(`${url}health`)
          expect(res.status).toBe(200)
          const health = (await res.json()) as { opencodeVersion: string | null }
          expect(health.opencodeVersion).toBeNull()
        } finally {
          try {
            child.kill('SIGTERM')
          } catch {
            /* child may already have exited on a regression */
          }
          await child.exited
        }
      })
      // 预算必须**大于**自己内部那个 `waitForReady(…, 10_000)`：这一条此前跑在 bun 的 5s
      // 默认预算上，于是「daemon 起得够快」才过——macOS 分片上 2026-09-12 实红两条。
    },
    60_000,
  )

  test.concurrent(
    'startup never executes a configured OpenCode binary, regardless of reported version',
    async () => {
      await withTempHome(async (tmp, env) => {
        const marker = join(tmp, 'opencode-was-executed')
        const poison = join(tmp, 'poison-opencode')
        writeFileSync(
          poison,
          `#!/bin/sh
: > "$RFC226_OPENCODE_MARKER"
printf '%s\\n' 'stub-opencode custom-build'
`,
        )
        chmodSync(poison, 0o755)
        const configPath = join(tmp, 'config.json')
        loadConfig(configPath)
        applyConfigPatch(configPath, { opencodePath: poison })

        const child = spawnDaemon({ ...env, RFC226_OPENCODE_MARKER: marker })
        try {
          await waitForReady(child.stdout, 25_000)
          expect(existsSync(marker)).toBe(false)
        } finally {
          try {
            child.kill('SIGTERM')
          } catch {
            /* child may already have exited on a regression */
          }
          await child.exited
        }
      })
    },
    60_000,
  )

  // The readiness helper intentionally allows a loaded daemon boot ten
  // seconds. Bun's five-second default must not preempt that contract before
  // the second process can exercise the already-held lock.
  test.concurrent(
    'a second daemon start is rejected while the first holds the lock',
    async () => {
      await withTempHome(async (_tmp, env) => {
        const first = spawnDaemon(env)
        try {
          await waitForReady(first.stdout, 25_000)

          const second = spawnDaemon(env)
          const exitCode = await second.exited
          expect(exitCode).toBe(1)
          const stderr = await new Response(second.stderr).text()
          expect(stderr).toContain('another daemon is already running')
          expect(stderr).toContain(`PID ${first.pid ?? -1}`)
        } finally {
          first.kill('SIGTERM')
          await first.exited
        }
      })
    },
    60_000,
  )

  test.concurrent(
    'a dev watcher start cannot replace a regular daemon',
    async () => {
      await withTempHome(async (_tmp, env) => {
        const first = spawnDaemon(env)
        try {
          const { url } = await waitForReady(first.stdout, 25_000)

          const second = spawnDaemon({ ...env, AGENT_WORKFLOW_DEV_LOCK_HANDOFF_MS: '3000' })
          expect(await second.exited).toBe(1)
          expect(await new Response(second.stderr).text()).toContain(
            'another daemon is already running',
          )

          // Probing a regular owner's control endpoint must not send it a shutdown
          // request as a side effect of starting the development command.
          expect((await fetch(`${url}health`)).status).toBe(200)
        } finally {
          first.kill('SIGTERM')
          await first.exited
        }
      })
      // 它自己起两个 daemon 进程、`waitForReady` 一条就给到 10s、handoff 又是 3s——
      // 内部等待之和早就超过 bun 默认的 5s 总预算，漏写显式预算纯属疏忽（同文件邻近
      // 三条分别写着 30s / 20s / 15s）。CI run 33589653435（macos shard 3/4）咬到 5013ms。
    },
    60_000,
  )

  // CI 37761392727: shutdown was accepted, but the test-only 3s handoff
  // expired before the prior generation released its lock. Use the package dev
  // command's 35s handoff. The replacement readiness wait includes that handoff
  // plus its original 10s boot; the first readiness wait stays at 10s.
  // The 60s case budget also covers cleanup; original exit/health assertions stay.
  test.concurrent(
    'dev watcher replacement drains the previous generation before taking its lock',
    async () => {
      await withTempHome(async (_tmp, env) => {
        const devEnv = { ...env, AGENT_WORKFLOW_DEV_LOCK_HANDOFF_MS: '35000' }
        const first = spawnDaemon(devEnv)
        let second: ReturnType<typeof spawnDaemon> | undefined
        try {
          await waitForReady(first.stdout, 20_000)
          second = spawnDaemon(devEnv)

          // Bun --watch does not retire the old generation until its replacement
          // is ready. The replacement must therefore request the old dev daemon's
          // normal graceful shutdown itself; waiting for Bun creates a deadlock.
          const [firstExitCode, { url }] = await Promise.all([
            first.exited,
            waitForReady(second.stdout, 45_000),
          ])
          expect(firstExitCode).toBe(0)
          const health = await fetch(`${url}health`)
          expect(health.status).toBe(200)
        } finally {
          try {
            first.kill('SIGTERM')
          } catch {
            /* already stopped */
          }
          await first.exited
          if (second !== undefined) {
            try {
              second.kill('SIGTERM')
            } catch {
              /* old behavior exits before the handoff */
            }
            await second.exited
          }
        }
      })
    },
    75_000,
  )
})

// --- helpers ---

function spawnDaemon(env: Record<string, string>) {
  return Bun.spawn({
    cmd: [...resolveBackendCliCommand({ env }), 'start', '--port', '0'],
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'pipe',
  })
}

async function waitForReady(
  stdout: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<{ url: string; token: string }> {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const deadline = Date.now() + timeoutMs

  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read()
      if (done) throw new Error('daemon exited before ready:\n' + buffer)
      buffer += decoder.decode(value, { stream: true })
      const m = buffer.match(/(http:\/\/[0-9.]+:\d+\/)\?token=([0-9a-f]+)/)
      if (m && m[1] !== undefined && m[2] !== undefined) {
        const ids = [...buffer.matchAll(/lifecycle step id=([^ ]+)/g)].map((match) => match[1])
        expect(ids).toEqual(
          DAEMON_BOOT_STEPS.filter((step) => !('profile' in step)).map(({ id }) => id),
        )
        return { url: m[1], token: m[2] }
      }
    }
    throw new Error(`timed out within ${timeoutMs}ms; stdout so far:\n${buffer}`)
  } finally {
    reader.releaseLock()
  }
}
