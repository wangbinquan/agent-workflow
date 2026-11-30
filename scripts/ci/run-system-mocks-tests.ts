// RFC-635 D3: Run packages/system-mocks tests across 3 parallel isolated Bun workers
// with per-worker TMPDIR isolation, preserving full per-file `--isolate --randomize`.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const WORKER_COUNT = 3
const pkgRoot = resolve(import.meta.dir, '../../packages/system-mocks')
const testsDir = join(pkgRoot, 'tests')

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

async function main(): Promise<void> {
  const discovered = readdirSync(testsDir)
    .filter((name) => /\.test\.ts$/.test(name))
    .map((name) => `tests/${name}`)
  if (discovered.length === 0) {
    throw new Error(`No system-mocks tests found under ${testsDir}`)
  }

  const buckets = partitionSystemMockTests(discovered, WORKER_COUNT)
  const workRoot = mkdtempSync(join(tmpdir(), 'aw-system-mocks-test-'))
  try {
    const results = await Promise.all(
      buckets.map(async (files, idx) => {
        const workerTmp = mkdtempSync(join(workRoot, `w${idx}-`))
        const child = Bun.spawn(['bun', 'test', '--isolate', '--randomize', ...files], {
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
        return { idx, files, stdout, stderr, exitCode }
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
