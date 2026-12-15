// RFC-696 T1e: Lightweight Vitest 4 custom reporter emitting per-file test durations when
// `AW_FRONTEND_TIMINGS_OUT` is set. Consumed by `scripts/ci/refresh-frontend-timings.ts` to keep
// `.github/frontend-test-timings.json` fresh for `WeightedShardSequencer` LPT shard balancing.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import type { Reporter, TestModule } from 'vitest/node'

/**
 * RFC-705 T1c: Record complete module execution cost (`prepare + collect + setup + duration`)
 * while intentionally excluding `environmentSetupDuration` so `DOM_ISOLATED_ENV_OVERHEAD_MS`
 * in `weightedShardLogic.ts` is never double-counted after timings refreshes.
 */
export function extractModuleDurationMs(
  diag:
    | {
        readonly duration?: number
        readonly collectDuration?: number
        readonly setupDuration?: number
        readonly prepareDuration?: number
      }
    | null
    | undefined,
): number {
  if (!diag) return 1
  const parts = [diag.duration, diag.collectDuration, diag.setupDuration, diag.prepareDuration]
  let total = 0
  let hasFinite = false
  for (const part of parts) {
    if (typeof part === 'number' && Number.isFinite(part) && part > 0) {
      total += part
      hasFinite = true
    }
  }
  return hasFinite ? Math.max(1, Math.round(total)) : 1
}

export class FrontendTimingReporter implements Reporter {
  private readonly outPath: string
  private readonly repoRoot: string

  constructor(outPath: string, repoRoot: string) {
    this.outPath = resolve(outPath)
    this.repoRoot = resolve(repoRoot)
  }

  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    const files: Record<string, number> = {}
    for (const mod of testModules) {
      if (mod.state() !== 'passed') continue
      const duration = extractModuleDurationMs(mod.diagnostic())
      const rel = relative(this.repoRoot, mod.moduleId).replaceAll('\\', '/')
      if (!rel || rel.startsWith('..')) continue
      files[rel] = duration
    }
    const sorted: Record<string, number> = {}
    for (const key of Object.keys(files).sort((a, b) => a.localeCompare(b))) {
      sorted[key] = files[key]!
    }
    mkdirSync(dirname(this.outPath), { recursive: true })
    const tmp = `${this.outPath}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, `${JSON.stringify({ version: 1, files: sorted }, null, 2)}\n`, 'utf8')
      renameSync(tmp, this.outPath)
    } finally {
      rmSync(tmp, { force: true })
    }
  }
}
