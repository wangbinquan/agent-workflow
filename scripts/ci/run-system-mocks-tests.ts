// RFC-635 D3 / RFC-690 P0-7a: Run packages/system-mocks tests across 2 tuned Bun lanes
// with per-lane TMPDIR isolation and full `--randomize`:
//   - Lane 0 (`--isolate --randomize`): heavy server/process-env-mutating suites (`dev-auth`, `dev-startup`)
//   - Lane 1 (`--randomize`, shared VM): stateless unit/CLI suites (zero `mock.module`, avoids 20x VM cold boots
//     and 4-vCPU contention inside the 4-way parallel `lint` job).
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const WORKER_COUNT = 2
const pkgRoot = resolve(import.meta.dir, '../../packages/system-mocks')
const testsDir = join(pkgRoot, 'tests')

export const SYSTEM_MOCKS_ISOLATED_TESTS = Object.freeze([
  'tests/dev-auth.test.ts',
  'tests/dev-startup.test.ts',
] as const)

const SYSTEM_MOCKS_ISOLATED_SET: ReadonlySet<string> = new Set(SYSTEM_MOCKS_ISOLATED_TESTS)

export interface SystemMockTestLane {
  readonly id: 'isolated-server' | 'shared-unit'
  readonly isolate: boolean
  readonly files: string[]
}

export function partitionSystemMockTests(
  files: readonly string[],
  workers: number = WORKER_COUNT,
): string[][] {
  const sorted = [...files].sort((a, b) => a.localeCompare(b))
  const bucketCount = Math.max(1, Math.min(workers, sorted.length))
  const buckets = Array.from({ length: bucketCount }, () => [] as string[])
  for (let i = 0; i < sorted.length; i += 1) {
    buckets[i % bucketCount]!.push(sorted[i]!)
  }
  return buckets.filter((bucket) => bucket.length > 0)
}

export function partitionSystemMockLanes(files: readonly string[]): SystemMockTestLane[] {
  const sorted = [...files].sort((a, b) => a.localeCompare(b))
  const isolated: string[] = []
  const shared: string[] = []
  for (const file of sorted) {
    if (SYSTEM_MOCKS_ISOLATED_SET.has(file)) isolated.push(file)
    else shared.push(file)
  }
  const lanes: SystemMockTestLane[] = []
  if (isolated.length > 0) {
    lanes.push({ id: 'isolated-server', isolate: true, files: isolated })
  }
  if (shared.length > 0) {
    lanes.push({ id: 'shared-unit', isolate: false, files: shared })
  }
  return lanes
}

async function main(): Promise<void> {
  const discovered = readdirSync(testsDir)
    .filter((name) => /\.test\.ts$/.test(name))
    .map((name) => `tests/${name}`)
  if (discovered.length === 0) {
    throw new Error(`No system-mocks tests found under ${testsDir}`)
  }

  const lanes = partitionSystemMockLanes(discovered)
  const workRoot = mkdtempSync(join(tmpdir(), 'aw-system-mocks-test-'))
  try {
    const results = await Promise.all(
      lanes.map(async (lane, idx) => {
        const workerTmp = mkdtempSync(join(workRoot, `w${idx}-${lane.id}-`))
        const argv = lane.isolate
          ? ['bun', 'test', '--isolate', '--randomize', ...lane.files]
          : ['bun', 'test', '--randomize', ...lane.files]
        const child = Bun.spawn(argv, {
          cwd: pkgRoot,
          env: {
            ...process.env,
            TMPDIR: workerTmp,
            TMP: workerTmp,
            TEMP: workerTmp,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        return { idx, lane, stdout, stderr, exitCode }
      }),
    )
    for (const res of results) {
      if (res.stdout) process.stdout.write(res.stdout)
      if (res.stderr) process.stderr.write(res.stderr)
    }
    const failed = results.find((res) => res.exitCode !== 0)
    if (failed) {
      process.exit(failed.exitCode)
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  await main()
}
