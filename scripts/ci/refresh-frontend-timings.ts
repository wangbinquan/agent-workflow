// RFC-696 T1e: Aggregate per-shard Vitest frontend timing artifacts into `.github/frontend-test-timings.json`.
// Zero third-party dependencies: runs directly under Bun using `node:*` only.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export interface FrontendTimingsFile {
  readonly version: 1
  readonly files: Readonly<Record<string, number>>
}

export const EXPECTED_FRONTEND_TIMING_SHARDS = 2

const FRONTEND_TEST_PATTERN = /\.(?:test|spec)\.(?:ts|tsx)$/
const TIMINGS_FILE_PATTERN = /^frontend-test-timings\.json$/

export function discoverFrontendTests(repoRoot: string): string[] {
  const roots = [
    resolve(repoRoot, 'packages/frontend/tests'),
    resolve(repoRoot, 'packages/frontend/src'),
  ]
  const found: string[] = []
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile() && FRONTEND_TEST_PATTERN.test(entry.name)) {
        found.push(relative(repoRoot, abs).replaceAll('\\', '/'))
      }
    }
  }
  for (const root of roots) walk(root)
  return found.sort((a, b) => a.localeCompare(b))
}

export function readFrontendTimingsDocument(path: string): Record<string, number> {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as {
    version?: unknown
    files?: Record<string, unknown>
  } | null
  if (
    !raw ||
    raw.version !== 1 ||
    !raw.files ||
    typeof raw.files !== 'object' ||
    Array.isArray(raw.files)
  ) {
    throw new Error(`Invalid frontend timings file: ${path}`)
  }
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw.files)) {
    if (
      !key.startsWith('packages/frontend/') ||
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0
    ) {
      throw new Error(`Invalid frontend timing entry ${key}=${String(value)} in ${path}`)
    }
    out[key] = Math.max(1, Math.round(value))
  }
  return out
}

export function collectShardTimingFiles(measuredDir: string): string[] {
  if (!existsSync(measuredDir)) {
    throw new Error(`Frontend timings directory not found: ${measuredDir}`)
  }
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile() && TIMINGS_FILE_PATTERN.test(entry.name)) files.push(abs)
    }
  }
  walk(measuredDir)
  return files.sort((a, b) => a.localeCompare(b))
}

export function mergeFrontendTimings(options: {
  readonly shardMaps: readonly Readonly<Record<string, number>>[]
  readonly mergeBase?: Readonly<Record<string, number>>
  readonly expectedFiles?: readonly string[]
  readonly expectedShardCount?: number
}): FrontendTimingsFile {
  const expectedShards = options.expectedShardCount ?? EXPECTED_FRONTEND_TIMING_SHARDS
  if (options.shardMaps.length !== expectedShards) {
    throw new Error(
      `Expected ${expectedShards} frontend timing shard(s), received ${options.shardMaps.length}`,
    )
  }
  const combined: Record<string, number> = {}
  for (const map of options.shardMaps) {
    for (const [file, ms] of Object.entries(map)) {
      if (Object.hasOwn(combined, file)) {
        throw new Error(`Duplicate frontend timing entry across shards: ${file}`)
      }
      combined[file] = ms
    }
  }
  if (options.expectedFiles !== undefined) {
    const expectedSet = new Set(options.expectedFiles)
    const missing = options.expectedFiles.filter((file) => !Object.hasOwn(combined, file))
    if (missing.length > 0) {
      throw new Error(
        `Missing ${missing.length} frontend test timing(s): ${missing.slice(0, 5).join(', ')}`,
      )
    }
    for (const key of Object.keys(combined)) {
      if (!expectedSet.has(key)) delete combined[key]
    }
  }
  const base = options.mergeBase ?? {}
  const merged: Record<string, number> = {}
  for (const file of Object.keys(combined).sort((a, b) => a.localeCompare(b))) {
    const measured = combined[file]!
    const prev = base[file]
    // Asymmetric damping (matching backend/E2E refreshers): react quickly to regressions, smooth speedups.
    const damped =
      typeof prev === 'number' && Number.isFinite(prev) && prev > 0
        ? measured > prev
          ? Math.round(prev * 0.3 + measured * 0.7)
          : Math.round(prev * 0.5 + measured * 0.5)
        : measured
    merged[file] = Math.max(1, damped)
  }
  return { version: 1, files: merged }
}

export function parseRefreshFrontendTimingsArgs(argv: readonly string[]): {
  measuredDir: string
  outputPath: string
  mergeBasePath?: string
  expectedShards: number
} {
  let mergeBasePath: string | undefined
  let expectedShards = EXPECTED_FRONTEND_TIMING_SHARDS
  const positional: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--merge-base') {
      mergeBasePath = argv[++i]
      if (!mergeBasePath) throw new Error('Missing --merge-base path')
    } else if (arg.startsWith('--merge-base=')) {
      mergeBasePath = arg.slice('--merge-base='.length)
      if (!mergeBasePath) throw new Error('Missing --merge-base path')
    } else if (arg === '--shards') {
      const raw = argv[++i]
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Invalid --shards: ${raw}`)
      expectedShards = parsed
    } else if (arg.startsWith('--shards=')) {
      const raw = arg.slice('--shards='.length)
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Invalid --shards: ${raw}`)
      expectedShards = parsed
    } else {
      positional.push(arg)
    }
  }
  if (positional.length !== 2) {
    throw new Error(
      'Usage: bun scripts/ci/refresh-frontend-timings.ts [--merge-base <base.json>] [--shards <N>] <measured-dir> <output.json>',
    )
  }
  return {
    measuredDir: positional[0]!,
    outputPath: positional[1]!,
    mergeBasePath,
    expectedShards,
  }
}

export function runRefreshFrontendTimings(
  argv: readonly string[],
  repoRoot = process.cwd(),
): FrontendTimingsFile {
  const args = parseRefreshFrontendTimingsArgs(argv)
  const shardFiles = collectShardTimingFiles(resolve(args.measuredDir))
  const shardMaps = shardFiles.map((file) => readFrontendTimingsDocument(file))
  const mergeBase =
    args.mergeBasePath && existsSync(resolve(args.mergeBasePath))
      ? readFrontendTimingsDocument(resolve(args.mergeBasePath))
      : undefined
  const expectedFiles = discoverFrontendTests(repoRoot)
  const result = mergeFrontendTimings({
    shardMaps,
    mergeBase,
    expectedFiles,
    expectedShardCount: args.expectedShards,
  })
  const outAbs = resolve(args.outputPath)
  mkdirSync(dirname(outAbs), { recursive: true })
  const tmp = `${outAbs}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
    renameSync(tmp, outAbs)
  } finally {
    rmSync(tmp, { force: true })
  }
  return result
}

if (import.meta.main) {
  const result = runRefreshFrontendTimings(process.argv.slice(2))
  console.log(`Refreshed frontend test timings for ${Object.keys(result.files).length} files.`)
}
