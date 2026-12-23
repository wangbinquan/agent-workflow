// RFC-712 (design §3 "真实两库切换"; RFC-294 plan §7.1 AC-15 "交接与停止") — a real SQLite → PostgreSQL switch with a
// real source application. The production coordinator copies a SQLite file the source application serves from; the
// application's work admission is wired to the real migration admission the way the session controller wires it. An
// MCP write tool is in flight when the freeze starts and a webhook arrives while the source is frozen.
//
// Positive case: the switch reaches `accepting-writes` (no `sqlite-source-mutated`), the drained tool's plugin and audit
// rows are in the target, the frozen-window webhook is spooled (not written to the frozen source) for the serving
// application to replay. Negative control (the pre-RFC-712 freeze: nothing closes or drains the work): the same tool,
// released once the source snapshot exists, writes the source after it — the switch fails `source-integrity`
// (`sqlite-source-mutated.*`) or the target misses the row. The tool is that run's only writer (no webhook arrives), so
// the failure is the tool's.
//
// The target is the database named in the PostgreSQL URL, which the run drops and recreates (`agent_workflow`): CI gives
// each worker its own database; never run this file concurrently against one database (implementation gate N-6).
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { openDb } from './helpers/sqliteDatabase'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeDatabaseMigrationModule } from '@/modules/system-operations/composition/databaseMigration'
import { createDatabaseMigrationDaemonAdmission } from '@/modules/system-operations/infrastructure/databaseMigrationDaemonAdmission'
import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { WEBHOOK_SPOOL_DIRECTORY } from '@/modules/integration/infrastructure/local/webhookDeliverySpool'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import { createProviderHttpApplicationFromBinding } from './helpers/providerHttpApplication'
import { createUser } from './helpers/userFixture'
import { createPat } from './helpers/auth/patStore'
import { recordStatements } from './helpers/statementRecorder'
import type { ApplicationWorkControl } from '@/platform/contracts/applicationWork'

const realTest = resolveTestProviders(process.env).includes('postgresql') ? test : test.skip
const box = createSecretBoxFromKey(Buffer.alloc(32, 14))
const SECRET = 'rfc712-real-switch-secret'
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The operation's phases before its source snapshot exists (the runner takes it on the way to `source-frozen`). */
const BEFORE_SNAPSHOT: ReadonlySet<string> = new Set(['planned', 'preflighted'])

async function realSwitch(variant: 'admission' | 'no-admission') {
  const root = mkdtempSync(join(tmpdir(), `rfc712-real-switch-${variant}-`))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const sqlitePath = join(root, 'db.sqlite')
  const sqlite = openDb({ path: sqlitePath })
  cleanups.push(() => (sqlite as unknown as { $client: { close(): void } }).$client.close())
  const head = persistenceHead()
  writeGenerationPointerV2({
    pointerPath: join(root, 'database-generation.json'),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId: 'dbg_rfc712_source',
      provider: 'sqlite',
      role: 'installed',
      database: { kind: 'sqlite-file', relativePath: 'db.sqlite' },
      contractDigest: head.contract.contract.digest,
      planDigest: head.sqlite.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })

  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  cleanups.push(() => release.resolve())
  // The admission is built before the application it drains (as bootstrap builds it before the initial session).
  const composed: { work?: ApplicationWorkControl } = {}
  const admission = createDatabaseMigrationDaemonAdmission({
    initialProvider: 'sqlite',
    initialGenerationId: 'dbg_rfc712_source',
    // The negative control is the pre-RFC-712 freeze: the application's work is neither closed nor drained.
    closeApplicationWork: () => {
      if (variant === 'admission') composed.work?.close()
    },
    drainApplicationWork: async ({ deadline }) =>
      variant === 'admission' && composed.work !== undefined
        ? await composed.work.drain(deadline)
        : { drained: true },
    reopenApplicationWork: () => composed.work?.reopen(),
    pauseBackgroundWriters: async () => {},
    switchProviderComposition: async () => {},
    resumeBackgroundWriters: async () => composed.work?.reopen(),
  })
  const app = await createProviderHttpApplicationFromBinding(
    { provider: 'sqlite', db: sqlite },
    {
      token: 'rfc712-real-switch-token',
      dbVersion: 1,
      opencodeVersion: '1.14.25',
      appHome: root,
      configPath: join(root, 'config.json'),
      secretBox: box,
      webhookDispatcher: { dispatch: async () => {}, dispatchSubscription: async () => {} },
      sourceWriteWindow: { writable: () => admission.live().phase === 'open' },
      pluginInstaller: {
        async install(pluginId: string, spec: string) {
          entered.resolve()
          await release.promise
          return {
            sourceKind: 'npm' as const,
            cachedPath: `/rfc712/${pluginId}/${spec}`,
            resolvedVersion: '1',
            cleanup: async () => {},
          }
        },
        async checkForUpdate() {
          return { available: false, latest: '1', identityStatus: 'known' as const }
        },
      },
    },
  )
  cleanups.push(() => app.dispose())
  composed.work = app.applicationWork

  const owner = await createUser(sqlite, {
    username: `rfc712-${variant}`,
    displayName: 'RFC-712',
    role: 'admin',
    password: 'pw12345678',
  })
  const pat = (
    await createPat({
      db: sqlite,
      userId: owner.id,
      name: 'rfc712',
      scopes: ['plugins:read', 'plugins:create'],
      purpose: 'general',
    })
  ).token
  const { webhookEndpoints } = tablesOf(sqlite)
  await insertOne(sqlite, webhookEndpoints, {
    id: 'ep-real',
    name: 'gl',
    provider: 'gitlab',
    urlToken: 'aw_whk_real',
    secretEnc: box.seal(SECRET),
    enabled: true,
  })

  const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
  if (urlEnv === undefined) throw new Error('the real switch needs a disposable PostgreSQL URL')
  const target = {
    provider: 'postgresql' as const,
    urlEnv,
    poolMax: 1,
    connectTimeoutMs: 5_000,
    statementTimeoutMs: 30_000,
    idleTimeoutMs: 30_000,
  }
  const reset = createPostgresqlDatabaseRuntime({
    config: target,
    generationId: 'dbg_rfc712_reset',
  })
  try {
    await reset.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
    await reset.providerPool().unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
  } finally {
    await reset.close()
  }
  const configuration: { current: DatabaseConfig } = { current: { provider: 'sqlite' } }
  const { coordinator } = composeDatabaseMigrationModule({
    schemaHistory: persistenceSchemaBinding.history,
    fileSnapshots: createFileSnapshotTracker(),
    contract: getLogicalSchemaContract(),
    sqlitePath,
    operationsRoot: join(root, 'database-migrations'),
    generationPointerPath: join(root, 'database-generation.json'),
    admission: admission.migration,
    configuration: {
      async read() {
        return configuration.current
      },
      async write(database) {
        configuration.current = database
      },
    },
    executionMode: 'background',
  })

  // The MCP write is in flight (its HTTP response already handed back) when the switch starts.
  const mcpRequest = new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${pat}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'resource_write',
        arguments: {
          kind: 'plugins',
          method: 'create',
          body: { name: `rfc712-${variant}`, spec: 'pkg@1' },
        },
      },
    }),
  })
  const responding = admission.runBusinessRequest(
    mcpRequest,
    async () => await app.app.fetch(mcpRequest),
  )
  await entered.promise
  const started = Date.now()
  const operation = await coordinator.start({ idempotencyKey: `rfc712-${variant}`, target })
  // Release the tool while the freeze drains it (admission) or once the source snapshot exists (no admission). Released
  // as soon as the source froze, the write could land before the snapshot on a loaded machine and was copied like any
  // other row: the control then proved nothing (4 of 9 local runs, RFC-294's 2026-12-22 verification).
  let releasedAt = 0
  const deadline = Date.now() + 90_000
  let webhook: { status: number; body: string } | null = null
  let sourceRecording: ReturnType<typeof recordStatements> | null = null
  let current = await coordinator.get({ operationId: operation.operationId })
  while (current.phase !== 'accepting-writes' && current.failure === null) {
    if (Date.now() > deadline) throw new Error(`real switch timed out at ${current.phase}`)
    const phase = admission.live().phase
    if (phase === 'frozen')
      sourceRecording ??= recordStatements(
        (sqlite as unknown as { $client: Parameters<typeof recordStatements>[0] }).$client,
      )
    const due =
      variant === 'admission'
        ? phase === 'draining' || phase === 'frozen'
        : !BEFORE_SNAPSHOT.has(current.phase)
    if (releasedAt === 0 && due) {
      releasedAt = Date.now()
      setTimeout(() => release.resolve(), variant === 'admission' ? 150 : 0)
    }
    if (variant === 'admission' && phase === 'frozen' && webhook === null) {
      const webhookRequest = new Request('http://localhost/webhooks/gitlab/aw_whk_real', {
        method: 'POST',
        headers: {
          'x-gitlab-token': SECRET,
          'x-gitlab-event': 'Push Hook',
          'x-gitlab-event-uuid': `real-${variant}`,
        },
        body: JSON.stringify({
          object_kind: 'push',
          ref: 'refs/heads/main',
          after: 'abc123',
          user_username: 'dev',
          project: {
            path_with_namespace: 'platform/real',
            git_http_url: 'https://gitlab.example.test/platform/real.git',
            git_ssh_url: 'git@gitlab.example.test:platform/real.git',
          },
        }),
      })
      const response = await admission.runBusinessRequest(
        webhookRequest,
        async () => await app.app.fetch(webhookRequest),
      )
      webhook = { status: response.status, body: await response.text() }
    }
    await Bun.sleep(10)
    current = await coordinator.get({ operationId: operation.operationId })
  }
  sourceRecording?.stop()
  const elapsedMs = Date.now() - started
  release.resolve()
  await (await responding).text()
  const spooled = (() => {
    try {
      return readdirSync(join(root, WEBHOOK_SPOOL_DIRECTORY)).filter((name) =>
        name.endsWith('.json'),
      ).length
    } catch {
      return 0
    }
  })()
  const check = createPostgresqlDatabaseRuntime({
    config: target,
    generationId: 'dbg_rfc712_check',
  })
  let targetPlugins = -1
  let targetAudit = -1
  try {
    const pool = check.providerPool()
    if (current.failure === null) {
      targetPlugins = Number(
        (
          await pool.unsafe(
            `select count(*)::int as n from agent_workflow.plugins where name = 'rfc712-${variant}'`,
          )
        )[0]?.n,
      )
      targetAudit = Number(
        (await pool.unsafe(`select count(*)::int as n from agent_workflow.token_audit`))[0]?.n,
      )
    }
  } finally {
    await check.close()
  }
  const sourcePlugins = (
    await sqlite
      .select()
      .from(tablesOf(sqlite).plugins)
      .where(eq(tablesOf(sqlite).plugins.name, `rfc712-${variant}`))
  ).length
  const result = {
    variant,
    elapsedMs,
    phase: current.phase,
    failure: current.failure,
    releasedAfterMs: releasedAt === 0 ? null : releasedAt - started,
    webhook,
    spooled,
    sourceWritesWhileFrozen:
      sourceRecording === null
        ? null
        : sourceRecording.statements
            .map((statement) => statement.sql.trim().replace(/\s+/g, ' '))
            .filter((sql) => /^(insert|update|delete|replace)\b/i.test(sql))
            .map((sql) => sql.slice(0, 60)),
    sourcePlugins,
    targetPlugins,
    targetAudit,
  }
  console.log(`RFC712-REAL ${JSON.stringify(result)}`)
  return result
}

describe('RFC-712 a real SQLite → PostgreSQL switch with a real source application', () => {
  realTest(
    'the admission drains the in-flight MCP write and spools the frozen-window webhook; the switch completes',
    async () => {
      const result = await realSwitch('admission')
      expect(result.failure).toBeNull()
      expect(result.phase).toBe('accepting-writes')
      expect(result.targetPlugins).toBe(1)
      expect(result.targetAudit).toBeGreaterThanOrEqual(1)
      expect(result.webhook).toEqual({ status: 200, body: '{"status":"deferred"}' })
      expect(result.spooled).toBe(1)
      expect(result.sourceWritesWhileFrozen).toEqual([])
    },
    120_000,
  )

  realTest(
    'negative control: without the admission the tool writes the frozen source — the switch fails or loses the row',
    async () => {
      const result = await realSwitch('no-admission')
      expect(result.sourcePlugins).toBe(1)
      expect(result.sourceWritesWhileFrozen).toContainEqual(
        expect.stringMatching(/^insert into "plugins"/),
      )
      const failedOnIntegrity =
        result.failure !== null &&
        result.failure.category === 'source-integrity' &&
        result.failure.detailCode.startsWith('sqlite-source-mutated')
      const lostInTarget = result.failure === null && result.targetPlugins === 0
      expect(failedOnIntegrity || lostInTarget).toBe(true)
    },
    120_000,
  )
})
