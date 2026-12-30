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
// RFC-731 (design §2 "切换数据库") — a change narrative is mid-generation when the switch starts. Its state used to live
// in the source process's memory, so the new database knew nothing of it. Now it is a row the switch copies: the freeze
// stops the model run and the row must be `interrupted` before the copy — copied as `running`, it would stay so until the
// next restart, because the serving process does not run the start-up step again.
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
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { composeDatabaseMigrationModule } from '@/modules/system-operations/composition/databaseMigration'
import { createDatabaseMigrationDaemonAdmission } from '@/modules/system-operations/infrastructure/databaseMigrationDaemonAdmission'
import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { standaloneSelections } from '@/bootstrap/standalone'
import { WEBHOOK_SPOOL_DIRECTORY } from '@/modules/integration/infrastructure/local/webhookDeliverySpool'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'
import {
  holdingNarrativeFamilySelection,
  narrativeRow,
  seedNarrativeRow,
  seedNarrativeTask,
  settleNarratives,
  type NarrativeRow,
} from './helpers/changeNarrativeFixture'
import {
  createProviderHttpApplicationFromBinding,
  type ProviderHttpApplication,
  type ProviderHttpApplicationInput,
} from './helpers/providerHttpApplication'
import { createUser } from './helpers/userFixture'
import { createPat } from './helpers/auth/patStore'
import { recordStatements } from './helpers/statementRecorder'
import {
  APPLICATION_WORK_CLOSED_REASON,
  type ApplicationWorkControl,
} from '@/platform/contracts/applicationWork'

const realTest = resolveTestProviders(process.env).includes('postgresql') ? test : test.skip
const box = createSecretBoxFromKey(Buffer.alloc(32, 14))
const SECRET = 'rfc712-real-switch-secret'
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The operation's phases before its source snapshot exists (the runner takes it on the way to `source-frozen`). */
const BEFORE_SNAPSHOT: ReadonlySet<string> = new Set(['planned', 'preflighted'])

type Variant = 'admission' | 'no-admission'

/** The serving application as the work in flight sees it. */
interface SwitchSource {
  readonly db: DbClient
  readonly application: ProviderHttpApplication
  readonly ownerId: string
  /** A request of the owner's token, through the migration admission. */
  request(
    path: string,
    init: { readonly accept?: string; readonly body: unknown },
  ): Promise<Response>
}

type TargetPool = ReturnType<ReturnType<typeof createPostgresqlDatabaseRuntime>['providerPool']>

/** What the source application is doing when the switch starts. */
interface WorkInFlight<Evidence> {
  readonly input: Pick<ProviderHttpApplicationInput, 'pluginInstaller' | 'deploymentSelections'>
  readonly scopes: Parameters<typeof createPat>[0]['scopes']
  /** Resolves once the work is under way; `answered` waits for the requests that are still open. */
  begin(source: SwitchSource): Promise<{ answered(): Promise<void> }>
  /** Lets the work finish while the switch runs. Absent: the freeze itself has to end it. */
  readonly release?: () => void
  /** What the switch left of the work; `target` is null when the switch failed. */
  evidence(source: DbClient, target: TargetPool | null): Promise<Evidence>
}

/** An MCP write tool held in its installer: its rows are written once it is released. */
function pluginWrite(variant: Variant): WorkInFlight<{
  readonly sourcePlugins: number
  readonly targetPlugins: number
  readonly targetAudit: number
}> {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  cleanups.push(() => release.resolve())
  const name = `rfc712-${variant}`
  return {
    input: {
      pluginInstaller: {
        async install(pluginId: string, spec: string) {
          entered.resolve()
          await release.promise
          return {
            sourceKind: 'npm' as const,
            cachedPath: `/rfc712/${pluginId}/${spec}`,
            resolvedVersion: '1',
            sourceIdentity: `npm:${spec}`,
            cleanup: async () => {},
          }
        },
        installedIdentity: async () => null,
      },
    },
    scopes: ['plugins:read', 'plugins:create'],
    async begin(source) {
      // The MCP write is in flight (its HTTP response already handed back) when the switch starts.
      const responding = source.request('/api/mcp', {
        accept: 'application/json, text/event-stream',
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'resource_write',
            arguments: { kind: 'plugins', method: 'create', body: { name, spec: 'pkg@1' } },
          },
        },
      })
      await entered.promise
      return {
        async answered() {
          await (await responding).text()
        },
      }
    },
    release: () => release.resolve(),
    async evidence(source, target) {
      const count = async (sql: string): Promise<number> =>
        target === null ? -1 : Number((await target.unsafe(sql))[0]?.n)
      const { plugins } = tablesOf(source)
      return {
        sourcePlugins: (await source.select().from(plugins).where(eq(plugins.name, name))).length,
        targetPlugins: await count(
          `select count(*)::int as n from agent_workflow.plugins where name = '${name}'`,
        ),
        targetAudit: await count(`select count(*)::int as n from agent_workflow.token_audit`),
      }
    },
  }
}

/** RFC-731: a change narrative being generated again, its model run held: only the freeze's abort ends it. */
function narrativeGeneration(root: string): WorkInFlight<{
  readonly modelRuns: number
  readonly stoppedBy: unknown
  readonly earlier: NarrativeRow
  readonly source: NarrativeRow | null
  readonly target: NarrativeRow | null
}> {
  const held = holdingNarrativeFamilySelection()
  let earlier: NarrativeRow | undefined
  return {
    input: {
      deploymentSelections: {
        ...standaloneSelections({ appHome: root }),
        systemAgentRunFamily: held.selection,
      },
    },
    scopes: ['tasks:execute'],
    async begin(source) {
      cleanups.push(() =>
        settleNarratives({ held: [held], work: [source.application.applicationWork] }),
      )
      const task = await seedNarrativeTask(source.db, {
        dir: root,
        task: { ownerUserId: source.ownerId },
      })
      earlier = await seedNarrativeRow(source.db, { taskId: task.id })
      const response = await source.request(`/api/tasks/${task.id}/change-narrative`, { body: {} })
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 202,
        body: { status: 'generating', startedAt: expect.any(Number) },
      })
      await held.entered
      expect((await narrativeRow(source.db, task.id))?.attemptState).toBe('running')
      return { answered: async () => {} }
    },
    async evidence(source, target) {
      if (earlier === undefined) throw new Error('the narrative generation never began')
      const { taskId } = earlier
      const copied =
        target === null
          ? undefined
          : ((
              await target.unsafe(
                `select task_id as "taskId", narrative_json as "narrativeJson", attempt_id as "attemptId",
                   attempt_state as "attemptState", attempt_started_at as "attemptStartedAt",
                   attempt_finished_at as "attemptFinishedAt", attempt_error_code as "attemptErrorCode",
                   attempt_error as "attemptError"
                 from agent_workflow.change_narratives where task_id = '${taskId}'`,
              )
            )[0] as NarrativeRow | undefined)
      return {
        modelRuns: held.requests.length,
        stoppedBy: held.signal().reason,
        earlier,
        source: await narrativeRow(source, taskId),
        target:
          copied === undefined
            ? null
            : {
                ...copied,
                // PostgreSQL's 64-bit integers can arrive as text.
                attemptStartedAt: Number(copied.attemptStartedAt),
                attemptFinishedAt:
                  copied.attemptFinishedAt === null ? null : Number(copied.attemptFinishedAt),
              },
      }
    },
  }
}

async function realSwitch<Evidence extends object>(
  variant: Variant,
  compose: (root: string) => WorkInFlight<Evidence>,
) {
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

  const work = compose(root)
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
      webhookDispatcher: { dispatchSubscription: async () => {} },
      sourceWriteWindow: { writable: () => admission.live().phase === 'open' },
      ...work.input,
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
      scopes: work.scopes,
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
    gateOperationDigests,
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

  const inFlight = await work.begin({
    db: sqlite,
    application: app,
    ownerId: owner.id,
    async request(path, { accept = 'application/json', body }) {
      const request = new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${pat}`,
          'content-type': 'application/json',
          accept,
        },
        body: JSON.stringify(body),
      })
      return await admission.runBusinessRequest(request, async () => await app.app.fetch(request))
    },
  })
  const started = Date.now()
  const operation = await coordinator.start({ idempotencyKey: `rfc712-${variant}`, target })
  // Release the work while the freeze drains it (admission) or once the source snapshot exists (no admission). Released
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
    const { release } = work
    if (release !== undefined && releasedAt === 0 && due) {
      releasedAt = Date.now()
      setTimeout(release, variant === 'admission' ? 150 : 0)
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
  work.release?.()
  await inFlight.answered()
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
  let evidence: Evidence
  try {
    evidence = await work.evidence(sqlite, current.failure === null ? check.providerPool() : null)
  } finally {
    await check.close()
  }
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
    ...evidence,
  }
  console.log(`RFC712-REAL ${JSON.stringify(result)}`)
  return result
}

describe('RFC-712 a real SQLite → PostgreSQL switch with a real source application', () => {
  realTest(
    'the admission drains the in-flight MCP write and spools the frozen-window webhook; the switch completes',
    async () => {
      const result = await realSwitch('admission', () => pluginWrite('admission'))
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
    'RFC-731: a narrative mid-generation: the switch completes and the target row is interrupted',
    async () => {
      const result = await realSwitch('admission', narrativeGeneration)
      expect(result.failure).toBeNull()
      expect(result.phase).toBe('accepting-writes')
      // Nothing released the run: the freeze's abort ended it, and its row was settled before the source was frozen.
      expect(result.modelRuns).toBe(1)
      expect(result.stoppedBy).toBe(APPLICATION_WORK_CLOSED_REASON)
      expect(result.sourceWritesWhileFrozen).toEqual([])
      expect(result.source).toEqual({
        ...result.earlier,
        attemptId: expect.any(String),
        attemptState: 'interrupted',
        attemptStartedAt: expect.any(Number),
        attemptFinishedAt: expect.any(Number),
      })
      expect(result.source?.attemptId).not.toBe(result.earlier.attemptId)
      // The narrative it was to replace went over with it.
      expect(result.target).toEqual(result.source)
    },
    120_000,
  )

  realTest(
    'negative control: without the admission the tool writes the frozen source — the switch fails or loses the row',
    async () => {
      const result = await realSwitch('no-admission', () => pluginWrite('no-admission'))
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
