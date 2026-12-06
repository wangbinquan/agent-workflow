// RFC-634: generic multi-worker backend test file-list runner for `docs-fast-gate` and
// `windows-platform.yml`. Zero third-party dependencies: runs directly under Bun using
// `node:*`, `./backend-shards`, and `./backend-shared-pool`.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isValidBackendTestPath, loadBackendTimingWeights } from './backend-shards'
import { partitionSharedBatchFiles } from './backend-shared-pool'

const MULTI_WORKER_TEST_TIMEOUT_MS = 15_000
const DEFAULT_FILE_WEIGHT_MS = 1_500

export interface RunBackendFileListArgs {
  readonly workers: number
  readonly sharedPool: boolean
  readonly seed?: string
  readonly files: readonly string[]
}

export interface BackendFileListChannelCommand {
  readonly channel: 'shared' | 'isolated'
  readonly files: readonly string[]
  readonly args: readonly string[]
}

export function parseRunBackendFileListArgs(args: readonly string[]): RunBackendFileListArgs {
  let workers = 1
  let sharedPool = false
  let seed: string | undefined
  const files: string[] = []
  const seen = new Set<string>()

  const parseWorkers = (raw: string | undefined): number => {
    if (raw === undefined || !/^[1-8]$/.test(raw)) {
      throw new Error(`Invalid --workers value '${raw ?? '(missing)'}': expected integer 1..8`)
    }
    return Number(raw)
  }

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--workers') {
      workers = parseWorkers(args[++index])
    } else if (arg.startsWith('--workers=')) {
      workers = parseWorkers(arg.slice('--workers='.length))
    } else if (arg === '--shared-pool') {
      sharedPool = true
    } else if (arg === '--seed') {
      const value = args[++index]
      if (!value) throw new Error('Missing value for --seed')
      seed = value
    } else if (arg.startsWith('--seed=')) {
      const value = arg.slice('--seed='.length)
      if (!value) throw new Error('Missing value for --seed')
      seed = value
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown argument: ${arg}`)
    } else {
      const normalized = arg.replaceAll('\\', '/')
      if (!isValidBackendTestPath(normalized)) {
        throw new Error(`Invalid backend test path: ${arg}`)
      }
      if (seen.has(normalized)) {
        throw new Error(`Duplicate backend test path: ${normalized}`)
      }
      seen.add(normalized)
      files.push(normalized)
    }
  }

  if (files.length === 0) {
    throw new Error(
      'Usage: bun scripts/ci/run-backend-file-list.ts [--workers=1..8] [--shared-pool] [--seed=SEED] <backend-test-file> [...]',
    )
  }

  return { workers, sharedPool, seed, files }
}

export function buildBackendFileListCommands(
  files: readonly string[],
  options?: {
    readonly workers?: number
    readonly sharedPool?: boolean
    readonly seed?: string
    readonly weights?: Readonly<Record<string, number>>
  },
): {
  shared: string[]
  isolated: string[]
  commands: BackendFileListChannelCommand[]
} {
  if (files.length === 0) {
    throw new Error('Backend test file list must not be empty')
  }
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

  const sharedPool = options?.sharedPool ?? false
  const partitioned = sharedPool
    ? partitionSharedBatchFiles(normalizedFiles)
    : { shared: [] as string[], isolated: [...normalizedFiles].sort((a, b) => a.localeCompare(b)) }
  const { shared, isolated } = partitioned
  const seedFlags = options?.seed ? ['--randomize', `--seed=${options.seed}`] : []

  if (workers === 1) {
    const commands: BackendFileListChannelCommand[] = []
    if (shared.length > 0) {
      commands.push({
        channel: 'shared',
        files: shared,
        args: ['bun', 'test', ...seedFlags, ...shared],
      })
    }
    if (isolated.length > 0) {
      commands.push({
        channel: 'isolated',
        files: isolated,
        args: ['bun', 'test', '--isolate', ...seedFlags, ...isolated],
      })
    }
    return { shared, isolated, commands }
  }

  const timeoutFlags = [`--timeout=${MULTI_WORKER_TEST_TIMEOUT_MS}`]
  const weights = options?.weights ?? {}
  const weightOf = (file: string): number => {
    const known = weights[file]
    return typeof known === 'number' && Number.isFinite(known) && known >= 0
      ? known
      : DEFAULT_FILE_WEIGHT_MS
  }

  const weightedCommands: Array<{ command: BackendFileListChannelCommand; weightMs: number }> = []
  const sharedWeightMs = shared.reduce((sum, file) => sum + weightOf(file), 0)
  if (shared.length > 0) {
    weightedCommands.push({
      command: {
        channel: 'shared',
        files: shared,
        args: ['bun', 'test', ...seedFlags, ...timeoutFlags, ...shared],
      },
      weightMs: sharedWeightMs,
    })
  }

  if (isolated.length > 0) {
    const laneCount = Math.min(workers, Math.max(1, (shared.length > 0 ? 1 : 0) + isolated.length))
    const laneLoads = Array.from({ length: laneCount }, () => 0)
    const buckets: Array<{ files: string[]; weightMs: number }> = Array.from(
      { length: laneCount },
      () => ({ files: [], weightMs: 0 }),
    )

    if (shared.length > 0) {
      // Pre-seed lane 0 with the shared batch weight so isolated buckets balance around it.
      laneLoads[0] = sharedWeightMs
    }

    const sortedIsolated = [...isolated].sort(
      (a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b),
    )
    for (const file of sortedIsolated) {
      let best = 0
      for (let i = 1; i < laneCount; i++) {
        if (laneLoads[i]! < laneLoads[best]!) best = i
      }
      const weight = weightOf(file)
      buckets[best]!.files.push(file)
      buckets[best]!.weightMs += weight
      laneLoads[best]! += weight
    }

    for (const bucket of buckets) {
      if (bucket.files.length === 0) continue
      bucket.files.sort((a, b) => a.localeCompare(b))
      weightedCommands.push({
        command: {
          channel: 'isolated',
          files: bucket.files,
          args: ['bun', 'test', '--isolate', ...seedFlags, ...timeoutFlags, ...bucket.files],
        },
        weightMs: bucket.weightMs,
      })
    }
  }

  weightedCommands.sort(
    (a, b) => b.weightMs - a.weightMs || a.command.files[0]!.localeCompare(b.command.files[0]!),
  )

  return {
    shared,
    isolated,
    commands: weightedCommands.map((entry) => entry.command),
  }
}

export interface RunBackendFileListOptions {
  readonly repoRoot?: string
  readonly files: readonly string[]
  readonly workers?: number
  readonly sharedPool?: boolean
  readonly seed?: string
  readonly env?: Record<string, string | undefined>
  readonly spawnChannel?: (
    command: BackendFileListChannelCommand,
    cwd: string,
    env: Record<string, string | undefined>,
  ) => Promise<number>
}

async function defaultSpawnChannel(
  command: BackendFileListChannelCommand,
  cwd: string,
  env: Record<string, string | undefined>,
  buffered: boolean,
): Promise<number> {
  if (!buffered) {
    const proc = Bun.spawn([...command.args], {
      cwd,
      env: env as Record<string, string>,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    return proc.exited
  }
  const startedAt = Date.now()
  const proc = Bun.spawn([...command.args], {
    cwd,
    env: env as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const durationSec = ((Date.now() - startedAt) / 1000).toFixed(1)
  process.stdout.write(
    `\n=== Backend file-list worker unit (channel=${command.channel}, files=${command.files.length}, exit=${exitCode}, ${durationSec}s) ===\n`,
  )
  if (stdout) process.stdout.write(stdout.endsWith('\n') ? stdout : `${stdout}\n`)
  if (stderr) process.stdout.write(stderr.endsWith('\n') ? stderr : `${stderr}\n`)
  return exitCode
}

export async function runBackendFileList(options: RunBackendFileListOptions): Promise<number> {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dir, '../..')
  const workers = options.workers ?? 1
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) {
    throw new Error(`Invalid workers count: ${workers}`)
  }
  const missing = options.files.filter((file) => !existsSync(resolve(repoRoot, file)))
  if (missing.length > 0) {
    throw new Error(`Missing backend test file(s):\n- ${missing.join('\n- ')}`)
  }
  const weights = workers > 1 ? loadBackendTimingWeights(repoRoot, 'core') : undefined
  const plan = buildBackendFileListCommands(options.files, {
    workers,
    sharedPool: options.sharedPool ?? false,
    seed: options.seed,
    weights,
  })
  const baseEnv = options.env ?? process.env
  const pgUrlEnvKeys = [
    'AW_TEST_POSTGRESQL_URL',
    'RFC357_DATABASE_URL',
    'RFC359_DATABASE_URL',
  ] as const
  const activePgUrls = pgUrlEnvKeys.filter((key) => (baseEnv[key]?.trim().length ?? 0) > 0)
  if (workers > 1 && activePgUrls.length > 0 && baseEnv.AW_TEST_PROVIDERS?.trim() !== 'sqlite') {
    throw new Error(
      `Refusing to run run-backend-file-list with --workers=${workers} while shared PostgreSQL URL env(s) [${activePgUrls.join(', ')}] are set without AW_TEST_PROVIDERS=sqlite; use per-slot PG provisioning or --workers=1.`,
    )
  }
  const spawnChannel =
    options.spawnChannel ??
    ((command, cwd, workerEnv) => defaultSpawnChannel(command, cwd, workerEnv, workers > 1))
  console.log(
    `Running ${options.files.length} backend test file(s) (shared=${plan.shared.length}, isolated=${plan.isolated.length}, workers=${workers}, units=${plan.commands.length})...`,
  )
  if (workers === 1) {
    for (const command of plan.commands) {
      const exitCode = await spawnChannel(command, repoRoot, baseEnv)
      if (exitCode !== 0) return exitCode
    }
    return 0
  }

  const workRoot = mkdtempSync(join(tmpdir(), 'aw-backend-file-list-'))
  try {
    let nextIndex = 0
    const exitCodes: number[] = Array.from({ length: plan.commands.length }, () => 0)
    const activeWorkers = Math.min(workers, plan.commands.length)
    const runWorker = async (workerIndex: number) => {
      const workerHome = join(workRoot, `w${workerIndex}`, 'home')
      const workerTmp = join(workRoot, `w${workerIndex}`, 'tmp')
      mkdirSync(workerHome, { recursive: true })
      mkdirSync(workerTmp, { recursive: true })
      const workerEnv: Record<string, string | undefined> = {
        ...baseEnv,
        AGENT_WORKFLOW_HOME: workerHome,
        AGENT_WORKFLOW_TEST_SHARD_HOME: workerHome,
        AGENT_WORKFLOW_TEST_SHARD_TMP: workerTmp,
        TMPDIR: workerTmp,
        TMP: workerTmp,
        TEMP: workerTmp,
      }
      while (true) {
        const idx = nextIndex++
        if (idx >= plan.commands.length) break
        exitCodes[idx] = await spawnChannel(plan.commands[idx]!, repoRoot, workerEnv)
      }
    }
    await Promise.all(Array.from({ length: activeWorkers }, (_, idx) => runWorker(idx)))
    return exitCodes.find((code) => code !== 0) ?? 0
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const parsed = parseRunBackendFileListArgs(process.argv.slice(2))
  const exitCode = await runBackendFileList(parsed)
  // process.exit() would drop the unit output still queued on the pipe: the CI log of run 47651674605 kept only the
  // first part of a failed 267-file unit, without its (fail) lines. Set the code and let the process end once it is written.
  if (exitCode !== 0) process.exitCode = exitCode
}
