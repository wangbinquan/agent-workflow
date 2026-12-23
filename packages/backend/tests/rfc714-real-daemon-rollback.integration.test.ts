// RFC-714 (design §0 第 3 条, §3 "B"; proposal AC-5; RFC-294 plan §7.1 AC-15) — instant rollback after a real SQLite →
// PostgreSQL switch, on a real daemon started from source, driven over HTTP the way the Settings page drives it.
//
// Before RFC-714 every rollback after cutover answered 500: right after `accepting-writes` the run's tail still held the
// target lock ("copy target is busy"); later the candidate's own boot steps had stamped the first-live-write marker
// (a 0-row `DELETE` 459 ms before `accepting-writes`), so the rollback was "not eligible" — and even with boot writes
// uncounted it retired the target before learning the source session was gone (`provider-session-source-retired`),
// leaving every business request at 503 until a restart.
//
// Cases (each on a fresh daemon and an emptied target schema):
//   1. a rollback sent the moment the status reads `accepting-writes` waits for the run's tail and answers 200: SQLite
//      serves again, the data written before the switch is there (the admin signs in), business requests answer 200;
//   2. after 32 s of idling with the Settings page polling (past the maintenance service's 30 s first pass, which RFC-714
//      defers while the window is open; the projections and the session touches are uncounted) the rollback answers 200;
//   3. after a business write (a sign-in creates a session row) the rollback answers 409 `not-eligible`
//      (`reverse-migration-required`) and PostgreSQL keeps serving; an OIDC login started before the switch is consumed
//      after it (RFC-698: both applications use the daemon's one login-flow table — RFC-294 review 2026-12-22, F64);
//   4. after a daemon restart (no standby source session in the new process; the session token from before the restart
//      is reused so nothing counts) the rollback answers 409 `restart-required`, before any irreversible step: the pointer
//      file is byte-identical, the target generation is still active and its marker empty.
//   5. a finalize sent the moment the status reads `accepting-writes` waits for the run's tail like a rollback (design
//      gate N1; before, it answered "copy target is busy") and finalizes, closing the rollback window (the deferred
//      maintenance starts); a rollback then answers 409 `operation-finalized`.
// A pure-PostgreSQL suite (it needs the disposable PostgreSQL URL CI gives each migration-tier worker): the migration tier
// runs it (`scripts/ci/backend-shards.ts`). It drops and recreates the URL's `agent_workflow` schemas — never run it
// concurrently against one database.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { resolveBackendCliCommand } from './helpers/releaseUpgrade/cliCommand'

const realTest = resolveTestProviders(process.env).includes('postgresql') ? test : test.skip

const ADMIN = { username: 'rfc714-admin', password: 'rfc714-password-1' }

interface Daemon {
  readonly base: string
  readonly token: string
  readonly output: () => string
  stop(): Promise<void>
}

interface Reply {
  readonly status: number
  readonly json: Record<string, unknown> | null
}

function targetConfig() {
  const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
  if (urlEnv === undefined)
    throw new Error('the real daemon rollback needs a disposable PostgreSQL URL')
  return {
    provider: 'postgresql' as const,
    urlEnv,
    poolMax: 4,
    connectTimeoutMs: 5_000,
    statementTimeoutMs: 30_000,
    idleTimeoutMs: 30_000,
  }
}

async function withTarget<T>(
  body: (
    pool: ReturnType<ReturnType<typeof createPostgresqlDatabaseRuntime>['providerPool']>,
  ) => Promise<T>,
): Promise<T> {
  const runtime = createPostgresqlDatabaseRuntime({
    config: targetConfig(),
    generationId: 'dbg_rfc714_real_daemon_probe',
  })
  try {
    return await body(runtime.providerPool())
  } finally {
    await runtime.close()
  }
}

async function emptyTarget(): Promise<void> {
  await withTarget(async (pool) => {
    await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
    await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
  })
}

async function startDaemon(home: string): Promise<Daemon> {
  // `info`: the finalize case reads the maintenance service's start line from the daemon's output.
  const env = {
    ...(process.env as Record<string, string>),
    AGENT_WORKFLOW_HOME: home,
    LOG_LEVEL: 'info',
  }
  const child = Bun.spawn({
    cmd: [...resolveBackendCliCommand({ env }), 'start', '--port', '0'],
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'pipe',
  })
  let output = ''
  // Keep both pipes drained for the daemon's whole life (a full pipe would block its writes).
  const drain = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) output += decoder.decode(chunk, { stream: true })
  }
  const draining = Promise.all([drain(child.stdout), drain(child.stderr)]).catch(() => undefined)
  const stop = async (): Promise<void> => {
    if (child.exitCode === null) child.kill('SIGTERM')
    const exited = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(45_000).then(() => false),
    ])
    if (!exited) {
      child.kill('SIGKILL')
      await child.exited
    }
    await draining
  }
  const deadline = Date.now() + 90_000
  for (;;) {
    // The ready line names the URL; once an admin exists (a restart) it carries no `?token=`. The daemon token is
    // the file it keeps in its home.
    const ready = output.match(/agent-workflow ready[^\n]*\n\s*(http:\/\/[0-9.]+:\d+)\//)
    if (ready !== null) {
      const token = readFileSync(join(home, 'token'), 'utf8').trim()
      return { base: ready[1]!, token, output: () => output, stop }
    }
    if (child.exitCode !== null || Date.now() > deadline) {
      await stop()
      throw new Error(`daemon did not become ready:\n${output}`)
    }
    await Bun.sleep(50)
  }
}

async function call(
  daemon: Daemon,
  method: 'GET' | 'POST',
  path: string,
  bearer: string | null,
  body?: unknown,
): Promise<Reply> {
  const response = await fetch(`${daemon.base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: Record<string, unknown> | null = null
  try {
    json = text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>)
  } catch {
    json = { text }
  }
  return { status: response.status, json }
}

/** The first admin (daemon token) and a signed-in session (on SQLite, before any switch). */
async function signIn(daemon: Daemon): Promise<string> {
  const admin = await call(daemon, 'POST', '/api/auth/bootstrap/admin', daemon.token, {
    username: ADMIN.username,
    displayName: 'RFC-714',
    password: ADMIN.password,
  })
  expect([200, 201]).toContain(admin.status)
  const login = await call(daemon, 'POST', '/api/auth/login', null, ADMIN)
  expect(login.status).toBe(200)
  return String(login.json?.sessionToken)
}

/**
 * Waits until the candidate serves business requests. The status reads `accepting-writes` a moment before the run's
 * tail opens the candidate's admission (RFC-349's order), so business requests may answer 503 for a few milliseconds.
 */
async function untilServing(daemon: Daemon, session: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while ((await call(daemon, 'GET', '/api/agents', session)).status !== 200) {
    if (Date.now() > deadline) throw new Error(`the candidate did not serve:\n${daemon.output()}`)
    await Bun.sleep(100)
  }
}

/** Starts the switch and polls (as the Settings page does) until PostgreSQL accepts writes. */
async function switchToPostgresql(daemon: Daemon, session: string): Promise<string> {
  const started = await call(daemon, 'POST', '/api/database/migrations', session, {
    idempotencyKey: `rfc714-${ulid()}`,
    target: targetConfig(),
  })
  expect(started.status).toBe(202)
  const operationId = String(started.json?.operationId)
  const deadline = Date.now() + 150_000
  for (;;) {
    const status = await call(daemon, 'GET', `/api/database/migrations/${operationId}`, session)
    if (status.json?.phase === 'accepting-writes') return operationId
    const failure = status.json?.failure
    if (failure !== null && failure !== undefined)
      throw new Error(`the switch failed: ${JSON.stringify(failure)}\n${daemon.output()}`)
    if (Date.now() > deadline) throw new Error(`the switch did not finish:\n${daemon.output()}`)
    await Bun.sleep(20)
  }
}

const OIDC_SLUG = 'rfc714-corp'
/** The callback page once the state was found (the token endpoint is a closed port), and when it was not. */
const OIDC_EXCHANGE_FAILED = 'Failed to exchange the authorization code.'
const OIDC_EXPIRED = 'Your login session expired. Please try again.'

/** Configures an identity provider nothing answers for, and starts a login with it: returns the login's state. */
async function startOidcLogin(daemon: Daemon, session: string): Promise<string> {
  const closed = 'http://127.0.0.1:1'
  const created = await call(daemon, 'POST', '/api/oidc/providers', session, {
    slug: OIDC_SLUG,
    displayName: 'Corporate SSO',
    issuerUrl: closed,
    clientId: 'client-1',
    clientSecret: 'secret-1',
    scopes: 'openid',
    provisioning: 'auto',
    allowedEmailDomains: [],
    iconUrl: null,
    enabled: true,
    authorizationEndpoint: `${closed}/oauth/authorize`,
    tokenEndpoint: `${closed}/oauth/token`,
    userinfoEndpoint: `${closed}/api/user`,
  })
  expect(created.status).toBe(201)
  const started = await call(daemon, 'POST', `/api/auth/oidc/${OIDC_SLUG}/login/start`, null, {})
  expect(started.status).toBe(200)
  return String(started.json?.state)
}

async function finishOidcLogin(daemon: Daemon, state: string): Promise<string> {
  const reply = await call(
    daemon,
    'GET',
    `/api/auth/oidc/${OIDC_SLUG}/callback?code=c&state=${state}`,
    null,
  )
  expect(reply.status).toBe(400)
  return String(reply.json?.text)
}

async function rollback(daemon: Daemon, session: string, operationId: string): Promise<Reply> {
  return await call(daemon, 'POST', `/api/database/migrations/${operationId}/rollback`, session)
}

async function provider(daemon: Daemon, session: string): Promise<unknown> {
  return (await call(daemon, 'GET', '/api/database', session)).json?.provider
}

async function withDaemon(label: string, body: (home: string) => Promise<void>): Promise<void> {
  await emptyTarget()
  const home = mkdtempSync(join(tmpdir(), `aw-rfc714-${label}-`))
  try {
    await body(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

describe('RFC-714 — instant rollback after a real switch, on a real daemon', () => {
  realTest(
    'a rollback the moment PostgreSQL accepts writes waits for the run tail and returns to SQLite',
    async () => {
      await withDaemon('immediate', async (home) => {
        const daemon = await startDaemon(home)
        try {
          const session = await signIn(daemon)
          const operationId = await switchToPostgresql(daemon, session)
          const rolledBack = await rollback(daemon, session, operationId)
          expect(rolledBack.status).toBe(200)
          expect(rolledBack.json).toMatchObject({
            rolledBackAt: expect.any(Number),
            rollback: { eligible: false, reason: 'operation-rolled-back' },
          })
          expect(await provider(daemon, session)).toBe('sqlite')
          expect((await call(daemon, 'GET', '/api/agents', session)).status).toBe(200)
          // The admin written before the switch is in the source that serves again.
          expect((await call(daemon, 'POST', '/api/auth/login', null, ADMIN)).status).toBe(200)
        } finally {
          await daemon.stop()
        }
      })
    },
    240_000,
  )

  realTest(
    'after 32 s of Settings polling nothing has closed the window: the rollback returns to SQLite',
    async () => {
      await withDaemon('idle', async (home) => {
        const daemon = await startDaemon(home)
        try {
          const session = await signIn(daemon)
          const operationId = await switchToPostgresql(daemon, session)
          await untilServing(daemon, session)
          const until = Date.now() + 32_000
          while (Date.now() < until) {
            const replies = await Promise.all([
              call(daemon, 'GET', '/api/database', session),
              call(daemon, 'GET', '/api/database/migrations', session),
              call(daemon, 'GET', `/api/database/migrations/${operationId}`, session),
              call(daemon, 'GET', '/api/maintenance/status', session),
              call(daemon, 'GET', '/api/auth/me', session),
            ])
            for (const reply of replies) expect(reply.status).toBe(200)
            await Bun.sleep(2_000)
          }
          const status = await call(
            daemon,
            'GET',
            `/api/database/migrations/${operationId}`,
            session,
          )
          expect(status.json).toMatchObject({
            firstLiveWriteAt: null,
            rollback: { eligible: true, reason: 'target-has-no-live-write' },
          })
          const rolledBack = await rollback(daemon, session, operationId)
          expect(rolledBack.status).toBe(200)
          expect(await provider(daemon, session)).toBe('sqlite')
          expect((await call(daemon, 'GET', '/api/agents', session)).status).toBe(200)
        } finally {
          await daemon.stop()
        }
      })
    },
    240_000,
  )

  realTest(
    'a business write closes the window: the rollback answers 409 and PostgreSQL keeps serving',
    async () => {
      await withDaemon('written', async (home) => {
        const daemon = await startDaemon(home)
        try {
          const session = await signIn(daemon)
          const loginState = await startOidcLogin(daemon, session)
          const operationId = await switchToPostgresql(daemon, session)
          // A sign-in on the candidate creates a session row: a business write.
          let signedIn = await call(daemon, 'POST', '/api/auth/login', null, ADMIN)
          const deadline = Date.now() + 30_000
          while (signedIn.status !== 200 && Date.now() < deadline) {
            await Bun.sleep(100)
            signedIn = await call(daemon, 'POST', '/api/auth/login', null, ADMIN)
          }
          expect(signedIn.status).toBe(200)
          // PostgreSQL's application knows the login the SQLite one started: its callback gets as far as the exchange.
          expect(await finishOidcLogin(daemon, loginState)).toContain(OIDC_EXCHANGE_FAILED)
          expect(await finishOidcLogin(daemon, loginState)).toContain(OIDC_EXPIRED)
          const refused = await rollback(daemon, session, operationId)
          expect(refused.status).toBe(409)
          expect(refused.json).toMatchObject({
            code: 'database-migration-rollback-not-eligible',
            details: { reason: 'reverse-migration-required' },
          })
          expect(await provider(daemon, session)).toBe('postgresql')
          expect((await call(daemon, 'GET', '/api/agents', session)).status).toBe(200)
        } finally {
          await daemon.stop()
        }
      })
    },
    240_000,
  )

  realTest(
    'after a restart the rollback answers 409 restart-required before any irreversible step',
    async () => {
      await withDaemon('restart', async (home) => {
        const first = await startDaemon(home)
        let session = ''
        let operationId = ''
        try {
          session = await signIn(first)
          operationId = await switchToPostgresql(first, session)
        } finally {
          await first.stop()
        }
        const pointerPath = join(home, 'database-generation.json')
        const pointer = readFileSync(pointerPath)
        const second = await startDaemon(home)
        try {
          // The session token from before the restart: no sign-in, nothing counts.
          const refused = await rollback(second, session, operationId)
          expect(refused.status).toBe(409)
          expect(refused.json).toMatchObject({
            code: 'database-migration-rollback-restart-required',
          })
          expect(String(refused.json?.message)).toContain('agent-workflow db migration rollback')
          expect(await provider(second, session)).toBe('postgresql')
        } finally {
          await second.stop()
        }
        expect(readFileSync(pointerPath)).toEqual(pointer)
        const generationId = `dbg_pg_${operationId.slice(4)}`
        await withTarget(async (pool) => {
          const generations = (await pool.unsafe(
            'SELECT state FROM "agent_workflow_meta"."generations" WHERE generation_id = $1',
            [generationId],
          )) as Array<{ state: string }>
          expect(generations.map((row) => row.state)).toEqual(['active'])
          const marker = (await pool.unsafe(
            'SELECT first_live_write_at FROM "agent_workflow_meta"."first_write" WHERE generation_id = $1',
            [generationId],
          )) as Array<{ first_live_write_at: unknown }>
          expect(marker.map((row) => row.first_live_write_at)).toEqual([null])
        })
      })
    },
    300_000,
  )
  realTest(
    'a finalize the moment PostgreSQL accepts writes waits for the run tail and finalizes',
    async () => {
      await withDaemon('finalize', async (home) => {
        const daemon = await startDaemon(home)
        try {
          const session = await signIn(daemon)
          const operationId = await switchToPostgresql(daemon, session)
          const finalized = await call(
            daemon,
            'POST',
            `/api/database/migrations/${operationId}/finalize`,
            session,
          )
          expect(finalized.status).toBe(200)
          expect(finalized.json).toMatchObject({ phase: 'finalized' })
          // The committed finalize closes the candidate's rollback window: the maintenance it deferred starts for that
          // reason (implementation gate — nothing caught a finalize that left the window open).
          const windowClosed = /maintenance starting: the rollback window closed[^\n]*finalized/
          const closedBy = Date.now() + 10_000
          while (!windowClosed.test(daemon.output())) {
            if (Date.now() > closedBy)
              throw new Error(`finalize did not close the rollback window:\n${daemon.output()}`)
            await Bun.sleep(100)
          }
          const refused = await rollback(daemon, session, operationId)
          expect(refused.status).toBe(409)
          expect(refused.json).toMatchObject({
            code: 'database-migration-rollback-not-eligible',
            details: { reason: 'operation-finalized' },
          })
          expect(await provider(daemon, session)).toBe('postgresql')
        } finally {
          await daemon.stop()
        }
      })
    },
    240_000,
  )
})
