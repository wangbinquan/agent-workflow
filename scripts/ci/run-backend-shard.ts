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
import { tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  assertTimingsMatchPlannedFiles,
  DEFAULT_MIGRATION_FILE_MS,
  discoverBackendTests,
  filterBackendTestsByTier,
  isValidBackendTestPath,
  loadBackendTimingWeights,
  MEMORY_HEAVY_BACKEND_TEST_FILES,
  parseBackendTestTier,
  parseShardSpec,
  planBackendShards,
  type BackendTestTier,
} from './backend-shards'
import {
  isKnownPureSqliteBackendTest,
  isMigrationPgEachProviderBatchFile,
  isMigrationPgV2V3BatchFile,
  isPureSqliteMigrationUnitBatchFile,
  isPureSqliteUnitBatchFile,
  isSqliteAppCorpusClusterFile,
  isSqliteGitHttpBatchFile,
  isSqliteGitSubprocessBatchFile,
  isSqliteInMemoryCorpusClusterFile,
  isSqliteLoopbackHttpBatchFile,
  partitionBackendCoreChannels,
  SHARED_CORPUS_CLUSTER_FILES,
} from './backend-shared-pool'
import { rewritePostgresqlDatabaseUrl } from './run-postgresql-gate'

const SLOT_DB_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/
const SHARED_PG_PREFIX_PATTERN = /^[a-z][a-z0-9_]{0,48}$/
const PURE_SQLITE_RELEASE_MATRIX_RE =
  /^packages\/backend\/tests\/release-upgrade-matrix-.*-sqlite\.test\.ts$/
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
  pgWorkers?: number
}

export interface RunBackendShardHooks {
  readonly baseEnv?: Record<string, string | undefined>
  readonly provisionSlot?: (baseUrl: string, databaseName: string) => Promise<void>
  readonly cleanupSlot?: (baseUrl: string, databaseName: string) => Promise<void>
  readonly cleanupSharedBatchPrefix?: (baseUrl: string, prefix: string) => Promise<void>
  readonly coverageOut?: string
  /** The machine's RAM in bytes; defaults to `os.totalmem()`. */
  readonly totalMemoryBytes?: number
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
  let rawPgWorkers: number | undefined

  const parseCount = (flag: string, raw: string | undefined): number => {
    if (raw === undefined || !/^[1-8]$/.test(raw)) {
      throw new Error(`Invalid ${flag} value '${raw ?? '(missing)'}': expected integer 1..8`)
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
    else if (arg === '--workers') workers = parseCount('--workers', args[++index])
    else if (arg.startsWith('--workers='))
      workers = parseCount('--workers', arg.slice('--workers='.length))
    else if (arg === '--pg-workers') rawPgWorkers = parseCount('--pg-workers', args[++index])
    else if (arg.startsWith('--pg-workers='))
      rawPgWorkers = parseCount('--pg-workers', arg.slice('--pg-workers='.length))
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!tierArg || !shardArg || !seed || !/^\d+$/.test(seed) || !timingsOut)
    throw new Error(
      'Usage: bun scripts/ci/run-backend-shard.ts --tier=<core|migration|all> --shard=N/M --seed=SEED --timings-out=PATH [--coverage] [--workers=1..8] [--pg-workers=1..8]',
    )
  const pgWorkers = rawPgWorkers ?? workers
  if (pgWorkers > workers) {
    throw new Error(
      `Invalid --pg-workers value '${pgWorkers}': must be less than or equal to --workers (${workers})`,
    )
  }
  const tier = parseBackendTestTier(tierArg)
  const { current, total } = parseShardSpec(shardArg)
  return { tier, current, total, seed, timingsOut, coverage, workers, pgWorkers }
}

const MULTI_WORKER_TEST_TIMEOUT_MS = 15_000

/**
 * A child's peak resident memory in whole megabytes, from `Subprocess.resourceUsage().maxRSS`.
 * Bun documents the figure in bytes and macOS reports bytes (checked on Bun 1.4.3); the system
 * call underneath reports kilobytes on Linux. A test process never peaks below 16 MB, and a
 * figure in kilobytes would have to mean more than 16 TB to reach 2^24, so anything below 2^24
 * is read as kilobytes. Unknown or non-positive figures give `undefined`.
 */
export function peakRssMegabytes(maxRss: number | undefined): number | undefined {
  if (typeof maxRss !== 'number' || !Number.isFinite(maxRss) || maxRss <= 0) return undefined
  const bytes = maxRss < 2 ** 24 ? maxRss * 1024 : maxRss
  return Math.round(bytes / 1024 ** 2)
}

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
  templateSlot?: number,
  extraEnv?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    AGENT_WORKFLOW_HOME: workerHome,
    AGENT_WORKFLOW_TEST_SHARD_HOME: workerHome,
    AGENT_WORKFLOW_TEST_SHARD_TMP: workerTmp,
    TMPDIR: workerTmp,
    TMP: workerTmp,
    TEMP: workerTmp,
    ...(baseEnv.CI === 'true' ? { AW_TEST_JOB_IMMUTABLE_ROOT: '1' } : {}),
  }
  if (slotUrl) {
    for (const key of PG_URL_ENV_KEYS) {
      const existing = baseEnv[key]
      if (typeof existing === 'string' && existing.trim().length > 0) {
        env[key] = slotUrl
      }
    }
  }
  if (
    templateSlot !== undefined &&
    Number.isInteger(templateSlot) &&
    templateSlot >= 0 &&
    templateSlot <= 7
  ) {
    env.AW_TEST_PG_TEMPLATE_SLOT = String(templateSlot)
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) delete env[key]
      else env[key] = value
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

/**
 * RFC-690 P1-9: Deterministically terminate backends and drop every PostgreSQL database
 * created with a unit's `AW_TEST_PG_SHARED_BATCH_PREFIX` so tmpfs space never accumulates
 * across pooled dual-engine batch units.
 */
export async function cleanupPostgresqlDatabasesByPrefix(
  baseUrl: string,
  prefix: string,
): Promise<string[]> {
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
  /** RFC-635 B6: Fail-closed flag; false only when every file is AST-locked zero-PG pure SQLite. */
  readonly usesPg: boolean
  /** RFC-635 B1: Injects `AW_TEST_SHARED_APP_POOL=1` so `setup.ts` resets registered singletons between tests. */
  readonly sharedAppPool?: boolean
  /** RFC-690 P1-9: Injects `AW_TEST_PG_SHARED_BATCH=1` + deterministic prefix DB cleanup for dual-engine batches. */
  readonly pgSharedBatch?: boolean
  /** Runs before the worker pool starts, with nothing else running. See `splitMemoryHeavyUnits`. */
  readonly exclusive?: boolean
  /** RFC-696 B5: Optional per-unit Bun `--timeout` floor (ms) for dedicated migration/git-http batches. */
  readonly timeoutMs?: number
  /** RFC-696 T2c: Injects `AW_TEST_SHARED_GIT_HTTP_BATCH=1` so `gitHttpRemote.ts` keeps its local server resident & unref'd. */
  readonly sharedGitHttpBatch?: boolean
}

/**
 * Test files whose own process needs several GB of memory: every file that takes 2 GB or more
 * when it runs alone.
 *
 * `rfc629-shared-program-guards` builds two complete TypeScript programs with their type checkers
 * (backend + shared, and frontend). Measured on 2026-12-02 (macOS arm64, Bun 1.4.3, peak memory
 * footprint from `/usr/bin/time -l`): this file alone 3.5 GB; the 206-file shared read-only unit
 * that holds it 4.5 GB; the same unit without it 2.4 GB; an ordinary isolated unit of 147 files
 * 0.6 GB. Module state lives as long as a shared process does, so in that unit the programs are
 * kept until the last file ends. RFC-653 added the transaction-effect scan, which resolves the
 * target of nearly every call on the backend program: measured on 2026-12-05 the same way, the
 * file alone takes 6.1 to 6.2 GB and 22.5 to 23.2 s (3.1 to 3.2 GB and 9.5 s without the scan), so
 * on the 7 GB macOS runner it needs this exclusive unit more than before.
 *
 * `rfc629-ci-optimization-invariants` parses the whole repository for its AST detectors and takes
 * 3.4 GB. It was missing from this list at first, because only the unit that had failed was
 * measured. The night after the timing baselines were refreshed it landed in another shard's
 * shared unit and one of its tests ran 32.9 s against a limit of 30 (backend-macos-nightly
 * 47027947903; 12.7 s in the green run 46969743725). On 2026-12-03 all 2,552 files of the five
 * shared pools were then run alone: these two are the only ones at or above 2 GB (3,550 and
 * 3,402 MB), the next is `rfc294-architecture-preflight` with 1,722 MB, and 16 more lie between
 * 1.0 and 1.25 GB. How to repeat the measurement is in docs/dev-gotchas.md.
 */
// RFC-705 T1e: Re-exported from `./backend-shards` to avoid circular imports while keeping
// every existing consumer and contract test import path intact.
export { MEMORY_HEAVY_BACKEND_TEST_FILES }

/**
 * Below this much RAM a memory-heavy file gets the machine to itself. GitHub's macOS runner has
 * 7 GB and its Ubuntu runner 16 GB; the line is drawn between them.
 */
export const LOW_MEMORY_RUNNER_BYTES = 12 * 1024 ** 3

/**
 * Takes every memory-heavy file out of the unit that holds it and gives it a unit of its own,
 * marked `exclusive`: the runner executes those first, one at a time, before any worker starts.
 * The file keeps the mode and environment of the unit it came from; only its process and its
 * moment change. Units that hold no such file are returned as they are.
 *
 * Why: on the 7 GB macOS runner the shared read-only unit of shard 2 (4.5 GB) ran next to one or
 * two other workers. The machine paged, the unit took 477 to 753 s (68 s on a 64 GB machine), and
 * the tests that read the source tree passed their 15 to 30 s limits (backend-macos-nightly runs
 * 46898864471 and 46918116011). With the file apart, at most 3.5 GB is in use at any moment.
 */
export function splitMemoryHeavyUnits(
  units: readonly ShardExecutionUnit[],
  weights: Readonly<Record<string, number>>,
  tier: BackendTestTier,
  options?: { readonly exclusive?: boolean },
): ShardExecutionUnit[] {
  const exclusiveMode = options?.exclusive ?? true
  const heavy = new Set<string>(MEMORY_HEAVY_BACKEND_TEST_FILES)
  const defaultWeightMs = tier === 'core' ? 1_000 : DEFAULT_MIGRATION_FILE_MS
  const weightOf = (file: string): number => {
    const known = weights[file]
    return typeof known === 'number' && Number.isFinite(known) && known >= 0
      ? known
      : defaultWeightMs
  }
  const splitHeavy: ShardExecutionUnit[] = []
  const rest: ShardExecutionUnit[] = []
  for (const unit of units) {
    const taken = unit.files.filter((file) => heavy.has(file))
    if (taken.length === 0) {
      rest.push(unit)
      continue
    }
    for (const file of taken) {
      splitHeavy.push({
        ...unit,
        label: `memory-heavy-${splitHeavy.length + 1}`,
        files: [file],
        weightMs: weightOf(file),
        ...(exclusiveMode ? { exclusive: true } : {}),
      })
    }
    const kept = unit.files.filter((file) => !heavy.has(file))
    if (kept.length > 0) {
      const takenMs = taken.reduce((sum, file) => sum + weightOf(file), 0)
      rest.push({ ...unit, files: kept, weightMs: Math.max(0, unit.weightMs - takenMs) })
    }
  }
  if (exclusiveMode) return [...splitHeavy, ...rest]
  return [...splitHeavy, ...rest].sort(
    (a, b) => b.weightMs - a.weightMs || a.label.localeCompare(b.label),
  )
}

const MEMORY_HEAVY_BACKEND_TEST_SET: ReadonlySet<string> = new Set(MEMORY_HEAVY_BACKEND_TEST_FILES)
const SHARED_CORPUS_CLUSTER_SET: ReadonlySet<string> = new Set(SHARED_CORPUS_CLUSTER_FILES)
export const HIGH_MEMORY_CORPUS_UNIT_MIN_FILES = 20

/**
 * RFC-700: A worker unit is high-memory (~4.5–5.8 GiB RSS) if it runs any
 * `MEMORY_HEAVY_BACKEND_TEST_FILES` entry OR a multi-file shared corpus cluster
 * (`>= 20` `SHARED_CORPUS_CLUSTER_FILES` populating `census.ts` AST caches).
 * Capping concurrent high-memory units at 2 on `>= 12 GiB` runners (and 1 on `< 12 GiB`)
 * prevents 3 simultaneous ~5.3 GiB processes from exceeding 16 GiB RAM and swap-thrashing
 * Core Shard 2/4 into 15s test timeouts.
 */
export function isHighMemoryExecutionUnit(unit: ShardExecutionUnit): boolean {
  if (unit.files.some((file) => MEMORY_HEAVY_BACKEND_TEST_SET.has(file))) return true
  if (unit.isolate) return false
  let corpusCount = 0
  for (const file of unit.files) {
    if (SHARED_CORPUS_CLUSTER_SET.has(file)) {
      corpusCount++
      if (corpusCount >= HIGH_MEMORY_CORPUS_UNIT_MIN_FILES) return true
    }
  }
  return false
}

export const SHARED_READONLY_REGULAR_TARGET_FILES = 60
export const SHARED_READONLY_CORPUS_TARGET_FILES = 85
export const SHARED_READONLY_CORPUS_MAX_CHUNKS = 2
export const SQLITE_APP_CORPUS_MAX_CHUNKS = 2
export const SHARED_SQLITE_APP_CORPUS_SPLIT_THRESHOLD_MS = 45_000
export const ISOLATED_PG_SINGLE_FILE_THRESHOLD_MS = 5_000
const SQLITE_INMEMORY_CHUNK_TARGET_FILES = 40
export const SQLITE_APP_CHUNK_TARGET_FILES = 55
const SHARED_PG_BATCH_TARGET_FILES = 14
export const SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES = 2
export const SHARED_PURE_SQLITE_MIGRATION_UNIT_BATCH_TARGET_FILES = 20
export const SHARED_SQLITE_GIT_HTTP_BATCH_TARGET_FILES = 8
export const SHARED_SQLITE_GIT_SUBPROCESS_BATCH_TARGET_FILES = 12
export const SHARED_SQLITE_LOOPBACK_HTTP_BATCH_TARGET_FILES = 6
export const SHARED_PG_MIGRATION_V2_V3_BATCH_TARGET_FILES = 4
export const SHARED_PG_MIGRATION_EACH_PROVIDER_BATCH_TARGET_FILES = 6
const SHARED_PURE_SQLITE_MIGRATION_UNIT_TIMEOUT_MS = 60_000
const SHARED_SQLITE_GIT_HTTP_TIMEOUT_MS = 30_000
const SHARED_SQLITE_GIT_SUBPROCESS_TIMEOUT_MS = 30_000
const SHARED_SQLITE_LOOPBACK_HTTP_TIMEOUT_MS = 30_000
const SHARED_PG_MIGRATION_V2_V3_TIMEOUT_MS = 120_000
const SHARED_PG_MIGRATION_EACH_PROVIDER_TIMEOUT_MS = 120_000

export function isPureSqliteReleaseMatrixFile(file: string): boolean {
  return isKnownPureSqliteBackendTest(file) && PURE_SQLITE_RELEASE_MATRIX_RE.test(file)
}

/**
 * RFC-700 T1a: Heavy-aware clustered chunking for `shared-readonly` when `workers > 1` and
 * `files.length > SHARED_READONLY_REGULAR_TARGET_FILES`. Keeps `SHARED_CORPUS_CLUSTER_FILES`
 * concentrated in at most `SHARED_READONLY_CORPUS_MAX_CHUNKS` balanced chunks (only +1 ~2s
 * `census.ts` cold parse on Core/macOS Shard 2 while eliminating the 328-file 9.4 GB monolith)
 * and partitions `MEMORY_HEAVY_BACKEND_TEST_FILES` out before LPT balancing so subsequent
 * `splitMemoryHeavyUnits` extraction never leaves an 83s inter-chunk skew.
 */
export function splitReadOnlyClusteredChunks(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  defaultWeightMs: number,
): Array<{ files: string[]; weightMs: number }> {
  const weightOf = (file: string): number => {
    const known = weights[file]
    return typeof known === 'number' && Number.isFinite(known) && known >= 0
      ? known
      : defaultWeightMs
  }
  const heavyFiles = files.filter((file) => MEMORY_HEAVY_BACKEND_TEST_SET.has(file))
  const nonHeavyCorpus = files.filter(
    (file) => !MEMORY_HEAVY_BACKEND_TEST_SET.has(file) && SHARED_CORPUS_CLUSTER_SET.has(file),
  )
  const nonHeavyRegular = files.filter(
    (file) => !MEMORY_HEAVY_BACKEND_TEST_SET.has(file) && !SHARED_CORPUS_CLUSTER_SET.has(file),
  )

  if (nonHeavyCorpus.length === 0 && nonHeavyRegular.length === 0) {
    const sortedHeavy = [...heavyFiles].sort((a, b) => a.localeCompare(b))
    return sortedHeavy.length > 0
      ? [
          {
            files: sortedHeavy,
            weightMs: sortedHeavy.reduce((sum, file) => sum + weightOf(file), 0),
          },
        ]
      : []
  }

  const chunks: Array<{ files: string[]; weightMs: number }> = []
  if (nonHeavyCorpus.length > 0) {
    const corpusChunkCount = Math.min(
      SHARED_READONLY_CORPUS_MAX_CHUNKS,
      Math.max(1, Math.ceil(nonHeavyCorpus.length / SHARED_READONLY_CORPUS_TARGET_FILES)),
    )
    chunks.push(...splitFilesLpt(nonHeavyCorpus, weights, corpusChunkCount, defaultWeightMs))
  }
  if (nonHeavyRegular.length > 0) {
    const regularChunkCount = Math.max(
      1,
      Math.ceil(nonHeavyRegular.length / SHARED_READONLY_REGULAR_TARGET_FILES),
    )
    chunks.push(...splitFilesLpt(nonHeavyRegular, weights, regularChunkCount, defaultWeightMs))
  }

  const sortedHeavy = [...heavyFiles].sort(
    (a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b),
  )
  for (const heavy of sortedHeavy) {
    let best = 0
    for (let idx = 1; idx < chunks.length; idx++) {
      if (chunks[idx]!.weightMs < chunks[best]!.weightMs) best = idx
    }
    chunks[best]!.files.push(heavy)
    chunks[best]!.files.sort((a, b) => a.localeCompare(b))
    chunks[best]!.weightMs += weightOf(heavy)
  }

  return chunks
}

export function splitAppClusteredChunks(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  targetFiles: number,
  defaultWeightMs: number,
): Array<{ files: string[]; weightMs: number }> {
  const weightOf = (file: string): number => {
    const known = weights[file]
    return typeof known === 'number' && Number.isFinite(known) && known >= 0
      ? known
      : defaultWeightMs
  }
  const corpusFiles = files.filter((file) => isSqliteAppCorpusClusterFile(file))
  const regularFiles = files.filter((file) => !isSqliteAppCorpusClusterFile(file))
  const chunks: Array<{ files: string[]; weightMs: number }> = []
  if (corpusFiles.length > 0) {
    const corpusWeightMs = corpusFiles.reduce((sum, file) => sum + weightOf(file), 0)
    const baseCorpusChunks = Math.max(1, Math.ceil(corpusFiles.length / targetFiles))
    // RFC-704 T1a / RFC-705 T1e: Split heavy app corpus blocks (> 45s across >= 2 files) into
    // at most `SQLITE_APP_CORPUS_MAX_CHUNKS` (2) balanced LPT chunks so a single app corpus batch
    // does not dominate Shard 3 wall time without fragmenting into 3+ cold Bun processes.
    const corpusChunkCount = Math.min(
      SQLITE_APP_CORPUS_MAX_CHUNKS,
      corpusFiles.length >= 2 && corpusWeightMs > SHARED_SQLITE_APP_CORPUS_SPLIT_THRESHOLD_MS
        ? Math.max(baseCorpusChunks, 2)
        : baseCorpusChunks,
    )
    chunks.push(...splitFilesLpt(corpusFiles, weights, corpusChunkCount, defaultWeightMs))
  }
  if (regularFiles.length > 0) {
    const regularChunkCount = Math.max(1, Math.ceil(regularFiles.length / targetFiles))
    chunks.push(...splitFilesLpt(regularFiles, weights, regularChunkCount, defaultWeightMs))
  }
  return chunks
}

function splitInMemoryClusteredChunks(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  targetFiles: number,
  defaultWeightMs: number,
): Array<{ files: string[]; weightMs: number }> {
  const corpusFiles = files.filter((file) => isSqliteInMemoryCorpusClusterFile(file))
  const regularFiles = files.filter((file) => !isSqliteInMemoryCorpusClusterFile(file))
  if (corpusFiles.length === 0 || regularFiles.length === 0) {
    const chunkCount = Math.max(1, Math.ceil(files.length / targetFiles))
    return splitFilesLpt(files, weights, chunkCount, defaultWeightMs)
  }
  const corpusChunks = splitFilesLpt(
    corpusFiles,
    weights,
    Math.max(1, Math.ceil(corpusFiles.length / targetFiles)),
    defaultWeightMs,
  )
  const regularChunks = splitFilesLpt(
    regularFiles,
    weights,
    Math.max(1, Math.ceil(regularFiles.length / targetFiles)),
    defaultWeightMs,
  )
  return [...corpusChunks, ...regularChunks]
}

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
  readonly pgWorkers?: number
  readonly weights: Readonly<Record<string, number>>
  readonly baseEnv?: Record<string, string | undefined>
}): ShardExecutionUnit[] {
  const { selectedFiles, tier, workers, weights } = options
  const env = options.baseEnv ?? {}
  const pgWorkers = Math.max(1, Math.min(options.pgWorkers ?? workers, workers))
  const defaultWeightMs = tier === 'core' ? 1_000 : DEFAULT_MIGRATION_FILE_MS
  const weightOf = (file: string): number => {
    const known = weights[file]
    return typeof known === 'number' && Number.isFinite(known) && known >= 0
      ? known
      : defaultWeightMs
  }
  const sumWeight = (files: readonly string[]) =>
    files.reduce((sum, file) => sum + weightOf(file), 0)

  const { sharedReadOnly, sharedSqliteMigration, sharedSqliteInMemory, sharedSqliteApp, isolated } =
    partitionBackendCoreChannels(selectedFiles)

  // RFC-634 / RFC-635 B1 / RFC-690 P1-8 & P1-9:
  // - Read-only & SQLite-migration batches are safe on both `core` and `all` (including `--coverage`).
  // - Full `SQLITE_INMEMORY_BATCH_POOL_FILES` and `SQLITE_APP_BATCH_POOL_FILES` (which include
  //   `describeEachProvider` files) are strictly triple-gated to pure-SQLite `core` runs
  //   (`tier === 'core' && !hasPostgresqlUrl && AW_TEST_PROVIDERS === 'sqlite'`).
  // - On `tier === 'all'` (Nightly dual-engine):
  //   - the AST-verified zero-PG subset (`PURE_SQLITE_UNIT_BATCH_FILES`) stays non-PG batched;
  //   - when a PostgreSQL URL is configured and `AW_TEST_PROVIDERS !== 'sqlite'`, the dual-engine
  //     files in `SQLITE_INMEMORY_BATCH_POOL_FILES` and `SQLITE_APP_BATCH_POOL_FILES` batch into
  //     `shared-pg-inmemory` and `shared-pg-app` (`sharedAppPool: true`, `pgSharedBatch: true`)
  //     using `eachProvider.ts`'s taint-evicted in-process PG database pool.
  // - On `tier === 'migration' || tier === 'all'`, AST-verified pure-SQLite release-upgrade matrix
  //   files batch into `shared-sqlite-release-matrix` (`usesPg: false`, batchSize = 2).
  const allowPureSharedBatches = tier === 'core' || tier === 'all'
  const hasPostgresqlUrl = firstConfiguredPostgresqlUrl(env) !== undefined
  const allowFullSqliteCoreBatches =
    tier === 'core' && !hasPostgresqlUrl && env.AW_TEST_PROVIDERS?.trim() === 'sqlite'
  const allowSharedPgDualEngineBatches =
    tier === 'all' && hasPostgresqlUrl && env.AW_TEST_PROVIDERS?.trim() !== 'sqlite'
  const allowSharedSqliteReleaseMatrix = tier === 'migration' || tier === 'all'
  const allowSharedSqliteMigrationUnit = tier === 'migration' || tier === 'all'
  const allowSharedSqliteGitHttp = allowFullSqliteCoreBatches
  const allowSharedSqliteGitSubprocess = allowFullSqliteCoreBatches
  const allowSharedSqliteLoopback = allowFullSqliteCoreBatches || tier === 'all'
  const allowSharedPgMigrationV2V3 =
    (tier === 'migration' || tier === 'all') &&
    hasPostgresqlUrl &&
    env.AW_TEST_PROVIDERS?.trim() !== 'sqlite'
  const allowSharedPgMigrationEachProvider = allowSharedPgMigrationV2V3

  const activeSharedReadOnly = allowPureSharedBatches ? sharedReadOnly : []
  const activeSharedSqliteMigration = allowPureSharedBatches ? sharedSqliteMigration : []

  const activeSharedSqliteInMemory = allowFullSqliteCoreBatches
    ? sharedSqliteInMemory
    : tier === 'all'
      ? sharedSqliteInMemory.filter(isPureSqliteUnitBatchFile)
      : []
  const remainingSqliteInMemory = allowFullSqliteCoreBatches
    ? []
    : tier === 'all'
      ? sharedSqliteInMemory.filter((file) => !isPureSqliteUnitBatchFile(file))
      : sharedSqliteInMemory

  const activeSharedSqliteApp = allowFullSqliteCoreBatches
    ? sharedSqliteApp
    : tier === 'all'
      ? sharedSqliteApp.filter(isPureSqliteUnitBatchFile)
      : []
  const remainingSqliteApp = allowFullSqliteCoreBatches
    ? []
    : tier === 'all'
      ? sharedSqliteApp.filter((file) => !isPureSqliteUnitBatchFile(file))
      : sharedSqliteApp

  const activeSharedPgInMemory = allowSharedPgDualEngineBatches ? remainingSqliteInMemory : []
  const unbatchedSqliteInMemory = allowSharedPgDualEngineBatches ? [] : remainingSqliteInMemory

  const activeSharedPgApp = allowSharedPgDualEngineBatches ? remainingSqliteApp : []
  const unbatchedSqliteApp = allowSharedPgDualEngineBatches ? [] : remainingSqliteApp

  const rawIsolatedFiles = [
    ...isolated,
    ...(allowPureSharedBatches ? [] : [...sharedReadOnly, ...sharedSqliteMigration]),
    ...unbatchedSqliteInMemory,
    ...unbatchedSqliteApp,
  ]
  const activeSharedSqliteReleaseMatrix = allowSharedSqliteReleaseMatrix
    ? rawIsolatedFiles.filter(isPureSqliteReleaseMatrixFile).sort((a, b) => a.localeCompare(b))
    : []
  const afterReleaseMatrix = allowSharedSqliteReleaseMatrix
    ? rawIsolatedFiles.filter((file) => !isPureSqliteReleaseMatrixFile(file))
    : rawIsolatedFiles
  const activeSharedSqliteMigrationUnit = allowSharedSqliteMigrationUnit
    ? afterReleaseMatrix
        .filter(isPureSqliteMigrationUnitBatchFile)
        .sort((a, b) => a.localeCompare(b))
    : []
  const afterMigrationUnit = allowSharedSqliteMigrationUnit
    ? afterReleaseMatrix.filter((file) => !isPureSqliteMigrationUnitBatchFile(file))
    : afterReleaseMatrix
  const activeSharedSqliteGitHttp = allowSharedSqliteGitHttp
    ? afterMigrationUnit.filter(isSqliteGitHttpBatchFile).sort((a, b) => a.localeCompare(b))
    : []
  const afterGitHttp = allowSharedSqliteGitHttp
    ? afterMigrationUnit.filter((file) => !isSqliteGitHttpBatchFile(file))
    : afterMigrationUnit
  const activeSharedSqliteGitSubprocess = allowSharedSqliteGitSubprocess
    ? afterGitHttp.filter(isSqliteGitSubprocessBatchFile).sort((a, b) => a.localeCompare(b))
    : []
  const afterGitSubprocess = allowSharedSqliteGitSubprocess
    ? afterGitHttp.filter((file) => !isSqliteGitSubprocessBatchFile(file))
    : afterGitHttp
  const activeSharedSqliteLoopback = allowSharedSqliteLoopback
    ? afterGitSubprocess.filter(isSqliteLoopbackHttpBatchFile).sort((a, b) => a.localeCompare(b))
    : []
  const afterLoopback = allowSharedSqliteLoopback
    ? afterGitSubprocess.filter((file) => !isSqliteLoopbackHttpBatchFile(file))
    : afterGitSubprocess
  const activeSharedPgMigrationV2V3 = allowSharedPgMigrationV2V3
    ? afterLoopback.filter(isMigrationPgV2V3BatchFile).sort((a, b) => a.localeCompare(b))
    : []
  const afterMigV2V3 = allowSharedPgMigrationV2V3
    ? afterLoopback.filter((file) => !isMigrationPgV2V3BatchFile(file))
    : afterLoopback
  const activeSharedPgMigrationEachProvider = allowSharedPgMigrationEachProvider
    ? afterMigV2V3.filter(isMigrationPgEachProviderBatchFile).sort((a, b) => a.localeCompare(b))
    : []
  const isolatedFiles = (
    allowSharedPgMigrationEachProvider
      ? afterMigV2V3.filter((file) => !isMigrationPgEachProviderBatchFile(file))
      : afterMigV2V3
  ).sort((a, b) => a.localeCompare(b))

  const sharedUnits: ShardExecutionUnit[] = []
  if (activeSharedReadOnly.length > 0) {
    if (workers <= 1 || activeSharedReadOnly.length <= SHARED_READONLY_REGULAR_TARGET_FILES) {
      sharedUnits.push({
        label: 'shared-readonly',
        isolate: false,
        files: activeSharedReadOnly,
        weightMs: sumWeight(activeSharedReadOnly),
        usesPg: false,
      })
    } else {
      const chunks = splitReadOnlyClusteredChunks(activeSharedReadOnly, weights, defaultWeightMs)
      for (let idx = 0; idx < chunks.length; idx++) {
        const chunk = chunks[idx]!
        sharedUnits.push({
          label: chunks.length === 1 ? 'shared-readonly' : `shared-readonly-${idx + 1}`,
          isolate: false,
          files: chunk.files,
          weightMs: chunk.weightMs,
          usesPg: false,
        })
      }
    }
  }
  if (activeSharedSqliteMigration.length > 0) {
    sharedUnits.push({
      label: 'shared-sqlite-migration',
      isolate: false,
      files: activeSharedSqliteMigration,
      weightMs: sumWeight(activeSharedSqliteMigration),
      usesPg: false,
    })
  }
  if (activeSharedSqliteInMemory.length > 0) {
    if (workers <= 1) {
      sharedUnits.push({
        label: 'shared-sqlite-inmemory',
        isolate: false,
        files: activeSharedSqliteInMemory,
        weightMs: sumWeight(activeSharedSqliteInMemory),
        usesPg: false,
      })
    } else {
      const chunks = splitInMemoryClusteredChunks(
        activeSharedSqliteInMemory,
        weights,
        SQLITE_INMEMORY_CHUNK_TARGET_FILES,
        defaultWeightMs,
      )
      for (let idx = 0; idx < chunks.length; idx++) {
        const chunk = chunks[idx]!
        sharedUnits.push({
          label:
            chunks.length === 1 ? 'shared-sqlite-inmemory' : `shared-sqlite-inmemory-${idx + 1}`,
          isolate: false,
          files: chunk.files,
          weightMs: chunk.weightMs,
          usesPg: false,
        })
      }
    }
  }
  if (activeSharedSqliteApp.length > 0) {
    if (workers <= 1) {
      sharedUnits.push({
        label: 'shared-sqlite-app',
        isolate: false,
        files: activeSharedSqliteApp,
        weightMs: sumWeight(activeSharedSqliteApp),
        usesPg: false,
        sharedAppPool: true,
      })
    } else {
      const chunks = splitAppClusteredChunks(
        activeSharedSqliteApp,
        weights,
        SQLITE_APP_CHUNK_TARGET_FILES,
        defaultWeightMs,
      )
      for (let idx = 0; idx < chunks.length; idx++) {
        const chunk = chunks[idx]!
        sharedUnits.push({
          label: chunks.length === 1 ? 'shared-sqlite-app' : `shared-sqlite-app-${idx + 1}`,
          isolate: false,
          files: chunk.files,
          weightMs: chunk.weightMs,
          usesPg: false,
          sharedAppPool: true,
        })
      }
    }
  }
  if (activeSharedPgInMemory.length > 0) {
    const chunkCount = Math.max(
      1,
      Math.ceil(activeSharedPgInMemory.length / SHARED_PG_BATCH_TARGET_FILES),
    )
    const chunks = splitFilesLpt(activeSharedPgInMemory, weights, chunkCount, defaultWeightMs)
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      sharedUnits.push({
        label: chunks.length === 1 ? 'shared-pg-inmemory' : `shared-pg-inmemory-${idx + 1}`,
        isolate: false,
        files: chunk.files,
        weightMs: chunk.weightMs,
        usesPg: true,
        pgSharedBatch: true,
      })
    }
  }
  if (activeSharedPgApp.length > 0) {
    const chunks = splitAppClusteredChunks(
      activeSharedPgApp,
      weights,
      SHARED_PG_BATCH_TARGET_FILES,
      defaultWeightMs,
    )
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      sharedUnits.push({
        label: chunks.length === 1 ? 'shared-pg-app' : `shared-pg-app-${idx + 1}`,
        isolate: false,
        files: chunk.files,
        weightMs: chunk.weightMs,
        usesPg: true,
        sharedAppPool: true,
        pgSharedBatch: true,
      })
    }
  }
  if (activeSharedSqliteReleaseMatrix.length > 0) {
    const chunkCount = Math.max(
      1,
      Math.ceil(
        activeSharedSqliteReleaseMatrix.length / SHARED_SQLITE_RELEASE_MATRIX_BATCH_TARGET_FILES,
      ),
    )
    const chunks = splitFilesLpt(
      activeSharedSqliteReleaseMatrix,
      weights,
      chunkCount,
      defaultWeightMs,
    )
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      sharedUnits.push({
        label:
          chunks.length === 1
            ? 'shared-sqlite-release-matrix'
            : `shared-sqlite-release-matrix-${idx + 1}`,
        isolate: false,
        files: chunk.files,
        weightMs: chunk.weightMs,
        usesPg: false,
      })
    }
  }
  if (activeSharedSqliteMigrationUnit.length > 0) {
    const chunkCount = Math.max(
      1,
      Math.ceil(
        activeSharedSqliteMigrationUnit.length /
          SHARED_PURE_SQLITE_MIGRATION_UNIT_BATCH_TARGET_FILES,
      ),
    )
    const chunks = splitFilesLpt(
      activeSharedSqliteMigrationUnit,
      weights,
      chunkCount,
      defaultWeightMs,
    )
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      sharedUnits.push({
        label:
          chunks.length === 1
            ? 'shared-sqlite-migration-unit'
            : `shared-sqlite-migration-unit-${idx + 1}`,
        isolate: false,
        files: chunk.files,
        weightMs: chunk.weightMs,
        usesPg: false,
        sharedAppPool: true,
        timeoutMs: SHARED_PURE_SQLITE_MIGRATION_UNIT_TIMEOUT_MS,
      })
    }
  }
  if (activeSharedSqliteGitHttp.length > 0) {
    const chunkCount = Math.max(
      1,
      Math.ceil(activeSharedSqliteGitHttp.length / SHARED_SQLITE_GIT_HTTP_BATCH_TARGET_FILES),
    )
    const chunks = splitFilesLpt(activeSharedSqliteGitHttp, weights, chunkCount, defaultWeightMs)
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      sharedUnits.push({
        label: chunks.length === 1 ? 'shared-sqlite-git-http' : `shared-sqlite-git-http-${idx + 1}`,
        isolate: false,
        files: chunk.files,
        weightMs: chunk.weightMs,
        usesPg: false,
        sharedAppPool: true,
        sharedGitHttpBatch: true,
        timeoutMs: SHARED_SQLITE_GIT_HTTP_TIMEOUT_MS,
      })
    }
  }
  if (activeSharedSqliteGitSubprocess.length > 0) {
    const chunkCount = Math.max(
      1,
      Math.ceil(
        activeSharedSqliteGitSubprocess.length / SHARED_SQLITE_GIT_SUBPROCESS_BATCH_TARGET_FILES,
      ),
    )
    const chunks = splitFilesLpt(
      activeSharedSqliteGitSubprocess,
      weights,
      chunkCount,
      defaultWeightMs,
    )
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      sharedUnits.push({
        label:
          chunks.length === 1
            ? 'shared-sqlite-git-subprocess'
            : `shared-sqlite-git-subprocess-${idx + 1}`,
        isolate: false,
        files: chunk.files,
        weightMs: chunk.weightMs,
        usesPg: false,
        sharedAppPool: true,
        timeoutMs: SHARED_SQLITE_GIT_SUBPROCESS_TIMEOUT_MS,
      })
    }
  }
  if (activeSharedSqliteLoopback.length > 0) {
    const chunkCount = Math.max(
      1,
      Math.ceil(activeSharedSqliteLoopback.length / SHARED_SQLITE_LOOPBACK_HTTP_BATCH_TARGET_FILES),
    )
    const chunks = splitFilesLpt(activeSharedSqliteLoopback, weights, chunkCount, defaultWeightMs)
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      sharedUnits.push({
        label: chunks.length === 1 ? 'shared-sqlite-loopback' : `shared-sqlite-loopback-${idx + 1}`,
        isolate: false,
        files: chunk.files,
        weightMs: chunk.weightMs,
        usesPg: false,
        sharedAppPool: true,
        timeoutMs: SHARED_SQLITE_LOOPBACK_HTTP_TIMEOUT_MS,
      })
    }
  }
  if (activeSharedPgMigrationV2V3.length > 0) {
    const chunkCount = Math.max(
      1,
      Math.ceil(activeSharedPgMigrationV2V3.length / SHARED_PG_MIGRATION_V2_V3_BATCH_TARGET_FILES),
    )
    const chunks = splitFilesLpt(activeSharedPgMigrationV2V3, weights, chunkCount, defaultWeightMs)
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      sharedUnits.push({
        label:
          chunks.length === 1 ? 'shared-pg-migration-v2v3' : `shared-pg-migration-v2v3-${idx + 1}`,
        isolate: false,
        files: chunk.files,
        weightMs: chunk.weightMs,
        usesPg: true,
        pgSharedBatch: true,
        timeoutMs: SHARED_PG_MIGRATION_V2_V3_TIMEOUT_MS,
      })
    }
  }
  if (activeSharedPgMigrationEachProvider.length > 0) {
    const chunkCount = Math.max(
      1,
      Math.ceil(
        activeSharedPgMigrationEachProvider.length /
          SHARED_PG_MIGRATION_EACH_PROVIDER_BATCH_TARGET_FILES,
      ),
    )
    const chunks = splitFilesLpt(
      activeSharedPgMigrationEachProvider,
      weights,
      chunkCount,
      defaultWeightMs,
    )
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]!
      sharedUnits.push({
        label:
          chunks.length === 1
            ? 'shared-pg-migration-each-provider'
            : `shared-pg-migration-each-provider-${idx + 1}`,
        isolate: false,
        files: chunk.files,
        weightMs: chunk.weightMs,
        usesPg: true,
        sharedAppPool: true,
        pgSharedBatch: true,
        timeoutMs: SHARED_PG_MIGRATION_EACH_PROVIDER_TIMEOUT_MS,
      })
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
        usesPg: isolatedFiles.some((file) => !isKnownPureSqliteBackendTest(file)),
      })
    }
    return units
  }

  // RFC-635 B6: When PG concurrency is capped below total worker concurrency (`pgWorkers < workers`),
  // explicitly separate fail-closed PG isolated files (`usesPg = true`) from AST-verified pure-SQLite
  // isolated files (`usesPg = false`), chunking non-PG isolated files into `Math.max(workers, 2 * workers)`
  // fine-grained buckets so the extra non-PG worker and any early-finishing PG workers drain them
  // with zero head-of-line blocking.
  if (pgWorkers < workers) {
    const pgIsolated = isolatedFiles.filter((file) => !isKnownPureSqliteBackendTest(file))
    const nonPgIsolated = isolatedFiles.filter((file) => isKnownPureSqliteBackendTest(file))
    const units: ShardExecutionUnit[] = [...sharedUnits]
    if (pgIsolated.length > 0) {
      // RFC-696 T1b / RFC-704 T1a: Split every pgIsolated file with measured weight >= 5s or
      // unmeasured weight into an independent 1-file work-stealing unit so heavy PG tests never
      // head-of-line block behind another heavy test; only known fast (< 5s) files share LPT
      // buckets. Runtime PG concurrency remains strictly capped at `pgWorkers`.
      const singlePgFiles: Array<{ file: string; weightMs: number }> = []
      const smallPgFiles: string[] = []
      for (const file of pgIsolated) {
        const known = weights[file]
        const hasKnownWeight = typeof known === 'number' && Number.isFinite(known) && known >= 0
        if (!hasKnownWeight || known >= ISOLATED_PG_SINGLE_FILE_THRESHOLD_MS) {
          singlePgFiles.push({ file, weightMs: hasKnownWeight ? known : defaultWeightMs })
        } else {
          smallPgFiles.push(file)
        }
      }
      singlePgFiles.sort((a, b) => b.weightMs - a.weightMs || a.file.localeCompare(b.file))
      let pgUnitIndex = 0
      for (const entry of singlePgFiles) {
        pgUnitIndex++
        units.push({
          label: `isolated-pg-${pgUnitIndex}`,
          isolate: true,
          files: [entry.file],
          weightMs: entry.weightMs,
          usesPg: true,
        })
      }
      if (smallPgFiles.length > 0) {
        const pgBucketCount = Math.min(smallPgFiles.length, Math.max(pgWorkers * 2, pgWorkers + 3))
        const pgBuckets = splitFilesLpt(smallPgFiles, weights, pgBucketCount, defaultWeightMs)
        for (const bucket of pgBuckets) {
          pgUnitIndex++
          units.push({
            label: `isolated-pg-${pgUnitIndex}`,
            isolate: true,
            files: bucket.files,
            weightMs: bucket.weightMs,
            usesPg: true,
          })
        }
      }
    }
    if (nonPgIsolated.length > 0) {
      const nonPgBuckets = splitFilesLpt(
        nonPgIsolated,
        weights,
        Math.max(workers, 2 * workers),
        defaultWeightMs,
      )
      for (let idx = 0; idx < nonPgBuckets.length; idx++) {
        const bucket = nonPgBuckets[idx]!
        units.push({
          label: `isolated-nonpg-${idx + 1}`,
          isolate: true,
          files: bucket.files,
          weightMs: bucket.weightMs,
          usesPg: false,
        })
      }
    }
    units.sort((a, b) => b.weightMs - a.weightMs || a.label.localeCompare(b.label))
    return units
  }

  if (sharedUnits.length === 0) {
    const bucketCount =
      tier === 'core' && workers > 1 ? Math.min(isolatedFiles.length, workers * 2) : workers
    const buckets = splitFilesLpt(isolatedFiles, weights, bucketCount, defaultWeightMs)
    return buckets.map((bucket, idx) => ({
      label: `isolated-${idx + 1}`,
      isolate: true,
      files: bucket.files,
      weightMs: bucket.weightMs,
      usesPg: bucket.files.some((file) => !isKnownPureSqliteBackendTest(file)),
    }))
  }

  // RFC-634 / RFC-700 T1a: lane-preseeded LPT for `workers > 1`. Seed virtual worker lane loads
  // with shared units first so isolated files fill the remaining slack rather than splitting
  // equally across K lanes and stranding a heavy shared unit on a solo tail. Deduct embedded
  // `MEMORY_HEAVY_BACKEND_TEST_FILES` weights from their host unit and seed them as independent
  // virtual loads so `splitMemoryHeavyUnits` extraction never double-counts or skews lanes.
  const sortedSharedUnits = [...sharedUnits].sort(
    (a, b) => b.weightMs - a.weightMs || a.label.localeCompare(b.label),
  )
  const virtualSharedLoads: number[] = []
  for (const unit of sortedSharedUnits) {
    const embeddedHeavy = unit.files.filter((file) => MEMORY_HEAVY_BACKEND_TEST_SET.has(file))
    if (embeddedHeavy.length === 0) {
      virtualSharedLoads.push(unit.weightMs)
    } else {
      let heavySum = 0
      for (const file of embeddedHeavy) {
        const w = weightOf(file)
        heavySum += w
        virtualSharedLoads.push(w)
      }
      const remainder = Math.max(0, unit.weightMs - heavySum)
      if (unit.files.length > embeddedHeavy.length) {
        virtualSharedLoads.push(remainder)
      }
    }
  }
  virtualSharedLoads.sort((a, b) => b - a)
  const laneCount = Math.min(workers, Math.max(1, virtualSharedLoads.length + isolatedFiles.length))
  const laneLoads = Array.from({ length: laneCount }, () => 0)
  const isolatedBuckets = Array.from({ length: laneCount }, () => ({
    files: [] as string[],
    weightMs: 0,
  }))

  for (const load of virtualSharedLoads) {
    let best = 0
    for (let lane = 1; lane < laneCount; lane++) {
      if (laneLoads[lane]! < laneLoads[best]!) best = lane
    }
    laneLoads[best]! += load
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
    // RFC-704 T1a: On core multi-worker shards, subdivide multi-file lane buckets into 2
    // fine-grained LPT sub-buckets (up to 2 * workers total) so sibling workers steal slack
    // dynamically while preserving the lane-preseeded makespan balance.
    const subBuckets =
      tier === 'core' && workers > 1 && bucket.files.length >= 2
        ? splitFilesLpt(bucket.files, weights, 2, defaultWeightMs)
        : [
            {
              files: [...bucket.files].sort((a, b) => a.localeCompare(b)),
              weightMs: bucket.weightMs,
            },
          ]
    for (const sub of subBuckets) {
      isolatedIndex++
      units.push({
        label: `isolated-${isolatedIndex}`,
        isolate: true,
        files: sub.files,
        weightMs: sub.weightMs,
        usesPg: sub.files.some((file) => !isKnownPureSqliteBackendTest(file)),
      })
    }
  }

  units.sort((a, b) => b.weightMs - a.weightMs || a.label.localeCompare(b.label))
  return units
}

export type BackendCorePoolChannel =
  | 'shared-readonly'
  | 'shared-sqlite-migration'
  | 'shared-sqlite-inmemory'
  | 'shared-sqlite-app'
  | 'shared-sqlite-git-http'
  | 'shared-sqlite-git-subprocess'
  | 'shared-sqlite-loopback'
  | 'isolated'

export interface BackendCoreExecutionChannelUnit {
  readonly channel: 'shared' | 'isolated'
  readonly poolChannel: BackendCorePoolChannel
  readonly isolate: boolean
  readonly files: readonly string[]
  readonly weightMs: number
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly highMemory?: boolean
}

function poolChannelFromShardUnitLabel(label: string): BackendCorePoolChannel {
  if (label === 'shared-readonly' || label.startsWith('shared-readonly-')) return 'shared-readonly'
  if (label === 'shared-sqlite-migration') return 'shared-sqlite-migration'
  if (label === 'shared-sqlite-inmemory' || label.startsWith('shared-sqlite-inmemory-')) {
    return 'shared-sqlite-inmemory'
  }
  if (label === 'shared-sqlite-app' || label.startsWith('shared-sqlite-app-')) {
    return 'shared-sqlite-app'
  }
  if (label === 'shared-sqlite-git-http' || label.startsWith('shared-sqlite-git-http-')) {
    return 'shared-sqlite-git-http'
  }
  if (
    label === 'shared-sqlite-git-subprocess' ||
    label.startsWith('shared-sqlite-git-subprocess-')
  ) {
    return 'shared-sqlite-git-subprocess'
  }
  if (label === 'shared-sqlite-loopback' || label.startsWith('shared-sqlite-loopback-')) {
    return 'shared-sqlite-loopback'
  }
  if (label.startsWith('memory-heavy-')) return 'shared-readonly'
  return 'isolated'
}

/**
 * RFC-704 T1c: Shared Core SQLite multi-channel planner reused by `run-backend-file-list.ts`
 * (Windows platform suites / docs-fast-gate) and `run-backend-frontend-contract-tests.ts`.
 * Enforces the exact same SQLite-only triple gate (`!hasPostgresqlUrl && AW_TEST_PROVIDERS==='sqlite'`),
 * per-channel env flags (`AW_TEST_SHARED_APP_POOL`, `AW_TEST_SHARED_GIT_HTTP_BATCH`,
 * `AW_TEST_BATCH_MIN_TIMEOUT_MS`), `--timeout=30000` for git batches, corpus clustering,
 * and high-memory tagging as `run-backend-shard.ts`.
 */
export function partitionBackendCoreExecutionChannels(
  files: readonly string[],
  options?: {
    readonly workers?: number
    readonly sharedPool?: boolean
    readonly weights?: Readonly<Record<string, number>>
    readonly baseEnv?: Record<string, string | undefined>
    readonly splitStandaloneSharedFiles?: ReadonlySet<string>
  },
): {
  readonly shared: string[]
  readonly isolated: string[]
  readonly units: BackendCoreExecutionChannelUnit[]
} {
  const normalizedFiles: string[] = []
  const seen = new Set<string>()
  for (const file of files) {
    const normalized = file.replaceAll('\\', '/')
    if (!isValidBackendTestPath(normalized)) {
      throw new Error(`Invalid backend test path: ${file}`)
    }
    if (seen.has(normalized)) {
      throw new Error(`Duplicate backend test path: ${normalized}`)
    }
    seen.add(normalized)
    normalizedFiles.push(normalized)
  }

  const workers = options?.workers ?? 1
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) {
    throw new Error(`Invalid workers count: ${workers}`)
  }
  const weights = options?.weights ?? {}
  const weightOf = (file: string): number => {
    const known = weights[file]
    return typeof known === 'number' && Number.isFinite(known) && known >= 0 ? known : 1_500
  }

  if (options?.sharedPool === false) {
    const sortedIsolated = [...normalizedFiles].sort((a, b) => a.localeCompare(b))
    if (workers === 1) {
      return {
        shared: [],
        isolated: sortedIsolated,
        units: [
          {
            channel: 'isolated',
            poolChannel: 'isolated',
            isolate: true,
            files: sortedIsolated,
            weightMs: sortedIsolated.reduce((sum, file) => sum + weightOf(file), 0),
          },
        ],
      }
    }
    const buckets = splitFilesLpt(
      sortedIsolated,
      weights,
      Math.min(workers, sortedIsolated.length),
      1_500,
    )
    return {
      shared: [],
      isolated: sortedIsolated,
      units: buckets
        .map((bucket) => ({
          channel: 'isolated' as const,
          poolChannel: 'isolated' as const,
          isolate: true,
          files: bucket.files,
          weightMs: bucket.weightMs,
        }))
        .sort((a, b) => b.weightMs - a.weightMs || a.files[0]!.localeCompare(b.files[0]!)),
    }
  }

  const baseEnv = options?.baseEnv ?? {}
  const rawUnits = buildShardExecutionUnits({
    selectedFiles: normalizedFiles,
    tier: 'core',
    coverage: false,
    workers,
    weights,
    baseEnv,
  })
  const splitHeavyUnits =
    workers > 1 ? splitMemoryHeavyUnits(rawUnits, weights, 'core', { exclusive: false }) : rawUnits

  const extraStandalone = options?.splitStandaloneSharedFiles
  const expandedUnits: ShardExecutionUnit[] = []
  for (const unit of splitHeavyUnits) {
    if (
      workers > 1 &&
      !unit.isolate &&
      extraStandalone &&
      extraStandalone.size > 0 &&
      unit.files.length > 1 &&
      unit.files.some((file) => extraStandalone.has(file))
    ) {
      const taken = unit.files.filter((file) => extraStandalone.has(file))
      const kept = unit.files.filter((file) => !extraStandalone.has(file))
      for (const file of taken) {
        expandedUnits.push({
          ...unit,
          files: [file],
          weightMs: weightOf(file),
        })
      }
      if (kept.length > 0) {
        expandedUnits.push({
          ...unit,
          files: kept,
          weightMs: kept.reduce((sum, file) => sum + weightOf(file), 0),
        })
      }
    } else {
      expandedUnits.push(unit)
    }
  }

  const channelUnits: BackendCoreExecutionChannelUnit[] = expandedUnits.map((unit) => {
    const unitEnv: Record<string, string> = {}
    if (unit.sharedAppPool === true) unitEnv.AW_TEST_SHARED_APP_POOL = '1'
    if (unit.sharedGitHttpBatch === true) unitEnv.AW_TEST_SHARED_GIT_HTTP_BATCH = '1'
    if (unit.timeoutMs !== undefined && unit.timeoutMs > 0) {
      unitEnv.AW_TEST_BATCH_MIN_TIMEOUT_MS = String(unit.timeoutMs)
    }
    const poolChannel = unit.isolate ? 'isolated' : poolChannelFromShardUnitLabel(unit.label)
    const highMemory = isHighMemoryExecutionUnit(unit)
    return {
      channel: unit.isolate ? 'isolated' : 'shared',
      poolChannel,
      isolate: unit.isolate,
      files: unit.files,
      weightMs: unit.weightMs,
      ...(Object.keys(unitEnv).length > 0 ? { env: unitEnv } : {}),
      ...(unit.timeoutMs !== undefined ? { timeoutMs: unit.timeoutMs } : {}),
      ...(highMemory ? { highMemory: true } : {}),
    }
  })

  if (workers > 1) {
    channelUnits.sort((a, b) => b.weightMs - a.weightMs || a.files[0]!.localeCompare(b.files[0]!))
  }

  const shared = channelUnits
    .filter((unit) => !unit.isolate)
    .flatMap((unit) => unit.files)
    .sort((a, b) => a.localeCompare(b))
  const isolated = channelUnits
    .filter((unit) => unit.isolate)
    .flatMap((unit) => unit.files)
    .sort((a, b) => a.localeCompare(b))

  return { shared, isolated, units: channelUnits }
}

function buildSingleWorkerUnitEnv(
  baseEnv: Record<string, string | undefined>,
  unit: ShardExecutionUnit,
  pgSharedBatchPrefix?: string,
): Record<string, string | undefined> | undefined {
  const needsSharedAppPool = unit.sharedAppPool === true
  const needsPgSharedBatch = unit.pgSharedBatch === true
  const needsSharedGitHttpBatch = unit.sharedGitHttpBatch === true
  const needsBatchMinTimeout = unit.timeoutMs !== undefined && unit.timeoutMs > 0
  const needsImmutableRoot = baseEnv.CI === 'true'
  if (
    !needsSharedAppPool &&
    !needsPgSharedBatch &&
    !needsSharedGitHttpBatch &&
    !needsBatchMinTimeout &&
    !needsImmutableRoot
  )
    return undefined
  return {
    ...baseEnv,
    ...(needsSharedAppPool ? { AW_TEST_SHARED_APP_POOL: '1' } : {}),
    ...(needsSharedGitHttpBatch ? { AW_TEST_SHARED_GIT_HTTP_BATCH: '1' } : {}),
    ...(needsBatchMinTimeout ? { AW_TEST_BATCH_MIN_TIMEOUT_MS: String(unit.timeoutMs) } : {}),
    ...(needsPgSharedBatch
      ? {
          AW_TEST_PG_SHARED_BATCH: '1',
          ...(pgSharedBatchPrefix === undefined
            ? {}
            : { AW_TEST_PG_SHARED_BATCH_PREFIX: pgSharedBatchPrefix }),
        }
      : {}),
    ...(needsImmutableRoot ? { AW_TEST_JOB_IMMUTABLE_ROOT: '1' } : {}),
  }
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
  const pgWorkers = options.pgWorkers ?? workers
  if (!Number.isInteger(pgWorkers) || pgWorkers < 1 || pgWorkers > workers) {
    throw new Error(`Invalid pgWorkers count: ${pgWorkers} (must be 1..${workers})`)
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
  const plannedUnits = buildShardExecutionUnits({
    selectedFiles,
    tier: options.tier,
    coverage: options.coverage,
    workers,
    pgWorkers,
    weights,
    baseEnv,
  })
  // With one worker nothing runs next to anything, so there is nothing to set apart.
  // RFC-696 T1c: on >= 12 GiB runners, still split memory-heavy files out of the 167-file
  // `shared-readonly` process (with `exclusive: false`) so their 5.5 GB RSS is freed immediately
  // instead of starving sibling workers, while keeping `< 12 GiB` strictly exclusive.
  const totalMemoryBytes = hooks.totalMemoryBytes ?? totalmem()
  const units =
    workers > 1
      ? splitMemoryHeavyUnits(plannedUnits, weights, options.tier, {
          exclusive: totalMemoryBytes < LOW_MEMORY_RUNNER_BYTES,
        })
      : plannedUnits
  const exclusiveUnitCount = units.filter((unit) => unit.exclusive === true).length
  if (exclusiveUnitCount > 0) {
    console.log(
      `Backend shard ${options.current}/${options.total}: ${(totalMemoryBytes / 1024 ** 3).toFixed(1)} GB of RAM, ` +
        `so ${exclusiveUnitCount} memory-heavy file(s) run alone before the ${workers} workers start`,
    )
  }

  const pgBaseUrl = firstConfiguredPostgresqlUrl(baseEnv)
  const cleanupSharedBatchPrefix =
    hooks.cleanupSharedBatchPrefix ??
    (async (url: string, prefix: string) => {
      await cleanupPostgresqlDatabasesByPrefix(url, prefix)
    })
  const makePgSharedBatchPrefix = (unitIdx: number): string => `aw_pg_sb_${process.pid}_${unitIdx}_`

  // Preserve single-process fast path when workers === 1 and only one execution unit exists.
  if (workers === 1 && units.length === 1) {
    const onlyUnit = units[0]!
    const command = buildBunTestCommand(
      {
        seed: options.seed,
        timingsOut: timingsPath,
        coverage: options.coverage,
        isolate: onlyUnit.isolate,
        ...(onlyUnit.timeoutMs !== undefined ? { timeoutMs: onlyUnit.timeoutMs } : {}),
      },
      onlyUnit.files,
    )
    const pgBatchPrefix =
      onlyUnit.pgSharedBatch === true && pgBaseUrl !== undefined
        ? makePgSharedBatchPrefix(0)
        : undefined
    const unitEnv = buildSingleWorkerUnitEnv(baseEnv, onlyUnit, pgBatchPrefix)
    let exitCode: number
    try {
      exitCode = unitEnv ? await spawn(command, repoRoot, unitEnv) : await spawn(command, repoRoot)
    } finally {
      if (pgBatchPrefix !== undefined && pgBaseUrl !== undefined) {
        try {
          await cleanupSharedBatchPrefix(pgBaseUrl, pgBatchPrefix)
        } catch (error) {
          console.error(
            `Failed to clean up PG shared-batch databases for prefix ${pgBatchPrefix}: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
    if (exitCode === 0) {
      readVerifiedTimingsMap(timingsPath, selectedFiles)
    }
    return { selectedFiles, estimatedMs, exitCode }
  }

  // Multi-unit sequential (workers === 1 with shared channels) or parallel worker pool (workers > 1).
  // Keep ALL intermediate per-worker outputs outside repoRoot so `setup.ts` CWD cleanliness check passes.
  const workRoot = mkdtempSync(join(tmpdir(), 'aw-backend-shard-'))
  const activeWorkers = Math.min(workers, units.length)
  const pgUnitCount = units.filter((unit) => unit.usesPg).length
  const pgSlotCount =
    activeWorkers > 1 && pgBaseUrl !== undefined ? Math.min(pgWorkers, pgUnitCount) : 0
  const provisionSlot = hooks.provisionSlot ?? defaultProvisionSlot
  const cleanupSlot = hooks.cleanupSlot ?? defaultCleanupSlot
  const createdSlots: { slotIndex: number; dbName: string; slotUrl: string }[] = []
  const dispatchedPgBatchPrefixes = new Set<string>()
  const cleanupErrors: Error[] = []

  try {
    if (pgSlotCount > 0 && pgBaseUrl) {
      for (let slotIndex = 0; slotIndex < pgSlotCount; slotIndex++) {
        const dbName = `aw_shard_slot_${process.pid}_${slotIndex}`
        const slotUrl = rewritePostgresqlDatabaseUrl(pgBaseUrl, dbName)
        await provisionSlot(pgBaseUrl, dbName)
        createdSlots.push({ slotIndex, dbName, slotUrl })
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
            ...(unit.timeoutMs !== undefined ? { timeoutMs: unit.timeoutMs } : {}),
          },
          unit.files,
        )
        const pgBatchPrefix =
          unit.pgSharedBatch === true && pgBaseUrl !== undefined
            ? makePgSharedBatchPrefix(idx)
            : undefined
        if (pgBatchPrefix !== undefined) dispatchedPgBatchPrefixes.add(pgBatchPrefix)
        const unitEnv = buildSingleWorkerUnitEnv(baseEnv, unit, pgBatchPrefix)
        let exitCode: number
        try {
          exitCode = unitEnv
            ? await spawn(command, repoRoot, unitEnv)
            : await spawn(command, repoRoot)
        } finally {
          if (pgBatchPrefix !== undefined && pgBaseUrl !== undefined) {
            try {
              await cleanupSharedBatchPrefix(pgBaseUrl, pgBatchPrefix)
              dispatchedPgBatchPrefixes.delete(pgBatchPrefix)
            } catch (error) {
              cleanupErrors.push(error instanceof Error ? error : new Error(String(error)))
            }
          }
        }
        if (exitCode !== 0) {
          return { selectedFiles, estimatedMs, exitCode }
        }
      }
    } else {
      // RFC-635 B6 / RFC-700: Slot-aware multi-semaphore dispatcher eliminating head-of-line
      // blocking for both PG slots (`pgWorkers`) and high-memory AST/program units (`highMemoryLimit`).
      // `pending` is filled per phase below: first the exclusive units, then all the others.
      const pending: number[] = []
      const freePgSlots = [...createdSlots]
      const unitIsHighMemory = units.map((unit) => isHighMemoryExecutionUnit(unit))
      const highMemoryLimit = totalMemoryBytes < LOW_MEMORY_RUNNER_BYTES ? 1 : 2
      let activeHighMemory = 0
      const slotWaiters: Array<() => void> = []
      const wakeAllWaiters = () => {
        while (slotWaiters.length > 0) slotWaiters.shift()!()
      }
      const exitCodes: number[] = Array.from({ length: units.length }, () => 0)

      const runWorker = async (workerIndex: number) => {
        const workerHome = join(workRoot, `w${workerIndex}`, 'home')
        const workerTmp = join(workRoot, `w${workerIndex}`, 'tmp')
        mkdirSync(workerHome, { recursive: true })
        mkdirSync(workerTmp, { recursive: true })

        while (pending.length > 0) {
          let pickPos = -1
          let acquiredSlot: { slotIndex: number; dbName: string; slotUrl: string } | undefined
          let acquiredHighMemory = false

          pickPos = pending.findIndex((unitIdx) => {
            const candidate = units[unitIdx]!
            if (pgBaseUrl && candidate.usesPg && freePgSlots.length === 0) return false
            if (unitIsHighMemory[unitIdx] && activeHighMemory >= highMemoryLimit) return false
            return true
          })
          if (pickPos === -1) {
            await new Promise<void>((resolveWait) => slotWaiters.push(resolveWait))
            continue
          }

          const idx = pending.splice(pickPos, 1)[0]!
          const unit = units[idx]!
          if (pgBaseUrl && unit.usesPg) {
            acquiredSlot = freePgSlots.shift()!
          }
          if (unitIsHighMemory[idx]) {
            activeHighMemory++
            acquiredHighMemory = true
          }
          if (pending.length === 0) wakeAllWaiters()

          const meta = unitTimings[idx]!
          if (meta.coverageDir) mkdirSync(meta.coverageDir, { recursive: true })
          const effectiveTimeoutMs =
            unit.timeoutMs !== undefined
              ? Math.max(MULTI_WORKER_TEST_TIMEOUT_MS, unit.timeoutMs)
              : MULTI_WORKER_TEST_TIMEOUT_MS
          const command = buildBunTestCommand(
            {
              seed: options.seed,
              timingsOut: meta.timingsFile,
              coverage: options.coverage,
              isolate: unit.isolate,
              coverageDir: meta.coverageDir,
              // Scale Bun's default 5s per-test/hook timeout when multiple workers share runner CPU + PG.
              timeoutMs: effectiveTimeoutMs,
            },
            unit.files,
          )
          const extraEnv: Record<string, string | undefined> = {}
          if (unit.sharedAppPool) extraEnv.AW_TEST_SHARED_APP_POOL = '1'
          if (unit.sharedGitHttpBatch) extraEnv.AW_TEST_SHARED_GIT_HTTP_BATCH = '1'
          if (unit.timeoutMs !== undefined) {
            extraEnv.AW_TEST_BATCH_MIN_TIMEOUT_MS = String(effectiveTimeoutMs)
          }
          let pgBatchPrefix: string | undefined
          if (unit.pgSharedBatch === true && pgBaseUrl !== undefined) {
            pgBatchPrefix = makePgSharedBatchPrefix(idx)
            dispatchedPgBatchPrefixes.add(pgBatchPrefix)
            extraEnv.AW_TEST_PG_SHARED_BATCH = '1'
            extraEnv.AW_TEST_PG_SHARED_BATCH_PREFIX = pgBatchPrefix
          }
          if (pgBaseUrl && !unit.usesPg) {
            for (const key of PG_URL_ENV_KEYS) extraEnv[key] = undefined
            extraEnv.AW_TEST_PG_TEMPLATE_SLOT = undefined
          }
          const unitEnv = buildShardWorkerEnv(
            baseEnv,
            workerHome,
            workerTmp,
            acquiredSlot?.slotUrl,
            acquiredSlot?.slotIndex,
            Object.keys(extraEnv).length > 0 ? extraEnv : undefined,
          )
          try {
            exitCodes[idx] = await spawn(command, repoRoot, unitEnv)
          } finally {
            if (pgBatchPrefix !== undefined && pgBaseUrl !== undefined) {
              try {
                await cleanupSharedBatchPrefix(pgBaseUrl, pgBatchPrefix)
                dispatchedPgBatchPrefixes.delete(pgBatchPrefix)
              } catch (error) {
                cleanupErrors.push(error instanceof Error ? error : new Error(String(error)))
              }
            }
            if (acquiredHighMemory) {
              activeHighMemory--
              wakeAllWaiters()
            }
            if (acquiredSlot) {
              freePgSlots.push(acquiredSlot)
              freePgSlots.sort((a, b) => a.slotIndex - b.slotIndex)
              wakeAllWaiters()
            }
          }
        }
      }

      // Exclusive units (see `splitMemoryHeavyUnits`) run first, on one worker, while nothing
      // else runs. A failure there does not stop the rest: like every other unit's, it is reported
      // at the end, so one run shows every failing unit.
      const exclusiveIndexes = units.flatMap((unit, idx) => (unit.exclusive === true ? [idx] : []))
      if (exclusiveIndexes.length > 0) {
        pending.push(...exclusiveIndexes)
        await runWorker(0)
      }
      pending.push(...units.flatMap((unit, idx) => (unit.exclusive === true ? [] : [idx])))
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
      for (const prefix of dispatchedPgBatchPrefixes) {
        try {
          await cleanupSharedBatchPrefix(pgBaseUrl, prefix)
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error : new Error(String(error)))
        }
      }
      dispatchedPgBatchPrefixes.clear()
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
    // The peak memory of the unit's process, so that a unit that outgrows its runner can be told
    // from one that is merely slow (see `MEMORY_HEAVY_BACKEND_TEST_FILES`).
    const peakMb = peakRssMegabytes(child.resourceUsage()?.maxRSS)
    const peakRss = peakMb === undefined ? '' : `, peak rss ${peakMb} MB`
    process.stdout.write(
      `\n=== Backend shard ${options.current}/${options.total} worker unit (tier=${options.tier}, mode=${mode}, files=${fileCount}, exit=${exitCode}, ${durationSec}s${peakRss}) ===\n`,
    )
    if (stdout) process.stdout.write(stdout.endsWith('\n') ? stdout : `${stdout}\n`)
    if (stderr) process.stderr.write(stderr.endsWith('\n') ? stderr : `${stderr}\n`)
    return exitCode
  })
  if (result.exitCode !== 0) {
    // process.exit() would drop the unit output still queued on the pipe: the CI log of run 47651674605 kept only the
    // first part of a failed 267-file unit, without its (fail) lines. Set the code and let the process end once it is written.
    process.exitCode = result.exitCode
  } else {
    console.log(
      `Verified backend shard ${options.current}/${options.total} (workers=${workers}): ${result.selectedFiles.length} files recorded (est ${(result.estimatedMs / 1000).toFixed(1)}s)`,
    )
  }
}
