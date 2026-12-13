// RFC-611 / RFC-627 / RFC-635: native discovery has already selected the tier/project.
// Only the complete-file assignment (optional 4-tier LPT dispatch projects via
// AW_E2E_SHARD_TIERS_JSON and optional per-platform worker cap via AW_E2E_WORKERS) changes;
// hooks, retries, timeouts, viewport (1280x800), and file-local order stay intact.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type PlaywrightTestConfig, defineConfig } from '@playwright/test'
import base from './playwright.config'
import {
  exactE2EMatch,
  parseConfiguredE2EWorkers,
  parseE2EDurationTiers,
  parseE2EShardPlan,
  type E2EDurationTier,
  type E2EShardPlan,
} from './scripts/ci/e2e-shards'

export function buildCiPlaywrightConfig(options: {
  baseConfig: PlaywrightTestConfig
  plan: E2EShardPlan
  planPath: string
  repoRoot: string
  workersOverride?: number
  tiers?: readonly E2EDurationTier[]
}): PlaywrightTestConfig {
  const { baseConfig, plan, planPath, repoRoot, workersOverride, tiers } = options
  const existingReporters = baseConfig.reporter
  if (!Array.isArray(existingReporters))
    throw new Error('Expected the base Playwright reporter list')
  if (
    workersOverride !== undefined &&
    plan.expectedWorkers !== undefined &&
    workersOverride !== plan.expectedWorkers
  ) {
    throw new Error(
      `AW_E2E_WORKERS (${workersOverride}) conflicts with plan.expectedWorkers (${plan.expectedWorkers})`,
    )
  }
  const effectiveWorkers = workersOverride ?? plan.expectedWorkers
  const targetProject = plan.project ?? 'chromium'
  const shardFiles = plan.assignments[plan.shard.current - 1]!
  const reporter: NonNullable<PlaywrightTestConfig['reporter']> = [
    ...existingReporters,
    ['./scripts/ci/e2e-timings-reporter.ts', { planPath, repoRoot }],
  ]

  // Strip `projects` and top-level `testMatch` from base BEFORE calling defineConfig:
  // Playwright's defineConfig(base, override) appends unmatched projects instead of replacing.
  const {
    projects: baseProjects,
    testMatch: _ignoredTestMatch,
    ...baseWithoutProjects
  } = baseConfig
  const matchedProject = baseProjects?.find((project) => project.name === targetProject)
  if (baseProjects && baseProjects.length > 0 && !matchedProject) {
    throw new Error(
      `Playwright base config does not define requested project '${targetProject}' (available: ${baseProjects.map((p) => p.name ?? '(unnamed)').join(', ')})`,
    )
  }
  const canonicalUse = matchedProject?.use ?? {}

  if (tiers && tiers.length > 0) {
    const tierFiles = tiers.flatMap((tier) => tier.files).sort((a, b) => a.localeCompare(b))
    const expectedFiles = [...shardFiles].sort((a, b) => a.localeCompare(b))
    if (JSON.stringify(tierFiles) !== JSON.stringify(expectedFiles)) {
      throw new Error(
        'AW_E2E_SHARD_TIERS_JSON files do not match the planned shard assignment exactly',
      )
    }
    return defineConfig(baseWithoutProjects, {
      ...(effectiveWorkers !== undefined ? { workers: effectiveWorkers } : {}),
      projects: tiers.map((tier) => ({
        name: tier.project,
        use: { ...canonicalUse },
        testMatch: tier.files.map((file) => exactE2EMatch(resolve(repoRoot, file))),
      })),
      reporter,
    })
  }

  const testMatch = shardFiles.map((file) => exactE2EMatch(resolve(repoRoot, file)))
  if (matchedProject) {
    return defineConfig(baseWithoutProjects, {
      ...(effectiveWorkers !== undefined ? { workers: effectiveWorkers } : {}),
      projects: [{ ...matchedProject, testMatch }],
      reporter,
    })
  }

  return defineConfig(baseConfig, {
    ...(effectiveWorkers !== undefined ? { workers: effectiveWorkers } : {}),
    testMatch,
    reporter,
  })
}

const planPath = process.env.AW_E2E_SHARD_PLAN
if (!planPath) throw new Error('AW_E2E_SHARD_PLAN must name a native-discovery shard plan')
const plan = parseE2EShardPlan(JSON.parse(readFileSync(planPath, 'utf8')))
// The repository's Playwright loader transpiles configs to CommonJS. Avoid
// import.meta here, which makes Node infer ESM after that transformation.
const repoRoot = __dirname
if (plan.sourceSha && process.env.GITHUB_SHA && plan.sourceSha !== process.env.GITHUB_SHA)
  throw new Error('E2E plan was generated for a different source SHA')
const workersOverride = parseConfiguredE2EWorkers(process.env.AW_E2E_WORKERS)
const tiersPath = process.env.AW_E2E_SHARD_TIERS_JSON
const tiers = tiersPath
  ? parseE2EDurationTiers(JSON.parse(readFileSync(tiersPath, 'utf8')), plan.project ?? 'chromium')
  : undefined

export default buildCiPlaywrightConfig({
  baseConfig: base,
  plan,
  planPath,
  repoRoot,
  workersOverride,
  tiers,
})
