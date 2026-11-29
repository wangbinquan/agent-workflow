// RFC-627 / RFC-631 / RFC-632: execute a single LPT-planned backend test shard via bun:test with
// stale-timings cleanup, multi-channel shared/isolated execution for non-coverage core shards,
// optional multi-process isolated worker pooling (`--workers=K`) with per-worker home/tmp and
// PostgreSQL slot DBs, deterministic LCOV merging, and post-run completeness self-verification.
import { SQL } from 'bun'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  assertTimingsMatchPlannedFiles,
  discoverBackendTests,
  filterBackendTestsByTier,
  isValidBackendTestPath,
  loadBackendTimingWeights,
  parseBackendTestTier,
  parseShardSpec,
  planBackendShards,
  type BackendTestTier,
} from './backend-shards'
import { partitionBackendCoreChannels } from './backend-shared-pool'
import { rewritePostgresqlDatabaseUrl } from './run-postgresql-gate'

const SLOT_DB_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/
const PG_URL_ENV_KEYS = [
  'AW_TEST_POSTGRESQL_URL',
  'RFC357_DATABASE_URL',
  'RFC359_DATABASE_URL',
] as const

export interface RunBackendShardOptions {
  tier: BackendTestTier
  current: number
  total: number
  seed: string
  timingsOut: string
  coverage: boolean
  workers?: number
}

export interface RunBackendShardHooks {
  readonly baseEnv?: Record<string, string | undefined>
  readonly provisionSlot?: (baseUrl: string, databaseName: string) => Promise<void>
  readonly cleanupSlot?: (baseUrl: string, databaseName: string) => Promise<void>
  readonly coverageOut?: string
}

export type RunBackendShardSpawn = (
  command: readonly string[],
  cwd: string,
  env?: Record<string, string | undefined>,
) => Promise<number>

export function parseRunBackendShardArgs(args: readonly string[]): RunBackendShardOptions {
  let tierArg: string | undefined
  let shardArg: string | undefined
  let seed: string | undefined
  let timingsOut: string | undefined
  let coverage = false
  let workers = 1

  const parseWorkers = (raw: string | undefined): number => {
    if (raw === undefined || !/^[1-8]$/.test(raw)) {
      throw new Error(`Invalid --workers value '${raw ?? '(missing)'}': expected integer 1..8`)
    }
    return Number(raw)
  }

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--tier') tierArg = args[++index]
    else if (arg.startsWith('--tier=')) tierArg = arg.slice('--tier='.length)
    else if (arg === '--shard') shardArg = args[++index]
    else if (arg.startsWith('--shard=')) shardArg = arg.slice('--shard='.length)
    else if (arg === '--seed') seed = args[++index]
    else if (arg.startsWith('--seed=')) seed = arg.slice('--seed='.length)
    else if (arg === '--timings-out') timingsOut = args[++index]
    else if (arg.startsWith('--timings-out=')) timingsOut = arg.slice('--timings-out='.length)
    else if (arg === '--coverage') coverage = true
    else if (arg === '--workers') workers = parseWorkers(args[++index])
    else if (arg.startsWith('--workers=')) workers = parseWorkers(arg.slice('--workers='.length))
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!tierArg || !shardArg || !seed || !/^\d+$/.test(seed) || !timingsOut)
    throw new Error(
      'Usage: bun scripts/ci/run-backend-shard.ts --tier=<core|migration|all> --shard=N/M --seed=SEED --timings-out=PATH [--coverage] [--workers=1..8]',
    )
  const tier = parseBackendTestTier(tierArg)
  const { current, total } = parseShardSpec(shardArg)
  return { tier, current, total, seed, timingsOut, coverage, workers }
}

const MULTI_WORKER_TEST_TIMEOUT_MS = 15_000

export function buildBunTestCommand(
  options: Pick<RunBackendShardOptions, 'seed' | 'timingsOut' | 'coverage'> & {
    isolate?: boolean
    coverageDir?: string
    timeoutMs?: number
  },
  files: readonly string[],
): string[] {
  const isolate = options.isolate ?? true
  const command = ['bun', 'test']
  if (isolate) command.push('--isolate')
  command.push('--randomize', `--seed=${options.seed}`)
  if (options.timeoutMs !== undefined) {
    command.push(`--timeout=${options.timeoutMs}`)
  }
  if (options.coverage) {
    command.push('--coverage', '--coverage-reporter=lcov')
    if (options.coverageDir) command.push(`--coverage-dir=${options.coverageDir}`)
  }
  command.push(`--timings=${options.timingsOut}`, '--update-timings', ...files)
  return command
}

/**
 * RFC-632: Build an isolated worker environment with per-worker home/tmp directories.
 * Preserves shared read-only fixture/catalog cache roots and rewrites ONLY PostgreSQL
 * URL environment variables that were already defined and non-empty in `baseEnv`
 * (never injecting `RFC357_DATABASE_URL` when unset).
 */
export function buildShardWorkerEnv(
  baseEnv: Record<string, string | undefined>,
  workerHome: string,
  workerTmp: string,
  slotUrl?: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    AGENT_WORKFLOW_HOME: workerHome,
    AGENT_WORKFLOW_TEST_SHARD_HOME: workerHome,
    AGENT_WORKFLOW_TEST_SHARD_TMP: workerTmp,
    TMPDIR: workerTmp,
    TMP: workerTmp,
    TEMP: workerTmp,
  }
  if (slotUrl) {
    for (const key of PG_URL_ENV_KEYS) {
      const existing = baseEnv[key]
      if (typeof existing === 'string' && existing.trim().length > 0) {
        env[key] = slotUrl
      }
    }
  }
  return env
}

function firstConfiguredPostgresqlUrl(env: Record<string, string | undefined>): string | undefined {
  for (const key of PG_URL_ENV_KEYS) {
    const value = env[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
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
    await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
  } finally {
    await admin.close()
  }
}

interface LcovFileRecord {
  tn: string | null
  functions: Map<string, number>
  functionHits: Map<string, number>
  lines: Map<number, { hits: number; checksum?: string }>
  branches: Map<string, { line: number; block: number; branch: number; taken: number | null }>
}

/**
 * RFC-632: Deterministically merge multiple Bun LCOV coverage files across parallel workers.
 * Preserves optional `TN:`, unions `FN:`, sums `FNDA:` / `DA:`, merges `BRDA:` (`-` + `-` => `-`,
 * `-` + n => n, a + b => a + b), recomputes `FNF`/`FNH`/`LF`/`LH`/`BRF`/`BRH`, and sorts by `SF:`.
 */
export function mergeLcovReports(inputs: readonly string[]): string {
  const records = new Map<string, LcovFileRecord>()

  for (const raw of inputs) {
    let pendingTn: string | null = null
    let current: LcovFileRecord | null = null

    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      if (line.startsWith('TN:')) {
        pendingTn = line.slice(3)
      } else if (line.startsWith('SF:')) {
        const file = line.slice(3)
        let entry = records.get(file)
        if (!entry) {
          entry = {
            tn: pendingTn && pendingTn.length > 0 ? pendingTn : null,
            functions: new Map(),
            functionHits: new Map(),
            lines: new Map(),
            branches: new Map(),
          }
          records.set(file, entry)
        } else if (pendingTn && pendingTn.length > 0) {
          if (entry.tn === null) {
            entry.tn = pendingTn
          } else if (entry.tn !== pendingTn) {
            // Multiple distinct test names across merged workers collapse deterministically to empty TN:.
            entry.tn = ''
          }
        }
        current = entry
        pendingTn = null
      } else if (line === 'end_of_record') {
        current = null
        pendingTn = null
      } else if (!current) {
        continue
      } else if (line.startsWith('FN:')) {
        const rest = line.slice(3)
        const comma = rest.indexOf(',')
        if (comma > 0) {
          const lineNo = Number(rest.slice(0, comma))
          const name = rest.slice(comma + 1)
          if (Number.isFinite(lineNo)) {
            const prev = current.functions.get(name)
            if (prev === undefined || lineNo < prev) current.functions.set(name, lineNo)
            if (!current.functionHits.has(name)) current.functionHits.set(name, 0)
          }
        }
      } else if (line.startsWith('FNDA:')) {
        const rest = line.slice(5)
        const comma = rest.indexOf(',')
        if (comma > 0) {
          const hits = Number(rest.slice(0, comma))
          const name = rest.slice(comma + 1)
          if (Number.isFinite(hits)) {
            current.functionHits.set(name, (current.functionHits.get(name) ?? 0) + hits)
          }
        }
      } else if (line.startsWith('DA:')) {
        const parts = line.slice(3).split(',')
        const lineNo = Number(parts[0])
        const hits = Number(parts[1])
        const checksum = parts[2]
        if (Number.isFinite(lineNo) && Number.isFinite(hits)) {
          const prev = current.lines.get(lineNo)
          if (!prev) {
            current.lines.set(lineNo, { hits, ...(checksum ? { checksum } : {}) })
          } else {
            prev.hits += hits
            if (!prev.checksum && checksum) prev.checksum = checksum
          }
        }
      } else if (line.startsWith('BRDA:')) {
        const parts = line.slice(5).split(',')
        const lineNo = Number(parts[0])
        const block = Number(parts[1])
        const branch = Number(parts[2])
        const rawTaken = parts[3]
        if (Number.isFinite(lineNo) && Number.isFinite(block) && Number.isFinite(branch)) {
          const taken = rawTaken === '-' ? null : Number(rawTaken)
          const key = `${lineNo}:${block}:${branch}`
          const prev = current.branches.get(key)
          if (!prev) {
            current.branches.set(key, {
              line: lineNo,
              block,
              branch,
              taken: taken !== null && Number.isFinite(taken) ? taken : null,
            })
          } else if (taken !== null && Number.isFinite(taken)) {
            prev.taken = (prev.taken ?? 0) + taken
          }
        }
      }
    }
  }

  const out: string[] = []
  const sortedFiles = [...records.keys()].sort((a, b) => a.localeCompare(b))
  for (const file of sortedFiles) {
    const entry = records.get(file)!
    if (entry.tn !== null) out.push(`TN:${entry.tn}`)
    out.push(`SF:${file}`)

    const fnEntries = [...entry.functions.entries()].sort(
      (a, b) => a[1] - b[1] || a[0].localeCompare(b[0]),
    )
    for (const [name, lineNo] of fnEntries) {
      out.push(`FN:${lineNo},${name}`)
    }
    const fndaNames = new Set(fnEntries.map(([name]) => name))
    for (const name of [...entry.functionHits.keys()].sort((a, b) => a.localeCompare(b))) {
      if (!fndaNames.has(name)) fnEntries.push([name, 0])
    }
    let fnh = 0
    for (const [name] of fnEntries) {
      const hits = entry.functionHits.get(name) ?? 0
      if (hits > 0) fnh++
      out.push(`FNDA:${hits},${name}`)
    }
    out.push(`FNF:${fnEntries.length}`)
    out.push(`FNH:${fnh}`)

    const branchEntries = [...entry.branches.values()].sort(
      (a, b) => a.line - b.line || a.block - b.block || a.branch - b.branch,
    )
    let brh = 0
    for (const br of branchEntries) {
      if (br.taken !== null && br.taken > 0) brh++
      out.push(`BRDA:${br.line},${br.block},${br.branch},${br.taken === null ? '-' : br.taken}`)
    }
    if (branchEntries.length > 0) {
      out.push(`BRF:${branchEntries.length}`)
      out.push(`BRH:${brh}`)
    }

    const lineEntries = [...entry.lines.entries()].sort((a, b) => a[0] - b[0])
    let lh = 0
    for (const [lineNo, data] of lineEntries) {
      if (data.hits > 0) lh++
      out.push(
        data.checksum ? `DA:${lineNo},${data.hits},${data.checksum}` : `DA:${lineNo},${data.hits}`,
      )
    }
    out.push(`LF:${lineEntries.length}`)
    out.push(`LH:${lh}`)
    out.push('end_of_record')
  }

  return out.length > 0 ? `${out.join('\n')}\n` : ''
}

function readVerifiedTimingsMap(
  timingsFile: string,
  plannedFiles: readonly string[],
): Record<string, number> {
  const recorded: unknown = JSON.parse(readFileSync(timingsFile, 'utf8'))
  assertTimingsMatchPlannedFiles(recorded, plannedFiles)
  return (recorded as { version: 1; files: Record<string, number> }).files
}

function writeVerifiedMergedTimings(
  timingsPath: string,
  selectedFiles: readonly string[],
  unitTimings: readonly { readonly files: readonly string[]; readonly timingsFile: string }[],
): void {
  const mergedFiles: Record<string, number> = {}
  for (const unit of unitTimings) {
    const map = readVerifiedTimingsMap(unit.timingsFile, unit.files)
    for (const [file, ms] of Object.entries(map)) {
      if (Object.hasOwn(mergedFiles, file)) {
        throw new Error(`Duplicate backend timing entry across shard execution units: ${file}`)
      }
      mergedFiles[file] = ms
    }
  }
  const sortedFiles: Record<string, number> = {}
  for (const file of Object.keys(mergedFiles).sort((a, b) => a.localeCompare(b))) {
    sortedFiles[file] = mergedFiles[file]!
  }
  const mergedDoc = { version: 1 as const, files: sortedFiles }
  assertTimingsMatchPlannedFiles(mergedDoc, selectedFiles)
  const tmpOutPath = `${timingsPath}.${process.pid}.tmp`
  try {
    writeFileSync(tmpOutPath, `${JSON.stringify(mergedDoc, null, 2)}\n`, 'utf8')
    renameSync(tmpOutPath, timingsPath)
  } finally {
    rmSync(tmpOutPath, { force: true })
  }
}

export interface ShardExecutionUnit {
  readonly label: string
  readonly isolate: boolean
  readonly files: readonly string[]
  readonly weightMs: number
}

const SQLITE_INMEMORY_CHUNK_TARGET_FILES = 40

function splitFilesLpt(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  bucketCount: number,
  defaultWeightMs: number,
): Array<{ files: string[]; weightMs: number }> {
  const count = Math.max(1, Math.min(bucketCount, files.length))
  const buckets = Array.from({ length: count }, () => ({ files: [] as string[], weightMs: 0 }))
  const sorted = files
    .map((file) => {
      const known = weights[file]
      const weight =
        typeof known === 'number' && Number.isFinite(known) && known >= 0 ? known : defaultWeightMs
      return { file, weight }
    })
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file))

  for (const entry of sorted) {
    let best = 0
    for (let index = 1; index < buckets.length; index++) {
      if (buckets[index]!.weightMs < buckets[best]!.weightMs) best = index
    }
    buckets[best]!.files.push(entry.file)
    buckets[best]!.weightMs += entry.weight
  }
  for (const bucket of buckets) {
    bucket.files.sort((a, b) => a.localeCompare(b))
  }
  return buckets.filter((bucket) => bucket.files.length > 0)
}

export function buildShardExecutionUnits(options: {
  readonly selectedFiles: readonly string[]
  readonly tier: BackendTestTier
  readonly coverage: boolean
  readonly workers: number
  readonly weights: Readonly<Record<string, number>>
  readonly baseEnv?: Record<string, string | undefined>
}): ShardExecutionUnit[] {
  const { selectedFiles, tier, workers, weights } = options
  const env = options.baseEnv ?? {}
  const defaultWeightMs = tier === 'core' ? 1_000 : 10_000
  const weightOf = (file: string): number => {
    const known = weights[file]
    return typeof known === 'number' && Number.isFinite(known) && known >= 0
      ? known
      : defaultWeightMs
  }
  const sumWeight = (files: readonly string[]) =>
    files.reduce((sum, file) => sum + weightOf(file), 0)

  const { sharedReadOnly, sharedSqliteMigration, sharedSqliteInMemory, isolated } =
    partitionBackendCoreChannels(selectedFiles)

  // RFC-634: pure read-only and SQLite-migration batches are safe on both `core` and `all`
  // (including `--coverage`, where each execution unit gets its own `coverageDir` merged via
  // `mergeLcovReports`). `SQLITE_INMEMORY_BATCH_POOL_FILES` is strictly triple-gated to pure
  // SQLite `core` runs (`tier === 'core' && !hasPostgresqlUrl && AW_TEST_PROVIDERS === 'sqlite'`).
  const allowPureSharedBatches = tier === 'core' || tier === 'all'
  const hasPostgresqlUrl = firstConfiguredPostgresqlUrl(env) !== undefined
  const allowSqliteInMemoryBatch =
    tier === 'core' && !hasPostgresqlUrl && env.AW_TEST_PROVIDERS?.trim() === 'sqlite'

  const activeSharedReadOnly = allowPureSharedBatches ? sharedReadOnly : []
  const activeSharedSqliteMigration = allowPureSharedBatches ? sharedSqliteMigration : []
  const activeSharedSqliteInMemory = allowSqliteInMemoryBatch ? sharedSqliteInMemory : []
  const isolatedFiles = [
    ...isolated,
    ...(allowPureSharedBatches ? [] : [...sharedReadOnly, ...sharedSqliteMigration]),
    ...(allowSqliteInMemoryBatch ? [] : sharedSqliteInMemory),
  ].sort((a, b) => a.localeCompare(b))

  const hasAnyShared =
    activeSharedReadOnly.length > 0 ||
    activeSharedSqliteMigration.length > 0 ||
    activeSharedSqliteInMemory.length > 0

  if (!hasAnyShared) {
    const buckets = splitFilesLpt(selectedFiles, weights, workers, defaultWeightMs)
    return buckets.map((bucket, idx) => ({
      label: `isolated-${idx + 1}`,
      isolate: true,
      files: bucket.files,
      weightMs: bucket.weightMs,
    }))
  }

  const sharedUnits: ShardExecutionUnit[] = []
  if (activeSharedReadOnly.length > 0) {
    sharedUnits.push({
      label: 'shared-readonly',
      isolate: false,
      files: activeSharedReadOnly,
      weightMs: sumWeight(activeSharedReadOnly),
    })
  }
  if (activeSharedSqliteMigration.length > 0) {
    sharedUnits.push({
      label: 'shared-sqlite-migration',
      isolate: false,
      files: activeSharedSqliteMigration,
      weightMs: sumWeight(activeSharedSqliteMigration),
    })
  }
  if (activeSharedSqliteInMemory.length > 0) {
    if (workers <= 1) {
      sharedUnits.push({
        label: 'shared-sqlite-inmemory',
        isolate: false,
        files: activeSharedSqliteInMemory,
        weightMs: sumWeight(activeSharedSqliteInMemory),
      })
    } else {
      const chunkCount = Math.max(
        1,
        Math.ceil(activeSharedSqliteInMemory.length / SQLITE_INMEMORY_CHUNK_TARGET_FILES),
      )
      const chunks = splitFilesLpt(activeSharedSqliteInMemory, weights, chunkCount, defaultWeightMs)
      for (let idx = 0; idx < chunks.length; idx++) {
        const chunk = chunks[idx]!
        sharedUnits.push({
          label:
            chunks.length === 1 ? 'shared-sqlite-inmemory' : `shared-sqlite-inmemory-${idx + 1}`,
          isolate: false,
          files: chunk.files,
          weightMs: chunk.weightMs,
        })
      }
    }
  }

  // Preserve strict deterministic sequential order for `workers === 1`:
  // all shared non-isolated units first, followed by a single isolated unit.
  if (workers <= 1) {
    const units: ShardExecutionUnit[] = [...sharedUnits]
    if (isolatedFiles.length > 0) {
      units.push({
        label: 'isolated-1',
        isolate: true,
        files: isolatedFiles,
        weightMs: sumWeight(isolatedFiles),
      })
    }
    return units
  }

  // RFC-634: lane-preseeded LPT for `workers > 1`. Seed virtual worker lane loads with
  // shared units first so isolated files fill the remaining slack rather than splitting
  // equally across K lanes and stranding a heavy shared unit on a solo tail.
  const sortedSharedUnits = [...sharedUnits].sort(
    (a, b) => b.weightMs - a.weightMs || a.label.localeCompare(b.label),
  )
  const laneCount = Math.min(workers, Math.max(1, sortedSharedUnits.length + isolatedFiles.length))
  const laneLoads = Array.from({ length: laneCount }, () => 0)
  const isolatedBuckets = Array.from({ length: laneCount }, () => ({
    files: [] as string[],
    weightMs: 0,
  }))

  for (const unit of sortedSharedUnits) {
    let best = 0
    for (let lane = 1; lane < laneCount; lane++) {
      if (laneLoads[lane]! < laneLoads[best]!) best = lane
    }
    laneLoads[best]! += unit.weightMs
  }

  const sortedIsolated = isolatedFiles
    .map((file) => ({ file, weight: weightOf(file) }))
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file))

  for (const entry of sortedIsolated) {
    let best = 0
    for (let lane = 1; lane < laneCount; lane++) {
      if (laneLoads[lane]! < laneLoads[best]!) best = lane
    }
    isolatedBuckets[best]!.files.push(entry.file)
    isolatedBuckets[best]!.weightMs += entry.weight
    laneLoads[best]! += entry.weight
  }

  const units: ShardExecutionUnit[] = [...sortedSharedUnits]
  let isolatedIndex = 0
  for (const bucket of isolatedBuckets) {
    if (bucket.files.length === 0) continue
    bucket.files.sort((a, b) => a.localeCompare(b))
    isolatedIndex++
    units.push({
      label: `isolated-${isolatedIndex}`,
      isolate: true,
      files: bucket.files,
      weightMs: bucket.weightMs,
    })
  }

  units.sort((a, b) => b.weightMs - a.weightMs || a.label.localeCompare(b.label))
  return units
}

export async function runBackendShard(
  options: RunBackendShardOptions,
  repoRoot: string,
  spawn: RunBackendShardSpawn,
  hooks: RunBackendShardHooks = {},
): Promise<{ selectedFiles: string[]; estimatedMs: number; exitCode: number }> {
  const workers = options.workers ?? 1
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) {
    throw new Error(`Invalid workers count: ${workers}`)
  }

  const allFiles = filterBackendTestsByTier(discoverBackendTests(repoRoot), options.tier)
  const weights = loadBackendTimingWeights(repoRoot, options.tier)
  const plan = planBackendShards(allFiles, weights, options.tier, options.current, options.total)
  const selectedFiles = plan.assignments[options.current - 1]!
  if (selectedFiles.length === 0) {
    throw new Error(
      `Refusing to run empty backend shard ${options.current}/${options.total} for tier=${options.tier}`,
    )
  }
  const estimatedMs = plan.estimatedShardMs[options.current - 1]!

  const timingsPath = resolve(options.timingsOut)
  mkdirSync(dirname(timingsPath), { recursive: true })
  // Without `--shard`, Bun merges into an existing `--timings` file. Always start clean.
  rmSync(timingsPath, { force: true })

  const baseEnv = hooks.baseEnv ?? process.env
  const units = buildShardExecutionUnits({
    selectedFiles,
    tier: options.tier,
    coverage: options.coverage,
    workers,
    weights,
    baseEnv,
  })

  // Preserve single-process fast path when workers === 1 and only one execution unit exists.
  if (workers === 1 && units.length === 1) {
    const onlyUnit = units[0]!
    const command = buildBunTestCommand(
      {
        seed: options.seed,
        timingsOut: timingsPath,
        coverage: options.coverage,
        isolate: onlyUnit.isolate,
      },
      onlyUnit.files,
    )
    const exitCode = await spawn(command, repoRoot)
    if (exitCode === 0) {
      readVerifiedTimingsMap(timingsPath, selectedFiles)
    }
    return { selectedFiles, estimatedMs, exitCode }
  }

  // Multi-unit sequential (workers === 1 with shared channels) or parallel worker pool (workers > 1).
  // Keep ALL intermediate per-worker outputs outside repoRoot so `setup.ts` CWD cleanliness check passes.
  const workRoot = mkdtempSync(join(tmpdir(), 'aw-backend-shard-'))
  const pgBaseUrl = firstConfiguredPostgresqlUrl(baseEnv)
  const activeWorkers = Math.min(workers, units.length)
  const needsSlotDbs = activeWorkers > 1 && pgBaseUrl !== undefined
  const provisionSlot = hooks.provisionSlot ?? defaultProvisionSlot
  const cleanupSlot = hooks.cleanupSlot ?? defaultCleanupSlot
  const createdSlots: { workerIndex: number; dbName: string; slotUrl: string }[] = []
  const cleanupErrors: Error[] = []

  try {
    if (needsSlotDbs && pgBaseUrl) {
      for (let workerIndex = 0; workerIndex < activeWorkers; workerIndex++) {
        const dbName = `aw_shard_slot_${process.pid}_${workerIndex}`
        const slotUrl = rewritePostgresqlDatabaseUrl(pgBaseUrl, dbName)
        await provisionSlot(pgBaseUrl, dbName)
        createdSlots.push({ workerIndex, dbName, slotUrl })
      }
    }

    const unitTimings: Array<{
      files: readonly string[]
      timingsFile: string
      coverageDir?: string
    }> = units.map((unit, idx) => {
      const unitDir = join(workRoot, `u${idx}`)
      mkdirSync(unitDir, { recursive: true })
      return {
        files: unit.files,
        timingsFile: join(unitDir, 'timings.json'),
        ...(options.coverage ? { coverageDir: join(unitDir, 'coverage') } : {}),
      }
    })

    if (activeWorkers === 1) {
      for (let idx = 0; idx < units.length; idx++) {
        const unit = units[idx]!
        const meta = unitTimings[idx]!
        if (meta.coverageDir) mkdirSync(meta.coverageDir, { recursive: true })
        const command = buildBunTestCommand(
          {
            seed: options.seed,
            timingsOut: meta.timingsFile,
            coverage: options.coverage,
            isolate: unit.isolate,
            coverageDir: meta.coverageDir,
          },
          unit.files,
        )
        const exitCode = await spawn(command, repoRoot)
        if (exitCode !== 0) {
          return { selectedFiles, estimatedMs, exitCode }
        }
      }
    } else {
      let nextUnit = 0
      const exitCodes: number[] = Array.from({ length: units.length }, () => 0)
      const runWorker = async (workerIndex: number) => {
        const workerHome = join(workRoot, `w${workerIndex}`, 'home')
        const workerTmp = join(workRoot, `w${workerIndex}`, 'tmp')
        mkdirSync(workerHome, { recursive: true })
        mkdirSync(workerTmp, { recursive: true })
        const slot = createdSlots.find((entry) => entry.workerIndex === workerIndex)
        const workerEnv = buildShardWorkerEnv(baseEnv, workerHome, workerTmp, slot?.slotUrl)

        while (true) {
          const idx = nextUnit++
          if (idx >= units.length) break
          const unit = units[idx]!
          const meta = unitTimings[idx]!
          if (meta.coverageDir) mkdirSync(meta.coverageDir, { recursive: true })
          const command = buildBunTestCommand(
            {
              seed: options.seed,
              timingsOut: meta.timingsFile,
              coverage: options.coverage,
              isolate: unit.isolate,
              coverageDir: meta.coverageDir,
              // Scale Bun's default 5s per-test/hook timeout when multiple workers share runner CPU + PG.
              timeoutMs: MULTI_WORKER_TEST_TIMEOUT_MS,
            },
            unit.files,
          )
          exitCodes[idx] = await spawn(command, repoRoot, workerEnv)
        }
      }

      await Promise.all(Array.from({ length: activeWorkers }, (_, idx) => runWorker(idx)))
      const firstFailure = exitCodes.find((code) => code !== 0)
      if (firstFailure !== undefined) {
        return { selectedFiles, estimatedMs, exitCode: firstFailure }
      }
    }

    writeVerifiedMergedTimings(timingsPath, selectedFiles, unitTimings)

    if (options.coverage) {
      const lcovInputs: string[] = []
      for (const meta of unitTimings) {
        const lcovPath = join(meta.coverageDir!, 'lcov.info')
        if (!existsSync(lcovPath)) {
          throw new Error(`Missing worker LCOV coverage file: ${lcovPath}`)
        }
        lcovInputs.push(readFileSync(lcovPath, 'utf8'))
      }
      const mergedLcov = mergeLcovReports(lcovInputs)
      const coverageOut = hooks.coverageOut ?? resolve(repoRoot, 'coverage', 'lcov.info')
      mkdirSync(dirname(coverageOut), { recursive: true })
      const tmpCovPath = `${coverageOut}.${process.pid}.tmp`
      try {
        writeFileSync(tmpCovPath, mergedLcov, 'utf8')
        renameSync(tmpCovPath, coverageOut)
      } finally {
        rmSync(tmpCovPath, { force: true })
      }
    }

    return { selectedFiles, estimatedMs, exitCode: 0 }
  } finally {
    if (pgBaseUrl) {
      for (const slot of createdSlots) {
        try {
          await cleanupSlot(pgBaseUrl, slot.dbName)
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error : new Error(String(error)))
        }
      }
    }
    rmSync(workRoot, { recursive: true, force: true })
    if (cleanupErrors.length > 0) {
      console.error(
        `Failed to clean up ${cleanupErrors.length} backend shard PG slot DB(s): ${cleanupErrors.map((e) => e.message).join('; ')}`,
      )
    }
  }
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, '../..')
  const options = parseRunBackendShardArgs(process.argv.slice(2))
  const workers = options.workers ?? 1
  const result = await runBackendShard(options, repoRoot, async (command, cwd, env) => {
    const mode = command.includes('--isolate') ? 'isolated' : 'shared'
    const fileCount = command.filter((arg) => isValidBackendTestPath(arg)).length
    if (workers <= 1) {
      console.log(
        `Backend shard ${options.current}/${options.total} (tier=${options.tier}, mode=${mode}, coverage=${options.coverage}): ` +
          `${fileCount} files`,
      )
      const child = Bun.spawn([...command], {
        cwd,
        ...(env ? { env: env as Record<string, string> } : {}),
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      })
      return await child.exited
    }

    const startedAt = Date.now()
    const child = Bun.spawn([...command], {
      cwd,
      ...(env ? { env: env as Record<string, string> } : {}),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const durationSec = ((Date.now() - startedAt) / 1000).toFixed(1)
    process.stdout.write(
      `\n=== Backend shard ${options.current}/${options.total} worker unit (tier=${options.tier}, mode=${mode}, files=${fileCount}, exit=${exitCode}, ${durationSec}s) ===\n`,
    )
    if (stdout) process.stdout.write(stdout.endsWith('\n') ? stdout : `${stdout}\n`)
    if (stderr) process.stderr.write(stderr.endsWith('\n') ? stderr : `${stderr}\n`)
    return exitCode
  })
  if (result.exitCode !== 0) {
    process.exit(result.exitCode)
  }
  console.log(
    `Verified backend shard ${options.current}/${options.total} (workers=${workers}): ${result.selectedFiles.length} files recorded (est ${(result.estimatedMs / 1000).toFixed(1)}s)`,
  )
}
