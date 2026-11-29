// RFC-627 / RFC-631: execute a single LPT-planned backend test shard via bun:test with
// stale-timings cleanup, dual-channel shared/isolated execution for non-coverage core shards,
// and post-run completeness self-verification.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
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
import { partitionSharedBatchFiles } from './backend-shared-pool'

export interface RunBackendShardOptions {
  tier: BackendTestTier
  current: number
  total: number
  seed: string
  timingsOut: string
  coverage: boolean
}

export function parseRunBackendShardArgs(args: readonly string[]): RunBackendShardOptions {
  let tierArg: string | undefined
  let shardArg: string | undefined
  let seed: string | undefined
  let timingsOut: string | undefined
  let coverage = false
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
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!tierArg || !shardArg || !seed || !/^\d+$/.test(seed) || !timingsOut)
    throw new Error(
      'Usage: bun scripts/ci/run-backend-shard.ts --tier=<core|migration|all> --shard=N/M --seed=SEED --timings-out=PATH [--coverage]',
    )
  const tier = parseBackendTestTier(tierArg)
  const { current, total } = parseShardSpec(shardArg)
  return { tier, current, total, seed, timingsOut, coverage }
}

export function buildBunTestCommand(
  options: Pick<RunBackendShardOptions, 'seed' | 'timingsOut' | 'coverage'> & {
    isolate?: boolean
  },
  files: readonly string[],
): string[] {
  const isolate = options.isolate ?? true
  const command = ['bun', 'test']
  if (isolate) command.push('--isolate')
  command.push('--randomize', `--seed=${options.seed}`)
  if (options.coverage) command.push('--coverage', '--coverage-reporter=lcov')
  command.push(`--timings=${options.timingsOut}`, '--update-timings', ...files)
  return command
}

function readVerifiedTimingsMap(
  timingsFile: string,
  plannedFiles: readonly string[],
): Record<string, number> {
  const recorded: unknown = JSON.parse(readFileSync(timingsFile, 'utf8'))
  assertTimingsMatchPlannedFiles(recorded, plannedFiles)
  return (recorded as { version: 1; files: Record<string, number> }).files
}

export async function runBackendShard(
  options: RunBackendShardOptions,
  repoRoot: string,
  spawn: (command: readonly string[], cwd: string) => Promise<number>,
): Promise<{ selectedFiles: string[]; estimatedMs: number; exitCode: number }> {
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
  const sharedTimingsPath = `${timingsPath}.shared.json`
  const isolatedTimingsPath = `${timingsPath}.isolated.json`
  mkdirSync(dirname(timingsPath), { recursive: true })
  // Without `--shard`, Bun merges into an existing `--timings` file. Always start clean.
  rmSync(timingsPath, { force: true })
  rmSync(sharedTimingsPath, { force: true })
  rmSync(isolatedTimingsPath, { force: true })

  const { shared, isolated } = partitionSharedBatchFiles(selectedFiles)
  const useDualChannel = options.tier === 'core' && !options.coverage && shared.length > 0

  if (!useDualChannel) {
    const command = buildBunTestCommand(
      { seed: options.seed, timingsOut: timingsPath, coverage: options.coverage, isolate: true },
      selectedFiles,
    )
    const exitCode = await spawn(command, repoRoot)
    if (exitCode === 0) {
      readVerifiedTimingsMap(timingsPath, selectedFiles)
    }
    return { selectedFiles, estimatedMs, exitCode }
  }

  const tmpOutPath = `${timingsPath}.${process.pid}.tmp`
  try {
    const sharedCommand = buildBunTestCommand(
      { seed: options.seed, timingsOut: sharedTimingsPath, coverage: false, isolate: false },
      shared,
    )
    const sharedExitCode = await spawn(sharedCommand, repoRoot)
    if (sharedExitCode !== 0) {
      return { selectedFiles, estimatedMs, exitCode: sharedExitCode }
    }
    const sharedFiles = readVerifiedTimingsMap(sharedTimingsPath, shared)
    const mergedFiles: Record<string, number> = { ...sharedFiles }

    if (isolated.length > 0) {
      const isolatedCommand = buildBunTestCommand(
        { seed: options.seed, timingsOut: isolatedTimingsPath, coverage: false, isolate: true },
        isolated,
      )
      const isolatedExitCode = await spawn(isolatedCommand, repoRoot)
      if (isolatedExitCode !== 0) {
        return { selectedFiles, estimatedMs, exitCode: isolatedExitCode }
      }
      const isolatedFiles = readVerifiedTimingsMap(isolatedTimingsPath, isolated)
      for (const [file, ms] of Object.entries(isolatedFiles)) {
        if (Object.hasOwn(mergedFiles, file)) {
          throw new Error(
            `Duplicate backend timing entry across shared and isolated channels: ${file}`,
          )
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
    writeFileSync(tmpOutPath, `${JSON.stringify(mergedDoc, null, 2)}\n`, 'utf8')
    renameSync(tmpOutPath, timingsPath)
    return { selectedFiles, estimatedMs, exitCode: 0 }
  } finally {
    rmSync(sharedTimingsPath, { force: true })
    rmSync(isolatedTimingsPath, { force: true })
    rmSync(tmpOutPath, { force: true })
  }
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, '../..')
  const options = parseRunBackendShardArgs(process.argv.slice(2))
  const result = await runBackendShard(options, repoRoot, async (command, cwd) => {
    const mode = command.includes('--isolate') ? 'isolated' : 'shared'
    const fileCount = command.filter((arg) => isValidBackendTestPath(arg)).length
    console.log(
      `Backend shard ${options.current}/${options.total} (tier=${options.tier}, mode=${mode}, coverage=${options.coverage}): ` +
        `${fileCount} files`,
    )
    const child = Bun.spawn([...command], {
      cwd,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    return await child.exited
  })
  if (result.exitCode !== 0) {
    process.exit(result.exitCode)
  }
  console.log(
    `Verified backend shard ${options.current}/${options.total}: ${result.selectedFiles.length} files recorded (est ${(result.estimatedMs / 1000).toFixed(1)}s)`,
  )
}
