// RFC-629 / RFC-631: concurrent isolated-database runner for `ci-work.yml:test-backend-postgresql`.
// Zero third-party dependencies: runs directly under Bun using `Bun.SQL`, `node:*`,
// `./backend-shards`, and `./rfc359-p0-mutations-core`.
//
// Each concurrent gate worker slot receives its own ephemeral PostgreSQL database
// (`aw_pg_gate_<pid>_<slot>`) so suites that connect directly to `AW_TEST_POSTGRESQL_URL` /
// `RFC357_DATABASE_URL` and execute `DROP SCHEMA public CASCADE` never race each other, while
// `describeEachProvider` suites still share one cluster-wide template database keyed without URL pathname.
// When `--with-p0-mutations-dir=<dir>` is provided, workers that finish gate files seamlessly join
// the RFC-359 P0 historical mutation DAG on the same concurrency pool using `baseEnv` (never `slotEnv`).
import { SQL } from 'bun'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { loadBackendTimingWeights, TEST_BACKEND_POSTGRESQL_FILES } from './backend-shards'
import {
  createP0MutationCoordinator,
  PHASES,
  type P0MutationRunSummary,
  type Phase,
  type Provider,
  type RunPhaseFn,
} from './rfc359-p0-mutations-core'

const SLOT_DB_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/
const SHARED_PG_PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,48}$/
const SKIPPED_REAL_POSTGRESQL_PATTERN = /\(skip\).*real PostgreSQL/

/**
 * RFC-690 P0-7b: Gate files that compare SQLite vs PostgreSQL results inside the same process.
 * They MUST keep dual-engine execution; all other gate files have their SQLite side covered by
 * `test-backend` in the same CI run (or are PG-only) and run PostgreSQL-only here.
 */
export const POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES = Object.freeze([
  'packages/backend/tests/architecture/rfc359-w5-composition-root-route-surface.test.ts',
  'packages/backend/tests/rfc311-perf-guards.test.ts',
] as const)

const POSTGRESQL_GATE_DUAL_ENGINE_PARITY_SET: ReadonlySet<string> = new Set(
  POSTGRESQL_GATE_DUAL_ENGINE_PARITY_FILES,
)

/**
 * RFC-696 T4a: Fast PG-only gate suites that never execute `DROP SCHEMA ... CASCADE` on the
 * slot database and share a single `AW_TEST_PG_SHARED_BATCH=1` Bun worker process inside one
 * slot. All 3 `DROP SCHEMA` suites, all 5 heavy isolated suites, and both dual-engine parity
 * suites remain strictly isolated in their own processes.
 */
export const POSTGRESQL_GATE_SHARED_BATCH_FILES = Object.freeze([
  'packages/backend/tests/rfc357-page-parity.test.ts',
  'packages/backend/tests/rfc357-task-list-authorization.test.ts',
  'packages/backend/tests/rfc357-provider-portability.test.ts',
  'packages/backend/tests/rfc359-each-provider-harness.test.ts',
  'packages/backend/tests/rfc359-w8-migration-lock-scope.test.ts',
  'packages/backend/tests/rfc359-t2c-review-decision.test.ts',
  'packages/backend/tests/rfc680-development-adapter-definition-rows-boundary.test.ts',
] as const)

const POSTGRESQL_GATE_SHARED_BATCH_SET: ReadonlySet<string> = new Set(
  POSTGRESQL_GATE_SHARED_BATCH_FILES,
)

/**
 * RFC-705 T1e: Sub-second `DROP SCHEMA` PostgreSQL-only gate pair that cleanly executes
 * sequentially inside one slot process without `AW_TEST_PG_SHARED_BATCH` (each recreates its
 * own schema on the dedicated slot URL).
 */
export const POSTGRESQL_GATE_SCHEMA_RESET_PAIR_FILES = Object.freeze([
  'packages/backend/tests/rfc357-postgresql-page.integration.test.ts',
  'packages/backend/tests/rfc359-engine-capabilities.test.ts',
] as const)

const POSTGRESQL_GATE_SCHEMA_RESET_PAIR_SET: ReadonlySet<string> = new Set(
  POSTGRESQL_GATE_SCHEMA_RESET_PAIR_FILES,
)

/**
 * RFC-705 T1e: Gate work units at or above 20s are prioritized ahead of non-root P0 mutation
 * tasks on concurrency >= 4 runners so heavy suites (`release-upgrade-matrix-56`, `tasks.test.ts`,
 * `rfc099`) never get starved behind the 14 P0 mutations.
 */
export const HEAVY_GATE_UNIT_PRIORITY_THRESHOLD_MS = 20_000

export interface RunPostgresqlGateArgs {
  concurrency: number
  logOut?: string
  withP0MutationsDir?: string
}

export interface PostgresqlGateFileResult {
  file: string
  slot: number
  exitCode: number
  durationMs: number
  output: string
}

export interface RunPostgresqlGateOptions {
  files?: readonly string[]
  baseUrl: string
  concurrency: number
  repoRoot: string
  baseEnv?: Record<string, string | undefined>
  logOut?: string
  withP0MutationsDir?: string
  timingWeights?: Readonly<Record<string, number>>
  p0Providers?: readonly Provider[]
  p0Phases?: readonly Phase[]
  p0SourceFiles?: readonly string[]
  runP0Phase?: RunPhaseFn
  onP0Log?: (line: string) => void
  provisionSlot?: (baseUrl: string, databaseName: string) => Promise<void>
  cleanupSlot?: (baseUrl: string, databaseName: string) => Promise<void>
  cleanupBatchPrefix?: (baseUrl: string, prefix: string) => Promise<string[]>
  runFile?: (
    file: string,
    env: Record<string, string | undefined>,
    repoRoot: string,
  ) => Promise<{ exitCode: number; output: string }>
  runBatch?: (
    files: readonly string[],
    env: Record<string, string | undefined>,
    repoRoot: string,
  ) => Promise<{ exitCode: number; output: string }>
}

export function parseRunPostgresqlGateArgs(args: readonly string[]): RunPostgresqlGateArgs {
  let concurrency = 4
  let logOut: string | undefined
  let withP0MutationsDir: string | undefined

  const parseConcurrency = (raw: string | undefined): number => {
    if (raw === undefined || !/^[1-8]$/.test(raw)) {
      throw new Error(`Invalid --concurrency value '${raw ?? '(missing)'}': expected integer 1..8`)
    }
    return Number(raw)
  }

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--concurrency') {
      concurrency = parseConcurrency(args[++index])
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = parseConcurrency(arg.slice('--concurrency='.length))
    } else if (arg === '--log-out') {
      const value = args[++index]
      if (!value) throw new Error('Missing --log-out path')
      logOut = value
    } else if (arg.startsWith('--log-out=')) {
      const value = arg.slice('--log-out='.length)
      if (!value) throw new Error('Missing --log-out path')
      logOut = value
    } else if (arg === '--with-p0-mutations-dir') {
      const value = args[++index]
      if (!value) throw new Error('Missing --with-p0-mutations-dir path')
      withP0MutationsDir = value
    } else if (arg.startsWith('--with-p0-mutations-dir=')) {
      const value = arg.slice('--with-p0-mutations-dir='.length)
      if (!value) throw new Error('Missing --with-p0-mutations-dir path')
      withP0MutationsDir = value
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return { concurrency, logOut, withP0MutationsDir }
}

export function rewritePostgresqlDatabaseUrl(baseUrl: string, databaseName: string): string {
  if (!SLOT_DB_NAME_PATTERN.test(databaseName)) {
    throw new Error(`Invalid PostgreSQL slot database name: ${databaseName}`)
  }
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    throw new Error(`Invalid PostgreSQL URL: ${baseUrl}`)
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Unsupported PostgreSQL URL protocol: ${parsed.protocol}`)
  }
  parsed.pathname = `/${databaseName}`
  return parsed.toString()
}

export function buildPostgresqlSlotEnv(
  baseEnv: Record<string, string | undefined>,
  slotUrl: string,
  slot?: number,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    AW_TEST_POSTGRESQL_URL: slotUrl,
    RFC357_DATABASE_URL: slotUrl,
  }
  if (baseEnv.RFC359_DATABASE_URL !== undefined) {
    env.RFC359_DATABASE_URL = slotUrl
  }
  if (slot !== undefined && Number.isInteger(slot) && slot >= 0 && slot <= 7) {
    env.AW_TEST_PG_TEMPLATE_SLOT = String(slot)
  }
  if (baseEnv.CI === 'true') {
    env.AW_TEST_JOB_IMMUTABLE_ROOT = '1'
  }
  return env
}

export function buildPostgresqlGateFileEnv(
  file: string,
  slotEnv: Record<string, string | undefined>,
  baseEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  if (POSTGRESQL_GATE_DUAL_ENGINE_PARITY_SET.has(file)) {
    return slotEnv
  }
  const explicitProviders = baseEnv.AW_TEST_PROVIDERS?.trim()
  if (explicitProviders) {
    return slotEnv
  }
  return {
    ...slotEnv,
    AW_TEST_PROVIDERS: 'postgresql',
  }
}

export function assertNoSkippedRealPostgresql(combinedOutput: string): void {
  if (SKIPPED_REAL_POSTGRESQL_PATTERN.test(combinedOutput)) {
    throw new Error('At least one real PostgreSQL parity test was skipped; refusing silent green.')
  }
}

export function orderGateFilesLpt(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
): number[] {
  return files
    .map((file, index) => ({
      index,
      weight:
        typeof weights[file] === 'number' && Number.isFinite(weights[file]) ? weights[file]! : 0,
    }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index)
    .map((entry) => entry.index)
}

async function defaultProvisionSlot(baseUrl: string, databaseName: string): Promise<void> {
  if (!SLOT_DB_NAME_PATTERN.test(databaseName)) {
    throw new Error(`Invalid PostgreSQL slot database name: ${databaseName}`)
  }
  const admin = new SQL(baseUrl)
  try {
    await admin.unsafe(`CREATE DATABASE "${databaseName}"`)
  } finally {
    await admin.close()
  }
}

async function defaultCleanupSlot(baseUrl: string, databaseName: string): Promise<void> {
  if (!SLOT_DB_NAME_PATTERN.test(databaseName)) {
    throw new Error(`Invalid PostgreSQL slot database name: ${databaseName}`)
  }
  const admin = new SQL(baseUrl)
  try {
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${databaseName} AND pid <> pg_backend_pid()`
    for (let attempt = 0; attempt < 15; attempt++) {
      const remaining =
        await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${databaseName} AND pid <> pg_backend_pid()`
      if (Number(remaining[0]?.n ?? 0) === 0) break
      await Bun.sleep(50)
    }
    await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`)
  } finally {
    await admin.close()
  }
}

async function defaultCleanupBatchPrefix(baseUrl: string, prefix: string): Promise<string[]> {
  if (!SHARED_PG_PREFIX_PATTERN.test(prefix)) {
    throw new Error(`Invalid PostgreSQL shared-batch database prefix: ${prefix}`)
  }
  const admin = new SQL(baseUrl)
  const dropped: string[] = []
  try {
    const rows = (await admin.unsafe(
      'SELECT datname FROM pg_database WHERE datname LIKE $1 AND datname <> current_database() ORDER BY datname',
      [`${prefix}%`],
    )) as readonly Record<string, unknown>[]
    for (const row of rows) {
      const dbName = String(row['datname'] ?? '')
      if (!SLOT_DB_NAME_PATTERN.test(dbName) || !dbName.startsWith(prefix)) continue
      await admin.unsafe(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      )
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      dropped.push(dbName)
    }
    return dropped
  } finally {
    await admin.close()
  }
}

async function defaultRunFile(
  file: string,
  env: Record<string, string | undefined>,
  repoRoot: string,
): Promise<{ exitCode: number; output: string }> {
  const child = Bun.spawn(['bun', 'test', '--isolate', file], {
    cwd: repoRoot,
    env: env as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const output = stderr ? (stdout ? `${stdout}\n${stderr}` : stderr) : stdout
  return { exitCode, output }
}

async function defaultRunBatch(
  files: readonly string[],
  env: Record<string, string | undefined>,
  repoRoot: string,
): Promise<{ exitCode: number; output: string }> {
  const child = Bun.spawn(['bun', 'test', ...files], {
    cwd: repoRoot,
    env: env as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const output = stderr ? (stdout ? `${stdout}\n${stderr}` : stderr) : stdout
  return { exitCode, output }
}

type PostgresqlGateWorkUnit =
  | {
      readonly kind: 'single'
      readonly index: number
      readonly file: string
      readonly weight: number
    }
  | {
      readonly kind: 'batch'
      readonly indices: readonly number[]
      readonly files: readonly string[]
      readonly weight: number
      readonly dualEngine: boolean
      readonly sharedBatch: boolean
    }

export function buildPostgresqlGateSharedBatchPrefix(pid: number, slot: number): string {
  const prefix = `aw_pg_gb_${pid}_${slot}_`
  if (!SHARED_PG_PREFIX_PATTERN.test(prefix)) {
    throw new Error(`Invalid PostgreSQL gate shared-batch prefix: ${prefix}`)
  }
  return prefix
}

export function buildPostgresqlGateUnits(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  options?: {
    readonly allowBatchExecution?: boolean
    readonly allowSharedBatch?: boolean
  },
): PostgresqlGateWorkUnit[] {
  const allowBatchExecution = options?.allowBatchExecution ?? true
  const allowSharedBatch = options?.allowSharedBatch ?? allowBatchExecution
  const weightOf = (file: string): number =>
    typeof weights[file] === 'number' && Number.isFinite(weights[file]) ? weights[file]! : 0

  const batchableIndices: number[] = []
  const dualEnginePairIndices: number[] = []
  const schemaResetPairIndices: number[] = []
  const singleIndices: number[] = []
  for (let index = 0; index < files.length; index++) {
    const file = files[index]!
    if (
      allowSharedBatch &&
      POSTGRESQL_GATE_SHARED_BATCH_SET.has(file) &&
      !POSTGRESQL_GATE_DUAL_ENGINE_PARITY_SET.has(file)
    ) {
      batchableIndices.push(index)
    } else if (allowBatchExecution && POSTGRESQL_GATE_DUAL_ENGINE_PARITY_SET.has(file)) {
      dualEnginePairIndices.push(index)
    } else if (allowSharedBatch && POSTGRESQL_GATE_SCHEMA_RESET_PAIR_SET.has(file)) {
      schemaResetPairIndices.push(index)
    } else {
      singleIndices.push(index)
    }
  }

  const workUnits: PostgresqlGateWorkUnit[] = []
  const pushBatchOrSingles = (
    indices: readonly number[],
    opts: { readonly dualEngine: boolean; readonly sharedBatch: boolean },
  ): void => {
    if (indices.length >= 2) {
      const batchFiles = indices.map((idx) => files[idx]!)
      const batchWeight = batchFiles.reduce((sum, file) => sum + weightOf(file), 0)
      workUnits.push({
        kind: 'batch',
        indices,
        files: batchFiles,
        weight: batchWeight,
        dualEngine: opts.dualEngine,
        sharedBatch: opts.sharedBatch,
      })
    } else {
      singleIndices.push(...indices)
    }
  }
  pushBatchOrSingles(batchableIndices, { dualEngine: false, sharedBatch: true })
  // Pair (a): dual-engine parity pair — MUST NOT set AW_TEST_PROVIDERS=postgresql or shared batch.
  pushBatchOrSingles(dualEnginePairIndices, { dualEngine: true, sharedBatch: false })
  // Pair (b): sub-second DROP SCHEMA PG-only pair — PG-only, no AW_TEST_PG_SHARED_BATCH.
  pushBatchOrSingles(schemaResetPairIndices, { dualEngine: false, sharedBatch: false })

  for (const index of singleIndices) {
    const file = files[index]!
    workUnits.push({
      kind: 'single',
      index,
      file,
      weight: weightOf(file),
    })
  }
  workUnits.sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight
    const aFirst = a.kind === 'batch' ? a.indices[0]! : a.index
    const bFirst = b.kind === 'batch' ? b.indices[0]! : b.index
    return aFirst - bFirst
  })
  return workUnits
}

export async function runPostgresqlGate(options: RunPostgresqlGateOptions): Promise<{
  results: PostgresqlGateFileResult[]
  combinedOutput: string
  failedFiles: string[]
  p0Summary?: P0MutationRunSummary
}> {
  const files = options.files ?? TEST_BACKEND_POSTGRESQL_FILES
  if (files.length === 0) {
    throw new Error('TEST_BACKEND_POSTGRESQL_FILES must not be empty')
  }
  if (
    !Number.isInteger(options.concurrency) ||
    options.concurrency < 1 ||
    options.concurrency > 8
  ) {
    throw new Error(`Invalid concurrency: ${options.concurrency}`)
  }
  const provisionSlot = options.provisionSlot ?? defaultProvisionSlot
  const cleanupSlot = options.cleanupSlot ?? defaultCleanupSlot
  const cleanupBatchPrefix = options.cleanupBatchPrefix ?? defaultCleanupBatchPrefix
  const runFile = options.runFile ?? defaultRunFile
  const runBatch = options.runBatch ?? defaultRunBatch
  const baseEnv = options.baseEnv ?? process.env
  const weights = options.timingWeights ?? loadBackendTimingWeights(options.repoRoot, 'all')

  const explicitProviders = baseEnv.AW_TEST_PROVIDERS?.trim()
  const allowBatchExecution = options.runBatch !== undefined || options.runFile === undefined
  const allowSharedBatch =
    allowBatchExecution && (!explicitProviders || explicitProviders === 'postgresql')

  const workUnits = buildPostgresqlGateUnits(files, weights, {
    allowBatchExecution,
    allowSharedBatch,
  })

  const firstIndexOf = (unit: PostgresqlGateWorkUnit): number =>
    unit.kind === 'single' ? unit.index : unit.indices[0]!
  workUnits.sort((a, b) => b.weight - a.weight || firstIndexOf(a) - firstIndexOf(b))

  const slotCount = Math.min(options.concurrency, workUnits.length)

  const p0Coordinator = options.withP0MutationsDir
    ? createP0MutationCoordinator({
        providers: options.p0Providers ?? (['sqlite', 'postgresql'] as const),
        phases: options.p0Phases ?? PHASES,
        outputDir: resolve(options.withP0MutationsDir),
        repoRoot: options.repoRoot,
        // Strictly pass `baseEnv` (never `slotEnv`) so P0 mutation phases always run against
        // the baseline PostgreSQL URL instead of an ephemeral gate slot database.
        baseEnv,
        sourceFiles: options.p0SourceFiles,
        runPhaseFn: options.runP0Phase,
        onLog: options.onP0Log,
      })
    : null

  const createdSlots: { slot: number; dbName: string; url: string }[] = []
  const orderedResults: (PostgresqlGateFileResult | undefined)[] = Array.from(
    { length: files.length },
    () => undefined,
  )
  let p0Summary: P0MutationRunSummary | undefined
  let runError: unknown = null

  const cleanupErrors: Error[] = []
  try {
    for (let slot = 0; slot < slotCount; slot++) {
      const dbName = `aw_pg_gate_${process.pid}_${slot}`
      const url = rewritePostgresqlDatabaseUrl(options.baseUrl, dbName)
      await provisionSlot(options.baseUrl, dbName)
      createdSlots.push({ slot, dbName, url })
    }

    let nextUnitPos = 0
    let p0RootTasksClaimed = 0
    const p0RootCount = (options.p0Providers ?? (['sqlite', 'postgresql'] as const)).length
    const freeSlots = [...createdSlots]
    const workerCount = p0Coordinator !== null ? options.concurrency : createdSlots.length

    // RFC-632 / RFC-705 T1e: unified priority queue + dynamic `freeSlots` borrow/return pool.
    // 1. Both P0 `current-before` baselines still launch immediately at t=0 so the 14-mutation
    //    DAG unlocks with zero delay.
    // 2. On `concurrency >= 4`, heavy gate units (`weight >= 20_000ms`: `release-upgrade-matrix-56`,
    //    `tasks.test.ts`, `rfc099`) preempt non-root P0 tasks so no 45–75s suite is starved at
    //    the tail end behind short P0 mutations.
    const runWorker = async (workerIndex: number) => {
      while (true) {
        const heavyGateWaiting =
          workerCount >= 4 &&
          p0RootTasksClaimed >= p0RootCount &&
          nextUnitPos < workUnits.length &&
          workUnits[nextUnitPos]!.weight >= HEAVY_GATE_UNIT_PRIORITY_THRESHOLD_MS &&
          freeSlots.length > 0
        if (p0Coordinator !== null && !heavyGateWaiting) {
          const p0Task = p0Coordinator.tryClaimReadyTask()
          if (p0Task !== null) {
            if (p0Task.phase.id === 'current-before') p0RootTasksClaimed += 1
            await p0Coordinator.executeTask(p0Task, { templateSlot: workerIndex })
            continue
          }
        }
        if (nextUnitPos < workUnits.length && freeSlots.length > 0) {
          const slotInfo = freeSlots.pop()!
          const unit = workUnits[nextUnitPos++]!
          const slotEnv = buildPostgresqlSlotEnv(baseEnv, slotInfo.url, workerIndex)
          try {
            if (unit.kind === 'single') {
              const fileEnv = buildPostgresqlGateFileEnv(unit.file, slotEnv, baseEnv)
              const startedAt = Date.now()
              const { exitCode, output } = await runFile(unit.file, fileEnv, options.repoRoot)
              orderedResults[unit.index] = {
                file: unit.file,
                slot: slotInfo.slot,
                exitCode,
                durationMs: Date.now() - startedAt,
                output,
              }
            } else {
              const batchPrefix = unit.sharedBatch
                ? buildPostgresqlGateSharedBatchPrefix(process.pid, slotInfo.slot)
                : null
              const batchEnv: Record<string, string | undefined> = {
                ...slotEnv,
                ...(unit.dualEngine || explicitProviders
                  ? {}
                  : { AW_TEST_PROVIDERS: 'postgresql' }),
                ...(batchPrefix !== null
                  ? {
                      AW_TEST_PG_SHARED_BATCH: '1',
                      AW_TEST_PG_SHARED_BATCH_PREFIX: batchPrefix,
                    }
                  : {}),
              }
              const startedAt = Date.now()
              let batchResult: { exitCode: number; output: string }
              try {
                batchResult = await runBatch(unit.files, batchEnv, options.repoRoot)
              } finally {
                if (batchPrefix !== null) {
                  try {
                    await cleanupBatchPrefix(options.baseUrl, batchPrefix)
                  } catch (error) {
                    cleanupErrors.push(error instanceof Error ? error : new Error(String(error)))
                  }
                }
              }
              const batchDurationMs = Date.now() - startedAt
              if (batchResult.exitCode === 0) {
                const perFileDurationMs = Math.max(
                  1,
                  Math.round(batchDurationMs / unit.indices.length),
                )
                unit.indices.forEach((fileIndex, pos) => {
                  const file = files[fileIndex]!
                  orderedResults[fileIndex] = {
                    file,
                    slot: slotInfo.slot,
                    exitCode: 0,
                    durationMs: pos === 0 ? batchDurationMs : perFileDurationMs,
                    output:
                      pos === 0
                        ? `[shared-pg-batch ${unit.files.length} files]\n${batchResult.output}`
                        : `[shared-pg-batch passed with ${unit.files[0]}]`,
                  }
                })
              } else {
                // RFC-696 H6: On shared-batch failure, re-run each batch member isolated to recover
                // exact per-file `failedFiles` attribution while refusing silent green if every
                // isolated retry passes.
                let anyFallbackFailed = false
                for (const fileIndex of unit.indices) {
                  const file = files[fileIndex]!
                  const fileEnv = buildPostgresqlGateFileEnv(file, slotEnv, baseEnv)
                  const fallbackStart = Date.now()
                  const res = await runFile(file, fileEnv, options.repoRoot)
                  if (res.exitCode !== 0) anyFallbackFailed = true
                  orderedResults[fileIndex] = {
                    file,
                    slot: slotInfo.slot,
                    exitCode: res.exitCode,
                    durationMs: Date.now() - fallbackStart,
                    output: res.output,
                  }
                }
                if (!anyFallbackFailed) {
                  const firstIndex = unit.indices[0]!
                  const firstResult = orderedResults[firstIndex]!
                  orderedResults[firstIndex] = {
                    ...firstResult,
                    exitCode: batchResult.exitCode,
                    output:
                      `[shared-pg-batch failed (exit=${batchResult.exitCode}) despite isolated retries passing]\n` +
                      `${batchResult.output}\n--- isolated retry ---\n${firstResult.output}`,
                  }
                }
              }
            }
          } finally {
            freeSlots.push(slotInfo)
          }
          continue
        }
        if (p0Coordinator !== null) {
          const p0Task = await p0Coordinator.awaitNextTask()
          if (p0Task !== null) {
            await p0Coordinator.executeTask(p0Task, { templateSlot: workerIndex })
            continue
          }
          if (nextUnitPos < workUnits.length) {
            continue
          }
        }
        break
      }
    }

    await Promise.all(
      Array.from({ length: workerCount }, (_, workerIndex) => runWorker(workerIndex)),
    )
    if (p0Coordinator !== null) {
      p0Summary = p0Coordinator.finalize()
    }
  } catch (error) {
    runError = error
  } finally {
    for (const slotInfo of createdSlots) {
      try {
        await cleanupSlot(options.baseUrl, slotInfo.dbName)
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)))
      }
    }
  }
  if (runError !== null) {
    throw runError
  }
  if (cleanupErrors.length > 0) {
    throw new Error(
      `Failed to clean up ${cleanupErrors.length} PostgreSQL gate slot database(s): ${cleanupErrors.map((err) => err.message).join('; ')}`,
    )
  }

  const results = orderedResults.map((entry, index) => {
    if (!entry) throw new Error(`Missing execution result for ${files[index]}`)
    return entry
  })

  const combinedOutput = results
    .map(
      (entry) =>
        `=== [slot ${entry.slot}] ${entry.file} (exit=${entry.exitCode}, ${entry.durationMs}ms) ===\n${entry.output.trimEnd()}\n`,
    )
    .join('\n')

  if (options.logOut) {
    const destination = resolve(options.logOut)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, combinedOutput, 'utf8')
  }

  const failedFiles = results.filter((entry) => entry.exitCode !== 0).map((entry) => entry.file)
  return { results, combinedOutput, failedFiles, p0Summary }
}

if (import.meta.main) {
  const { concurrency, logOut, withP0MutationsDir } = parseRunPostgresqlGateArgs(
    process.argv.slice(2),
  )
  const baseUrl = process.env.AW_TEST_POSTGRESQL_URL ?? process.env.RFC357_DATABASE_URL
  if (!baseUrl) {
    console.error('AW_TEST_POSTGRESQL_URL or RFC357_DATABASE_URL is required')
    process.exit(1)
  }
  const repoRoot = resolve(import.meta.dir, '../..')
  const startedAt = Date.now()
  console.log(
    `Running ${TEST_BACKEND_POSTGRESQL_FILES.length} real PostgreSQL gate files` +
      (withP0MutationsDir ? ' + RFC-359 P0 historical mutations' : '') +
      ` across ${concurrency} shared worker slot(s)...`,
  )
  const { results, combinedOutput, failedFiles, p0Summary } = await runPostgresqlGate({
    files: TEST_BACKEND_POSTGRESQL_FILES,
    baseUrl,
    concurrency,
    repoRoot,
    logOut,
    withP0MutationsDir,
  })
  process.stdout.write(combinedOutput)
  const totalMs = Date.now() - startedAt
  console.log(
    `PostgreSQL gate completed ${results.length} files in ${(totalMs / 1000).toFixed(1)}s (failed=${failedFiles.length}` +
      (p0Summary ? `, p0=${p0Summary.passed ? 'passed' : 'failed'}` : '') +
      ').',
  )
  let hasFailure = false
  if (failedFiles.length > 0) {
    console.error(`Failed PostgreSQL gate files:\n- ${failedFiles.join('\n- ')}`)
    hasFailure = true
  }
  try {
    assertNoSkippedRealPostgresql(combinedOutput)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    hasFailure = true
  }
  if (p0Summary !== undefined) {
    if (!p0Summary.passed) {
      console.error(`[rfc359-p0] failed; see ${p0Summary.resultsPath}`)
      hasFailure = true
    } else {
      console.log(`[rfc359-p0] passed; see ${p0Summary.resultsPath}`)
    }
  }
  if (hasFailure) {
    process.exit(1)
  }
}
