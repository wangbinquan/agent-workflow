// RFC-338 AC-11 — real-socket large-database maintenance responsiveness gate.
//
// The regular workflow runs 50 mixed clients; the scheduled tier runs 100.
// Both reuse RFC-311's seed (100k tasks / 3M node runs / ~10M events), boot
// the separately compiled daemon, open one real WebSocket per client, and
// compare control vs maintenance windows while every cleanup owner is queued.

import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { liveSqliteGeneration } from '../e2e/storage'

import {
  HEAVY_MAINTENANCE_JOB_KEYS,
  maintenanceJobSpec,
} from '../packages/backend/src/platform/background/maintenanceCatalog'
import { failedMaintenanceJobs } from '../packages/backend/tests/helpers/maintenanceRuns'
import { openDb } from '../packages/backend/tests/helpers/sqliteDatabase'
import { createMaintenanceRunStore } from '../packages/backend/src/modules/system-operations/infrastructure/maintenanceRunStore'
import {
  MaintenanceStatusSchema,
  type MaintenanceJobKey,
  type MaintenanceStatus,
} from '../packages/shared/src/index'
import {
  defaultBinaryPath,
  startDaemon,
  type DaemonHandle,
  type DaemonProcessDiagnostics,
} from '../e2e/harness'

interface Args {
  readonly clients: number
  readonly durationMs: number
  readonly clientPauseMs: number
  readonly scale: 'full' | 'small'
  readonly reportPath: string
  readonly binary: string
  readonly keepHome: boolean
  readonly preparedDbCache?: string
}

interface DatasetCounts {
  readonly tasks: number
  readonly nodeRuns: number
  readonly events: number
  readonly webhookDeliveries: number
  readonly cachedRepos: number
  readonly dbBytes: number
}

export interface DatasetPreparation {
  readonly tasksTerminalized: number
  readonly nodeRunsTerminalized: number
  readonly elapsedMs: number
}

export interface SqliteSchemaFingerprint {
  readonly schemaVersion: number
  readonly contractDigest: string
  readonly sqlitePlanDigest: string
}

export interface PreparedSoakDbCacheMeta {
  readonly version: 1
  readonly scale: 'full' | 'small'
  readonly schemaVersion: number
  readonly contractDigest: string
  readonly sqlitePlanDigest: string
  readonly preparation: DatasetPreparation
}

interface LatencyStats {
  readonly count: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly maxMs: number
}

interface PhaseReport {
  readonly label: 'control' | 'maintenance'
  readonly durationMs: number
  readonly clients: number
  readonly api: LatencyStats
  readonly reads: LatencyStats
  readonly foregroundWrites: LatencyStats
  readonly routes: Readonly<Record<string, LatencyStats>>
  readonly httpErrors: number
  readonly timeouts: number
  readonly firstErrors: readonly string[]
  readonly websocket: {
    readonly connections: number
    readonly messages: number
    readonly errors: number
    readonly maxGapMs: number
  }
  readonly eventLoop: NonNullable<MaintenanceStatus['eventLoop']> | null
  readonly processMemory: {
    readonly samples: number
    readonly lastRssMib: number | null
    readonly maxRssMib: number | null
  }
  readonly daemon: DaemonProcessDiagnostics
}

export interface TimingSummary {
  readonly count: number
  readonly maxMs: number
  readonly le50Ratio: number
  readonly le250Ratio: number
  readonly p95UpperBoundMs: 50 | 250 | null
}

interface JobReport {
  readonly runId: string
  readonly job: MaintenanceJobKey
  readonly state: string
  readonly slices: number
  readonly counters: Readonly<Record<string, number>>
  readonly elapsedMs: number
  readonly workUnits: number
  readonly throughputPerSecond: number
  readonly errorCode: string | null
  readonly errorMessage: string | null
}

interface SocketProbe {
  readonly socket: WebSocket
  messages: number
  errors: number
  lastMessageAt: number
  maxGapMs: number
  intentionalClose: boolean
  pingTimer: ReturnType<typeof setInterval> | null
  nextNonce: number
}

const ROOT = resolve(import.meta.dir, '..')
const MIGRATIONS = resolve(ROOT, 'packages', 'backend', 'db', 'migrations')
const HARD_FREEZE_MS = 1_000
const SQLITE_P95_MS = 50
const SQLITE_SLOW_MS = 250
/** 语句样本是几千条的稳定池：千分之一越 250ms 就说明有一片慢。 */
const STATEMENT_SLOW_RATIO = 0.001
/** 事务样本只有百来条（一个维护 slice = 一个显式事务），门要宽一档。 */
const TRANSACTION_SLOW_RATIO = 0.02
/** …并且要有绝对条数下限，否则 1/92=1.1% 又退化成单样本尾部门。 */
const TRANSACTION_SLOW_MIN_COUNT = 3
const EVENT_LOOP_GAP_MS = 500

function parseArgs(): Args {
  const argv = process.argv.slice(2)
  const flag = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`)
    return index < 0 ? undefined : argv[index + 1]
  }
  const integer = (name: string, fallback: number, minimum: number): number => {
    const parsed = Number(flag(name) ?? fallback)
    if (!Number.isInteger(parsed) || parsed < minimum) {
      throw new Error(`--${name} must be an integer >= ${minimum}`)
    }
    return parsed
  }
  const scaleRaw = flag('scale') ?? (argv.includes('--small') ? 'small' : 'full')
  if (scaleRaw !== 'full' && scaleRaw !== 'small') {
    throw new Error('--scale must be full or small')
  }
  const preparedDbCacheRaw = flag('prepared-db-cache')
  return {
    clients: integer('clients', 50, 1),
    durationMs: integer('duration-seconds', 60, 5) * 1_000,
    clientPauseMs: integer('client-pause-ms', 100, 0),
    scale: scaleRaw,
    reportPath: resolve(flag('report') ?? 'test-results/rfc338-maintenance-soak.json'),
    binary: resolve(flag('binary') ?? defaultBinaryPath()),
    keepHome: argv.includes('--keep-home'),
    ...(preparedDbCacheRaw ? { preparedDbCache: resolve(preparedDbCacheRaw) } : {}),
  }
}

function currentSha(): string {
  const configured = process.env.RFC338_TARGET_SHA ?? process.env.GITHUB_SHA
  if (configured !== undefined && configured !== '') return configured
  const result = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: ROOT })
  if (result.exitCode !== 0) return 'unknown'
  return result.stdout.toString().trim()
}

function percentile(samples: readonly number[], quantile: number): number {
  if (samples.length === 0) return 0
  const ordered = [...samples].sort((left, right) => left - right)
  return ordered[
    Math.min(ordered.length - 1, Math.max(0, Math.ceil(quantile * ordered.length) - 1))
  ]!
}

/**
 * RFC-349 —— 不用 `Math.max(...samples)`：它把整个数组当**函数实参**展开，样本一多就
 * 直接 `RangeError: Maximum call stack size exceeded`。full 口径（100 客户端 × 180 秒
 * × 三个相位）的延迟样本是几十万条，本机全量取证跑实测在收尾算报告时炸在这里——迁移
 * 本身已经跑完（13,208,635 行、崩溃续跑 26/26），只是报告算不出来。
 */
function maxOf(samples: readonly number[]): number {
  let maximum = 0
  for (const sample of samples) if (sample > maximum) maximum = sample
  return maximum
}

function stats(samples: readonly number[]): LatencyStats {
  return {
    count: samples.length,
    p50Ms: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
    maxMs: maxOf(samples),
  }
}

function processRssMib(pid: number): number | null {
  if (process.platform !== 'linux') return null
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf-8')
    const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/mu)
    return match === null ? null : Number(match[1]) / 1024
  } catch {
    return null
  }
}

async function runSeed(dbPath: string, scale: Args['scale']): Promise<void> {
  const command = [
    process.execPath,
    'run',
    resolve(ROOT, 'scripts', 'perf-seed.ts'),
    '--db',
    dbPath,
    ...(scale === 'small' ? ['--small'] : []),
  ]
  const child = Bun.spawn(command, { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' })
  const code = await child.exited
  if (code !== 0) throw new Error(`perf seed exited ${code}`)
}

function queryCount(raw: Database, table: string): number {
  const row = raw.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }
  return row.n
}

function datasetCounts(dbPath: string): DatasetCounts {
  const raw = new Database(dbPath, { readonly: true })
  try {
    return {
      tasks: queryCount(raw, 'tasks'),
      nodeRuns: queryCount(raw, 'node_runs'),
      events: queryCount(raw, 'node_run_events'),
      webhookDeliveries: queryCount(raw, 'webhook_deliveries'),
      cachedRepos: queryCount(raw, 'cached_repos'),
      dbBytes: statSync(dbPath).size,
    }
  } finally {
    raw.close()
  }
}

export function readSqliteSchemaFingerprint(
  dbPath: string,
  options?: { readonly readonly?: boolean },
): SqliteSchemaFingerprint {
  const raw =
    options?.readonly === false ? new Database(dbPath) : new Database(dbPath, { readonly: true })
  try {
    const row = raw
      .query(
        'SELECT version, contract_digest, sqlite_plan_digest FROM aw_meta_schema_history ORDER BY version DESC LIMIT 1',
      )
      .get() as {
      readonly version?: number
      readonly contract_digest?: string
      readonly sqlite_plan_digest?: string
    } | null
    if (
      row === null ||
      typeof row.version !== 'number' ||
      typeof row.contract_digest !== 'string' ||
      typeof row.sqlite_plan_digest !== 'string'
    ) {
      throw new Error(`missing aw_meta_schema_history row in ${dbPath}`)
    }
    return {
      schemaVersion: row.version,
      contractDigest: row.contract_digest,
      sqlitePlanDigest: row.sqlite_plan_digest,
    }
  } finally {
    raw.close()
  }
}

export function restampSqliteGenerationMetadata(dbPath: string, generationId: string): void {
  const now = Date.now()
  const raw = new Database(dbPath)
  let inTransaction = false
  try {
    raw.exec('BEGIN IMMEDIATE')
    inTransaction = true
    const active = raw
      .query("SELECT generation_id FROM aw_meta_generations WHERE state = 'active'")
      .all() as { readonly generation_id: string }[]
    if (active.length !== 1) {
      throw new Error(
        `expected exactly one active generation row in cached database, found ${active.length}`,
      )
    }
    const previousGenerationId = active[0]!.generation_id
    raw
      .query(
        "UPDATE aw_meta_generations SET generation_id = ?, created_at = ?, activated_at = ? WHERE generation_id = ? AND state = 'active'",
      )
      .run(generationId, now, now, previousGenerationId)
    const updatedFirstWrite = raw
      .query('UPDATE aw_meta_first_write SET generation_id = ? WHERE generation_id = ?')
      .run(generationId, previousGenerationId)
    if (updatedFirstWrite.changes === 0) {
      const existingMarker = raw
        .query('SELECT 1 FROM aw_meta_first_write WHERE generation_id = ?')
        .get(generationId)
      if (!existingMarker) {
        raw
          .query(
            'INSERT INTO aw_meta_first_write (generation_id, first_live_write_at) VALUES (?, NULL)',
          )
          .run(generationId)
      }
    }
    raw.exec('COMMIT')
    inTransaction = false
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch (error) {
    if (inTransaction) {
      try {
        raw.exec('ROLLBACK')
      } catch {
        // Preserve original error.
      }
    }
    throw error
  } finally {
    raw.close()
  }
}

function isValidPreparation(value: unknown): value is DatasetPreparation {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.tasksTerminalized === 'number' &&
    Number.isFinite(candidate.tasksTerminalized) &&
    typeof candidate.nodeRunsTerminalized === 'number' &&
    Number.isFinite(candidate.nodeRunsTerminalized) &&
    typeof candidate.elapsedMs === 'number' &&
    Number.isFinite(candidate.elapsedMs)
  )
}

export function savePreparedSoakDbCache(input: {
  readonly dbPath: string
  readonly cachePath: string
  readonly scale: 'full' | 'small'
  readonly preparation: DatasetPreparation
}): PreparedSoakDbCacheMeta {
  const checkpointDb = new Database(input.dbPath)
  try {
    checkpointDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    checkpointDb.close()
  }
  const fingerprint = readSqliteSchemaFingerprint(input.dbPath)
  const meta: PreparedSoakDbCacheMeta = {
    version: 1,
    scale: input.scale,
    ...fingerprint,
    preparation: input.preparation,
  }
  mkdirSync(dirname(input.cachePath), { recursive: true })
  const tmpCachePath = `${input.cachePath}.${process.pid}.${randomUUID()}.tmp`
  const metaPath = `${input.cachePath}.meta.json`
  const tmpMetaPath = `${metaPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    copyFileSync(input.dbPath, tmpCachePath)
    // Convert the standalone cached copy from WAL to DELETE journal mode so a
    // cold restore without -wal/-shm sidecars can always be opened readonly.
    const cacheCopy = new Database(tmpCachePath)
    try {
      cacheCopy.exec('PRAGMA journal_mode = DELETE')
    } finally {
      cacheCopy.close()
    }
    rmSync(`${tmpCachePath}-wal`, { force: true })
    rmSync(`${tmpCachePath}-shm`, { force: true })
    renameSync(tmpCachePath, input.cachePath)
    writeFileSync(tmpMetaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf-8')
    renameSync(tmpMetaPath, metaPath)
    return meta
  } finally {
    rmSync(tmpCachePath, { force: true })
    rmSync(`${tmpCachePath}-wal`, { force: true })
    rmSync(`${tmpCachePath}-shm`, { force: true })
    rmSync(tmpMetaPath, { force: true })
  }
}

export function restorePreparedSoakDbCache(input: {
  readonly dbPath: string
  readonly cachePath: string
  readonly generationId: string
  readonly scale: 'full' | 'small'
}):
  | { readonly restored: true; readonly preparation: DatasetPreparation }
  | { readonly restored: false; readonly reason: string } {
  if (!existsSync(input.cachePath)) return { restored: false, reason: 'cache file missing' }
  const metaPath = `${input.cachePath}.meta.json`
  if (!existsSync(metaPath)) return { restored: false, reason: 'cache metadata missing' }

  const expected = readSqliteSchemaFingerprint(input.dbPath, { readonly: false })
  let parsed: Partial<PreparedSoakDbCacheMeta>
  try {
    parsed = JSON.parse(readFileSync(metaPath, 'utf-8')) as Partial<PreparedSoakDbCacheMeta>
  } catch (error) {
    return {
      restored: false,
      reason: `unreadable cache metadata (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  if (
    parsed.version !== 1 ||
    parsed.scale !== input.scale ||
    parsed.schemaVersion !== expected.schemaVersion ||
    parsed.contractDigest !== expected.contractDigest ||
    parsed.sqlitePlanDigest !== expected.sqlitePlanDigest ||
    !isValidPreparation(parsed.preparation)
  ) {
    return {
      restored: false,
      reason: `cache metadata mismatch (scale=${String(parsed.scale)} expected=${input.scale} schemaVersion=${String(parsed.schemaVersion)} expected=${expected.schemaVersion})`,
    }
  }

  const restoreTmpPath = `${input.dbPath}.restore.${process.pid}.${randomUUID()}.tmp`
  try {
    copyFileSync(input.cachePath, restoreTmpPath)
    // Normalize journal mode to DELETE before readonly queries so even a WAL-header
    // cache copy without -wal/-shm sidecars opens cleanly.
    const normalizeDb = new Database(restoreTmpPath)
    try {
      normalizeDb.exec('PRAGMA journal_mode = DELETE')
    } finally {
      normalizeDb.close()
    }
    const cachedFingerprint = readSqliteSchemaFingerprint(restoreTmpPath)
    if (
      cachedFingerprint.schemaVersion !== expected.schemaVersion ||
      cachedFingerprint.contractDigest !== expected.contractDigest ||
      cachedFingerprint.sqlitePlanDigest !== expected.sqlitePlanDigest
    ) {
      return { restored: false, reason: 'cached database schema fingerprint mismatch' }
    }
    const cachedCounts = datasetCounts(restoreTmpPath)
    if (cachedCounts.tasks <= 0 || cachedCounts.nodeRuns <= 0 || cachedCounts.events <= 0) {
      return { restored: false, reason: 'cached database has empty soak tables' }
    }
    restampSqliteGenerationMetadata(restoreTmpPath, input.generationId)
    rmSync(`${input.dbPath}-wal`, { force: true })
    rmSync(`${input.dbPath}-shm`, { force: true })
    rmSync(`${restoreTmpPath}-wal`, { force: true })
    rmSync(`${restoreTmpPath}-shm`, { force: true })
    renameSync(restoreTmpPath, input.dbPath)
    return { restored: true, preparation: parsed.preparation }
  } catch (error) {
    return {
      restored: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  } finally {
    rmSync(restoreTmpPath, { force: true })
    rmSync(`${restoreTmpPath}-wal`, { force: true })
    rmSync(`${restoreTmpPath}-shm`, { force: true })
  }
}

export function prepareSoakDataset(dbPath: string): DatasetPreparation {
  // RFC-311's capacity fixture deliberately leaves 2/7 rows pending/running.
  // Reaping ~857k synthetic runs one by one is a separate cold-recovery
  // benchmark and can consume minutes before HTTP binds. Terminalize only that
  // synthetic population offline so this gate measures RFC-338 maintenance
  // over the same row counts. Cold-start time remains explicit in the report.
  const raw = new Database(dbPath)
  const startedAt = performance.now()
  try {
    raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; BEGIN IMMEDIATE;')
    // Epoch 2 keeps process identity in the runtime companion. Clear only the
    // same synthetic active population, before changing its node_runs status.
    raw
      .query(
        `UPDATE node_run_runtime_states SET pid = NULL
          WHERE node_run_id IN (SELECT id FROM node_runs WHERE status IN ('running', 'pending'))`,
      )
      .run()
    const nodeRuns = raw
      .query(
        `UPDATE node_runs
            SET status = 'done',
                finished_at = coalesce(finished_at, started_at, ?),
                exit_code = coalesce(exit_code, 0)
          WHERE status IN ('running', 'pending')`,
      )
      .run(Date.now())
    const tasks = raw
      .query(
        `UPDATE tasks
            SET status = 'done',
                finished_at = coalesce(finished_at, started_at, ?)
          WHERE status IN ('running', 'pending')`,
      )
      .run(Date.now())
    raw.exec('COMMIT;')
    return {
      tasksTerminalized: tasks.changes,
      nodeRunsTerminalized: nodeRuns.changes,
      elapsedMs: performance.now() - startedAt,
    }
  } catch (error) {
    try {
      raw.exec('ROLLBACK;')
    } catch {
      // Preserve the original preparation failure.
    }
    throw error
  } finally {
    raw.close()
  }
}

async function maintenanceStatus(daemon: DaemonHandle): Promise<MaintenanceStatus> {
  const response = await fetch(`${daemon.baseUrl}/api/maintenance/status`, {
    headers: { authorization: `Bearer ${daemon.token}` },
    signal: AbortSignal.timeout(5_000),
  })
  const body = await response.text()
  if (!response.ok) {
    throw new Error(
      `maintenance status returned ${response.status}${body === '' ? '' : ` ${body.replace(/\s+/gu, ' ').slice(0, 240)}`}`,
    )
  }
  return MaintenanceStatusSchema.parse(JSON.parse(body))
}

async function observeMaintenanceStatus(daemon: DaemonHandle): Promise<{
  readonly status: MaintenanceStatus | null
  readonly errors: readonly string[]
}> {
  const errors: string[] = []
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      return { status: await maintenanceStatus(daemon), errors }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
      if (attempt < 9) await Bun.sleep(100)
    }
  }
  return { status: null, errors }
}

async function waitForBootMaintenance(daemon: DaemonHandle): Promise<void> {
  // Heavy schedule catch-up has a deliberate 30-second boot delay and
  // lifecycleInvariants uses five seconds. Wait past both before declaring the
  // control window clean, then require the durable queue to drain (or fail
  // loudly with its projection). Config makes this catch-up a no-op; the
  // maintenance phase below queues the measured payloads explicitly.
  await Bun.sleep(31_000)
  const deadline = Date.now() + 120_000
  let latest: MaintenanceStatus | null = null
  let lastStatusError: string | null = null
  while (Date.now() < deadline) {
    try {
      latest = await maintenanceStatus(daemon)
      lastStatusError = null
    } catch (error) {
      lastStatusError = error instanceof Error ? error.message : String(error)
      await Bun.sleep(250)
      continue
    }
    const failed = failedMaintenanceJobs(latest)
    if (failed.length > 0) throw new Error(`boot maintenance failed: ${JSON.stringify(failed)}`)
    if (latest.worker.state === 'ready' && latest.active === null && latest.backlog.length === 0) {
      return
    }
    await Bun.sleep(250)
  }
  throw new Error(`boot maintenance did not drain: ${JSON.stringify({ latest, lastStatusError })}`)
}

function candidateTaskIds(taskCount: number): string[] {
  return Array.from(
    { length: taskCount },
    (_, index) => `perftask${String(index).padStart(7, '0')}`,
  )
}

async function openSocketProbe(daemon: DaemonHandle): Promise<SocketProbe> {
  const url = new URL(daemon.baseUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/ws/tasks'
  url.searchParams.set('token', daemon.token)
  const startedAt = performance.now()
  const socket = new WebSocket(url)
  const probe: SocketProbe = {
    socket,
    messages: 0,
    errors: 0,
    lastMessageAt: startedAt,
    maxGapMs: 0,
    intentionalClose: false,
    pingTimer: null,
    nextNonce: 0,
  }
  await new Promise<void>((resolveOpen, rejectOpen) => {
    const timeout = setTimeout(() => rejectOpen(new Error('websocket hello timeout')), 5_000)
    socket.addEventListener('message', (event) => {
      let frame: unknown
      try {
        frame = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (
        frame === null ||
        typeof frame !== 'object' ||
        (frame as { type?: unknown }).type !== 'pong'
      ) {
        if (probe.messages === 0) {
          clearTimeout(timeout)
          resolveOpen()
        }
        return
      }
      const now = performance.now()
      probe.maxGapMs = Math.max(probe.maxGapMs, now - probe.lastMessageAt)
      probe.lastMessageAt = now
      probe.messages += 1
    })
    socket.addEventListener('error', () => {
      probe.errors += 1
      clearTimeout(timeout)
      rejectOpen(new Error('websocket transport error before hello'))
    })
    socket.addEventListener('close', () => {
      if (!probe.intentionalClose) probe.errors += 1
    })
  })
  probe.lastMessageAt = performance.now()
  probe.pingTimer = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) return
    socket.send(JSON.stringify({ type: 'ping', nonce: probe.nextNonce++ }))
  }, 250)
  return probe
}

async function runPhase(input: {
  readonly label: PhaseReport['label']
  readonly daemon: DaemonHandle
  readonly args: Args
  readonly taskIds: readonly string[]
  readonly beforeRequests?: () => Promise<void> | void
}): Promise<PhaseReport> {
  console.log(`[maintenance-soak] ${input.label}: opening ${input.args.clients} WebSockets`)
  const sockets = await Promise.all(
    Array.from({ length: input.args.clients }, () => openSocketProbe(input.daemon)),
  )
  await input.beforeRequests?.()

  const apiSamples: number[] = []
  const readSamples: number[] = []
  const writeSamples: number[] = []
  const routeSamples = new Map<string, number[]>()
  const rssSamples: number[] = []
  const firstErrors: string[] = []
  let httpErrors = 0
  let timeouts = 0
  let taskCursor = 0
  const startedAt = Date.now()
  const deadline = startedAt + input.args.durationMs
  const headers = { authorization: `Bearer ${input.daemon.token}` }
  const readPaths = [
    '/api/tasks?limit=50',
    '/api/tasks?limit=50&status=running',
    '/api/cached-repos?limit=50',
    '/api/overview',
  ] as const
  const sampleRss = (): void => {
    const rss = processRssMib(input.daemon.pid)
    if (rss !== null) rssSamples.push(rss)
  }
  sampleRss()
  const rssTimer = setInterval(sampleRss, 1_000)

  const request = async (
    path: string,
    method: 'GET' | 'PUT',
    write: boolean,
    body?: string,
  ): Promise<void> => {
    const beganAt = performance.now()
    const routeKey = `${method} ${path.replace(/\/perftask\d{7}(?=\/|$)/u, '/:taskId')}`
    try {
      const response = await fetch(`${input.daemon.baseUrl}${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(5_000),
      })
      const responseBody = await response.text()
      const elapsed = performance.now() - beganAt
      apiSamples.push(elapsed)
      ;(write ? writeSamples : readSamples).push(elapsed)
      const samples = routeSamples.get(routeKey) ?? []
      samples.push(elapsed)
      routeSamples.set(routeKey, samples)
      if (response.status !== 200) {
        httpErrors += 1
        if (firstErrors.length < 10) {
          const detail = responseBody.replace(/\s+/gu, ' ').slice(0, 240)
          firstErrors.push(
            `${method} ${path} -> ${response.status}${detail === '' ? '' : ` ${detail}`}`,
          )
        }
      }
    } catch (error) {
      const elapsed = performance.now() - beganAt
      apiSamples.push(elapsed)
      ;(write ? writeSamples : readSamples).push(elapsed)
      const samples = routeSamples.get(routeKey) ?? []
      samples.push(elapsed)
      routeSamples.set(routeKey, samples)
      httpErrors += 1
      if (error instanceof DOMException && error.name === 'TimeoutError') timeouts += 1
      if (firstErrors.length < 10) {
        firstErrors.push(`${method} ${path} -> ${error instanceof Error ? error.message : error}`)
      }
    }
  }

  await Promise.all(
    Array.from({ length: input.args.clients }, async (_, clientIndex) => {
      let iteration = 0
      while (Date.now() < deadline) {
        const shouldWrite = clientIndex % 5 === 0 && iteration % 4 === 3
        if (shouldWrite && taskCursor < input.taskIds.length) {
          const taskId = input.taskIds[taskCursor++]!
          await request(
            `/api/tasks/${encodeURIComponent(taskId)}/members`,
            'PUT',
            true,
            JSON.stringify({ members: [] }),
          )
        } else if (iteration % 5 === 4) {
          const detailIndex =
            (clientIndex * 97 + iteration * 13) % Math.max(1, input.taskIds.length)
          const taskId = input.taskIds[detailIndex] ?? 'perftask0000000'
          await request(`/api/tasks/${encodeURIComponent(taskId)}`, 'GET', false)
        } else {
          await request(readPaths[(clientIndex + iteration) % readPaths.length]!, 'GET', false)
        }
        iteration += 1
        if (input.args.clientPauseMs > 0) await Bun.sleep(input.args.clientPauseMs)
      }
    }),
  )

  clearInterval(rssTimer)
  const endedAt = performance.now()
  const statusObservation = await observeMaintenanceStatus(input.daemon)
  httpErrors += statusObservation.errors.length
  for (const error of statusObservation.errors) {
    if (firstErrors.length < 10) firstErrors.push(`GET /api/maintenance/status -> ${error}`)
  }
  for (const probe of sockets) {
    probe.maxGapMs = Math.max(probe.maxGapMs, endedAt - probe.lastMessageAt)
    probe.intentionalClose = true
    if (probe.pingTimer !== null) clearInterval(probe.pingTimer)
    probe.socket.close()
  }
  const report: PhaseReport = {
    label: input.label,
    durationMs: Date.now() - startedAt,
    clients: input.args.clients,
    api: stats(apiSamples),
    reads: stats(readSamples),
    foregroundWrites: stats(writeSamples),
    routes: Object.fromEntries(
      [...routeSamples.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([route, samples]) => [route, stats(samples)]),
    ),
    httpErrors,
    timeouts,
    firstErrors,
    websocket: {
      connections: sockets.length,
      messages: sockets.reduce((sum, probe) => sum + probe.messages, 0),
      errors: sockets.reduce((sum, probe) => sum + probe.errors, 0),
      maxGapMs: sockets.reduce((maximum, probe) => Math.max(maximum, probe.maxGapMs), 0),
    },
    eventLoop: statusObservation.status?.eventLoop ?? null,
    processMemory: {
      samples: rssSamples.length,
      lastRssMib: rssSamples.at(-1) ?? null,
      maxRssMib: rssSamples.length === 0 ? null : maxOf(rssSamples),
    },
    daemon: input.daemon.diagnostics(),
  }
  console.log(
    `[maintenance-soak] ${input.label}: api p95=${report.api.p95Ms.toFixed(1)}ms ` +
      `max=${report.api.maxMs.toFixed(1)}ms writeMax=${report.foregroundWrites.maxMs.toFixed(1)}ms ` +
      `wsMaxGap=${report.websocket.maxGapMs.toFixed(1)}ms ` +
      `eventLoopMax=${report.eventLoop?.maxGapMs.toFixed(1) ?? 'n/a'}ms errors=${httpErrors}`,
  )
  return report
}

function heavyPayloads(expectedEvents: number): Record<string, Readonly<Record<string, unknown>>> {
  return {
    worktreeGc: { worktreeAutoGc: { enabled: false }, activeTaskIds: [] },
    webhookDeliveryGc: { bodyRetentionDays: 1, rowRetentionDays: 1 },
    eventsArchive: {
      eventsArchiveThresholds: {
        perNodeRunRows: 50_000,
        globalRows: Math.max(1_000, Math.floor(expectedEvents / 10)),
        perNodeRunBytes: 0,
        globalBytes: 0,
      },
    },
    retentionSweep: { eventStreamRetentionDays: 1, webhookTriggerFiresRetentionDays: 1 },
    taskArchive: { enabled: false, retentionDays: 30, maxTreesPerSweep: 1 },
    backupPrune: {
      retentionCount: 10,
      retentionDays: 30,
      maxTotalBytes: 10 * 1024 * 1024 * 1024,
      protectedKeepCount: 3,
    },
    pluginGenerationGc: {},
    developmentUploadGc: {},
    developmentRetentionSweep: {},
    employeeInputGc: {},
    intentScratchGc: { retentionHours: 24 },
    tokenAuditGc: { retentionDays: 90 },
  }
}

async function enqueueMaintenance(
  store: ReturnType<typeof createMaintenanceRunStore>,
  expectedEvents: number,
): Promise<Array<{ runId: string; job: MaintenanceJobKey }>> {
  const runTag = randomUUID()
  const now = Date.now()
  const payloads = heavyPayloads(expectedEvents)
  const jobs = [...HEAVY_MAINTENANCE_JOB_KEYS, 'walCheckpoint'] as const
  // RFC-359 W8: the run store is a Promise port on both providers; the slots
  // must still be admitted in order so `now + index` keeps its meaning.
  const queued: Array<{ runId: string; job: MaintenanceJobKey }> = []
  for (const [index, job] of jobs.entries()) {
    const runId = randomUUID()
    const spec = maintenanceJobSpec(job)
    const receipt = await store.enqueue({
      id: runId,
      jobKey: job,
      jobClass: spec.class,
      slotKey: `soak:${runTag}:${job}`,
      cycleKey: `soak:${runTag}`,
      payload: job === 'walCheckpoint' ? {} : payloads[job]!,
      scheduledAt: now,
      now: now + index,
    })
    if (!receipt.inserted) throw new Error(`soak run for ${job} was unexpectedly coalesced`)
    queued.push({ runId, job })
  }
  return queued
}

function parseCounters(value: string): Record<string, number> {
  const parsed = JSON.parse(value) as Record<string, unknown>
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]),
    ),
  )
}

function jobReports(
  dbPath: string,
  queued: readonly { runId: string; job: MaintenanceJobKey }[],
): JobReport[] {
  const raw = new Database(dbPath, { readonly: true })
  try {
    const query = raw.query(
      `SELECT state, slice_no, counters_json, error_code, error_message,
              scheduled_at, started_at, finished_at, updated_at
         FROM maintenance_runs WHERE id = ?`,
    )
    return queued.map(({ runId, job }) => {
      const row = query.get(runId) as {
        state: string
        slice_no: number
        counters_json: string
        error_code: string | null
        error_message: string | null
        scheduled_at: number
        started_at: number | null
        finished_at: number | null
        updated_at: number
      } | null
      if (row === null) throw new Error(`missing maintenance run ${runId}`)
      const counters = parseCounters(row.counters_json)
      const workUnits = Object.entries(counters)
        .filter(
          ([key]) =>
            key !== 'countedRows' && !/^(worker|dbStatement|dbTransaction|sqliteBusy)/.test(key),
        )
        .reduce((sum, [, value]) => sum + Math.max(0, value), 0)
      const elapsedMs = Math.max(
        1,
        (row.finished_at ?? row.updated_at) - (row.started_at ?? row.scheduled_at),
      )
      return {
        runId,
        job,
        state: row.state,
        slices: row.slice_no,
        counters,
        elapsedMs,
        workUnits,
        throughputPerSecond: (workUnits * 1_000) / elapsedMs,
        errorCode: row.error_code,
        errorMessage: row.error_message,
      }
    })
  } finally {
    raw.close()
  }
}

function summarizeTiming(
  jobs: readonly JobReport[],
  prefix: 'dbStatement' | 'dbTransaction',
): TimingSummary {
  const count = jobs.reduce((sum, job) => sum + (job.counters[`${prefix}Count`] ?? 0), 0)
  const le50 = jobs.reduce((sum, job) => sum + (job.counters[`${prefix}Le50Ms`] ?? 0), 0)
  const le250 = jobs.reduce((sum, job) => sum + (job.counters[`${prefix}Le250Ms`] ?? 0), 0)
  const maxMs = jobs.reduce(
    (maximum, job) => Math.max(maximum, job.counters[`${prefix}MsMax`] ?? 0),
    0,
  )
  const le50Ratio = count === 0 ? 1 : le50 / count
  const le250Ratio = count === 0 ? 1 : le250 / count
  return {
    count,
    maxMs,
    le50Ratio,
    le250Ratio,
    p95UpperBoundMs: le50Ratio >= 0.95 ? SQLITE_P95_MS : le250Ratio >= 0.95 ? SQLITE_SLOW_MS : null,
  }
}

/** RFC-338 的 SQLite 计时判据（纯函数，独立导出可测：
 *  packages/backend/tests/rfc338-soak-timing-gates.test.ts 用三次真实跑的样本钉住它）。 */
export function sqliteTimingFailures(input: {
  readonly statements: TimingSummary
  readonly transactions: TimingSummary
}): string[] {
  const { statements, transactions } = input
  const failures: string[] = []
  if (statements.count === 0) failures.push('no Worker SQLite statement timings recorded')
  if (statements.le50Ratio < 0.95) {
    failures.push(
      `SQLite statement p95 exceeded ${SQLITE_P95_MS}ms ` +
        `(${(statements.le50Ratio * 100).toFixed(1)}% <=${SQLITE_P95_MS}ms)`,
    )
  }
  // RFC-338 的判据是「维护不许把 daemon 冻住」。此前这里卡的是**单条最慢语句**
  // < 250ms，而这是一个单样本尾部门：夜跑在共享 runner 上跑 50 客户端 + full
  // 种子，三千多条语句里偶尔有一条被调度噪声推到 250~400ms。实测 2026-09-01~02
  // 这一格在**互不相关**的提交上反复红绿（`f10a38bc7` / `39d665b5e` /
  // `2dd8de607` / `1b9b12e6c` / `022c4ca1d` 红，中间夹着 8 次绿），每次都是
  // p95<=50ms、errors=0、只有 max 越线——它测的是 runner 抖动，不是产品回归。
  // 改成两条各自有判别力的判据：**千分之一以上语句越 250ms** 说明真有一片慢
  // （冻结会一次拖慢一批，不会只拖一条）；**单条越 1s** 说明真出现了一次冻结。
  if (statements.le250Ratio < 1 - STATEMENT_SLOW_RATIO) {
    failures.push(
      `SQLite statements over ${SQLITE_SLOW_MS}ms exceeded ${STATEMENT_SLOW_RATIO * 100}% (${(
        (1 - statements.le250Ratio) *
        100
      ).toFixed(2)}% over, count=${statements.count})`,
    )
  }
  if (statements.maxMs >= HARD_FREEZE_MS) {
    failures.push(`SQLite statement max ${statements.maxMs.toFixed(1)}ms >= ${HARD_FREEZE_MS}ms`)
  }
  // 2026-09-19：事务这一半此前漏改，还留着上面那段注释所否定的旧形状
  // （`95% <=50ms` + `单条 < 250ms`），于是同一类抖动继续在这里红。两次实测红：
  //  · `a889b978c`（run 35209174566）是**纯 runner 冻结**：92 个事务里 1 条
  //    565.8ms，同场语句 max 560.6ms；语句那三条判据照常放绿（over250=3/8005
  //    =0.04% < 0.1%、max < 1s），只有事务这两条旧门把它判红。
  //  · `934c31af9`（run 35385151206）更糟，红的原因是 runner **变快了**：事务
  //    样本池就是维护 slice 池（一个 slice = 一个显式事务），而 webhookDeliveryGc
  //    的 slice 分两相——先 ~101 轮 body 相（UPDATE body_json=NULL，10ms 级），
  //    越过相位边界才进 row 相（带两个 notExists 相关子查询的 1000 行批删，
  //    50~150ms 级，见 modules/integration/infrastructure/webhookDeliveryPersistence.ts
  //    的 gcSlice）。push 档的窗口正好落在边界附近：绿的几次只跑到 91~93 个
  //    slice、全在 body 相、删 0 行、max 17~19ms（`04a6535a4` / `85dabac62` /
  //    `fcbbd0962`）；这一次跑到 125 个 slice、跨界删了 25000 行，9/126 越 50ms
  //    就红了。也就是说这条门测的是「这次 runner 快到没快到跨过第 ~101 个
  //    slice」——越快越红；而必然跨界跑满 202 个 slice 的夜跑档反倒是绿的
  //    （`f2e062092` schedule，max 96.2ms）。
  // 按语句那边同一套方式改造：**一片事务越 250ms** 才算真慢（相位边界带来的
  // 1000 行批删本来就在 50~150ms，不是回归；真回归会把整片 row 相 slice 一起
  // 推过 250ms）；**单条越 1s** 才算真冻结。事务样本池只有百来个（92~203），
  // 所以「一片」除比例外还要有绝对条数下限，否则 1/92=1.1% 又退化成单样本门。
  // 50ms 这个量级仍然**照报不误**（摘要里的 p95UpperBoundMs），只是不再当门。
  const transactionsOverSlow = Math.round(transactions.count * (1 - transactions.le250Ratio))
  if (
    transactionsOverSlow >= TRANSACTION_SLOW_MIN_COUNT &&
    transactions.le250Ratio < 1 - TRANSACTION_SLOW_RATIO
  ) {
    failures.push(
      `SQLite transactions over ${SQLITE_SLOW_MS}ms exceeded ${TRANSACTION_SLOW_RATIO * 100}% ` +
        `(${transactionsOverSlow}/${transactions.count})`,
    )
  }
  if (transactions.maxMs >= HARD_FREEZE_MS) {
    failures.push(
      `SQLite transaction max ${transactions.maxMs.toFixed(1)}ms >= ${HARD_FREEZE_MS}ms`,
    )
  }
  return failures
}

function phaseFailures(phase: PhaseReport): string[] {
  const failures: string[] = []
  if (phase.daemon.exitCode !== null || phase.daemon.signalCode !== null) {
    failures.push(
      `${phase.label}: daemon exited code=${phase.daemon.exitCode ?? 'null'} signal=${phase.daemon.signalCode ?? 'null'}`,
    )
  }
  if (phase.httpErrors !== 0) failures.push(`${phase.label}: HTTP errors=${phase.httpErrors}`)
  if (phase.timeouts !== 0) failures.push(`${phase.label}: timeouts=${phase.timeouts}`)
  if (phase.websocket.errors !== 0) {
    failures.push(`${phase.label}: WebSocket errors=${phase.websocket.errors}`)
  }
  if (phase.api.maxMs >= HARD_FREEZE_MS) {
    failures.push(`${phase.label}: API max ${phase.api.maxMs.toFixed(1)}ms >= ${HARD_FREEZE_MS}ms`)
  }
  if (phase.foregroundWrites.count === 0) failures.push(`${phase.label}: no foreground writes`)
  if (phase.foregroundWrites.maxMs >= HARD_FREEZE_MS) {
    failures.push(
      `${phase.label}: foreground write max ${phase.foregroundWrites.maxMs.toFixed(1)}ms >= ${HARD_FREEZE_MS}ms`,
    )
  }
  if (phase.websocket.maxGapMs >= HARD_FREEZE_MS) {
    failures.push(
      `${phase.label}: WebSocket max gap ${phase.websocket.maxGapMs.toFixed(1)}ms >= ${HARD_FREEZE_MS}ms`,
    )
  }
  if (phase.eventLoop === null || phase.eventLoop.sampleCount === 0) {
    failures.push(`${phase.label}: no daemon event-loop samples`)
  } else if (phase.eventLoop.maxGapMs >= EVENT_LOOP_GAP_MS) {
    failures.push(
      `${phase.label}: event-loop max gap ${phase.eventLoop.maxGapMs.toFixed(1)}ms >= ${EVENT_LOOP_GAP_MS}ms`,
    )
  }
  return failures
}

function markdown(report: {
  targetSha: string
  args: Args
  before: DatasetCounts
  after: DatasetCounts
  control: PhaseReport
  maintenance: PhaseReport
  statements: TimingSummary
  transactions: TimingSummary
  jobs: readonly JobReport[]
  failures: readonly string[]
  preparation: DatasetPreparation
  coldStartMs: number
}): string {
  const row = (phase: PhaseReport): string =>
    `| ${phase.label} | ${phase.api.p50Ms.toFixed(1)} | ${phase.api.p95Ms.toFixed(1)} | ${phase.api.maxMs.toFixed(1)} | ${phase.foregroundWrites.maxMs.toFixed(1)} | ${phase.websocket.maxGapMs.toFixed(1)} | ${phase.eventLoop?.maxGapMs.toFixed(1) ?? 'n/a'} | ${phase.httpErrors} |`
  return (
    `# RFC-338 maintenance soak\n\n` +
    `- Target SHA: \`${report.targetSha}\`\n` +
    `- Tier: ${report.args.clients} clients, ${report.args.scale} seed, ${(report.args.durationMs / 1_000).toFixed(0)}s per phase\n` +
    `- Dataset: ${report.before.tasks} tasks / ${report.before.nodeRuns} node runs / ${report.before.events} events / ${report.before.webhookDeliveries} webhook deliveries / ${report.before.cachedRepos} repos\n` +
    `- Fixture prep: ${report.preparation.tasksTerminalized} synthetic tasks + ${report.preparation.nodeRunsTerminalized} synthetic node runs terminalized offline in ${report.preparation.elapsedMs.toFixed(1)}ms\n` +
    `- Cold start to authenticated ready: ${report.coldStartMs.toFixed(1)}ms\n` +
    `- Daemon RSS: control max=${report.control.processMemory.maxRssMib?.toFixed(1) ?? 'n/a'} MiB; maintenance max=${report.maintenance.processMemory.maxRssMib?.toFixed(1) ?? 'n/a'} MiB\n` +
    `- Daemon terminal state: code=${report.maintenance.daemon.exitCode ?? 'running'}, signal=${report.maintenance.daemon.signalCode ?? 'none'}\n` +
    `- Verdict: **${report.failures.length === 0 ? 'PASS' : 'FAIL'}**\n\n` +
    `| phase | API p50 ms | API p95 ms | API max ms | write max ms | WS max gap ms | event-loop max gap ms | errors |\n` +
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n` +
    `${row(report.control)}\n${row(report.maintenance)}\n\n` +
    `SQLite statements: count=${report.statements.count}, p95<=${report.statements.p95UpperBoundMs ?? '>250'}ms, max=${report.statements.maxMs.toFixed(1)}ms. ` +
    `Explicit transactions: count=${report.transactions.count}, p95<=${report.transactions.p95UpperBoundMs ?? '>250'}ms, max=${report.transactions.maxMs.toFixed(1)}ms.\n\n` +
    `Backlog delta: events ${report.before.events} -> ${report.after.events}; webhook deliveries ${report.before.webhookDeliveries} -> ${report.after.webhookDeliveries}.\n\n` +
    `## Jobs\n\n` +
    `| job | state | slices | work units | throughput/s | busy deferrals |\n| --- | --- | ---: | ---: | ---: | ---: |\n` +
    report.jobs
      .map(
        (job) =>
          `| ${job.job} | ${job.state} | ${job.slices} | ${job.workUnits} | ${job.throughputPerSecond.toFixed(1)} | ${job.counters.sqliteBusyDeferrals ?? 0} |`,
      )
      .join('\n') +
    (report.failures.length === 0
      ? '\n'
      : `\n\n## Failures\n\n${report.failures.map((failure) => `- ${failure}`).join('\n')}\n`)
  )
}

async function main(): Promise<void> {
  const args = parseArgs()
  const targetSha = currentSha()
  const root = mkdtempSync(join(tmpdir(), 'aw-rfc338-soak-'))
  const home = join(root, 'home')
  const now = new Date(Date.now() + 12 * 60 * 60_000)
  const dailyAt = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`
  const configOverrides = {
    maintenanceSchedule: { kind: 'daily', at: dailyAt, timezone: 'UTC' },
    eventsArchiveThresholds: {
      perNodeRunRows: 1_000_000_000,
      globalRows: 1_000_000_000,
      // The capacity fixture's payload bytes exceed the production byte
      // watermark long before its row watermark. Disable both byte dimensions
      // only for boot catch-up; the measured phase enqueues its own low row
      // threshold and therefore still archives real rows.
      perNodeRunBytes: 0,
      globalBytes: 0,
    },
    webhookDeliveryBodyRetentionDays: 3_650,
    webhookDeliveryRowRetentionDays: 3_650,
    eventStreamRetentionDays: 3_650,
    webhookTriggerFiresRetentionDays: 3_650,
    tokenAuditRetentionDays: 3_650,
    taskArchive: { enabled: false, retentionDays: 30, maxTreesPerSweep: 1 },
    worktreeAutoGc: { enabled: false },
  }
  let daemon: DaemonHandle | null = null
  let probeDb: ReturnType<typeof openDb> | null = null
  try {
    console.log(`[maintenance-soak] target=${targetSha} binary=${args.binary}`)
    console.log('[maintenance-soak] initializing durable home')
    daemon = await startDaemon({ binary: args.binary, home, configOverrides })
    await daemon.stop()
    daemon = null

    const { path: dbPath, generationId } = liveSqliteGeneration(home)
    let preparation: DatasetPreparation = {
      tasksTerminalized: 0,
      nodeRunsTerminalized: 0,
      elapsedMs: 0,
    }
    let usedPreparedCache = false
    if (args.preparedDbCache !== undefined && existsSync(args.preparedDbCache)) {
      const restored = restorePreparedSoakDbCache({
        dbPath,
        cachePath: args.preparedDbCache,
        generationId,
        scale: args.scale,
      })
      if (restored.restored) {
        preparation = restored.preparation
        usedPreparedCache = true
        console.log(`[maintenance-soak] restored prepared database from ${args.preparedDbCache}`)
      } else {
        console.warn(
          `[maintenance-soak] prepared database cache unusable (${restored.reason}); rebuilding seed`,
        )
      }
    }
    if (!usedPreparedCache) {
      await runSeed(dbPath, args.scale)
      preparation = prepareSoakDataset(dbPath)
      if (args.preparedDbCache !== undefined) {
        savePreparedSoakDbCache({
          dbPath,
          cachePath: args.preparedDbCache,
          scale: args.scale,
          preparation,
        })
        console.log(`[maintenance-soak] saved prepared database cache to ${args.preparedDbCache}`)
      }
    }
    const before = datasetCounts(dbPath)
    console.log(
      `[maintenance-soak] seeded ${JSON.stringify(before)} preparation=${JSON.stringify(preparation!)}`,
    )

    const coldStartBeganAt = performance.now()
    daemon = await startDaemon({
      binary: args.binary,
      home,
      configOverrides,
      readyTimeoutMs: args.scale === 'full' ? 300_000 : 30_000,
    })
    const coldStartMs = performance.now() - coldStartBeganAt
    await waitForBootMaintenance(daemon)
    const taskIds = candidateTaskIds(before.tasks)
    const split = Math.floor(taskIds.length / 2)
    const control = await runPhase({
      label: 'control',
      daemon,
      args,
      taskIds: taskIds.slice(0, split),
    })

    probeDb = openDb({
      path: dbPath,
      generationId,
      migrationsFolder: MIGRATIONS,
      skipMigrations: true,
      skipIntegrityCheck: true,
      journalMode: 'preserve',
      busyTimeoutMs: 5_000,
      slowQueryMs: 0,
    })
    const store = createMaintenanceRunStore(probeDb)
    let queued: Array<{ runId: string; job: MaintenanceJobKey }> = []
    const maintenance = await runPhase({
      label: 'maintenance',
      daemon,
      args,
      taskIds: taskIds.slice(split),
      beforeRequests: async () => {
        queued = await enqueueMaintenance(store, before.events)
        console.log(`[maintenance-soak] queued ${queued.length} maintenance jobs`)
      },
    })
    const jobs = jobReports(dbPath, queued)
    const after = datasetCounts(dbPath)
    const statements = summarizeTiming(jobs, 'dbStatement')
    const transactions = summarizeTiming(jobs, 'dbTransaction')
    const failures = [
      ...phaseFailures(control),
      ...phaseFailures(maintenance),
      ...jobs
        .filter((job) => job.state === 'failed')
        .map((job) => `${job.job}: ${job.errorCode ?? 'failed'} ${job.errorMessage ?? ''}`.trim()),
    ]
    if (jobs.every((job) => job.slices === 0)) failures.push('no maintenance job completed a slice')
    failures.push(...sqliteTimingFailures({ statements, transactions }))

    const report = {
      version: 1,
      generatedAt: new Date().toISOString(),
      targetSha,
      tier: { clients: args.clients, scale: args.scale, durationMs: args.durationMs },
      thresholds: {
        wholeSiteFreezeMs: HARD_FREEZE_MS,
        eventLoopGapMs: EVENT_LOOP_GAP_MS,
        sqliteStatementP95Ms: SQLITE_P95_MS,
        sqliteSlowMs: SQLITE_SLOW_MS,
        sqliteStatementSlowRatio: STATEMENT_SLOW_RATIO,
        sqliteTransactionSlowRatio: TRANSACTION_SLOW_RATIO,
        sqliteTransactionSlowMinCount: TRANSACTION_SLOW_MIN_COUNT,
      },
      dataset: { before, after, preparation, coldStartMs },
      phases: { control, maintenance },
      sqlite: { statements, transactions },
      jobs,
      verdict: { ok: failures.length === 0, failures },
    }
    const md = markdown({
      targetSha,
      args,
      before,
      after,
      control,
      maintenance,
      statements,
      transactions,
      jobs,
      failures,
      preparation,
      coldStartMs,
    })
    mkdirSync(dirname(args.reportPath), { recursive: true })
    writeFileSync(args.reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8')
    writeFileSync(args.reportPath.replace(/\.json$/u, '.md'), md, 'utf-8')
    if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, md, 'utf-8')
    }
    console.log(md)
    if (failures.length > 0) throw new Error(`RFC-338 soak failed: ${failures.join('; ')}`)
  } finally {
    if (probeDb !== null) {
      ;(probeDb as unknown as { $client: { close(): void } }).$client.close()
    }
    if (daemon !== null) await daemon.stop().catch(() => undefined)
    if (args.keepHome) console.log(`[maintenance-soak] preserved home ${home}`)
    else rmSync(root, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  await main()
}
