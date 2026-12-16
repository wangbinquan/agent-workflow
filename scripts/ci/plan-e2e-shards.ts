import { capabilityScope, checkFullDiscovery } from './e2e-capability-evidence'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  e2ePlatform,
  filterE2EDiscoveryByTier,
  parseConfiguredE2EWorkers,
  parseE2EDiscovery,
  parseE2EProject,
  parseE2ETier,
  parseE2ETimings,
  partitionShardFilesIntoDurationTiers,
  planE2EShards,
} from './e2e-shards'

const SHARED_FIXTURE_IMPORT_RE = /from\s+['"]\.{1,2}\/(shared-[a-z0-9-]+-fixture)['"]/

/**
 * RFC-705 T1d: Discover intra-shard shared-fixture families (`./shared-*-fixture`) so every
 * spec sharing a worker-scoped daemon on a shard is placed in the same Playwright tier project.
 */
export function discoverSharedFixtureGroups(
  rootDir: string,
  shardFiles: readonly string[],
): string[][] {
  const byFixture = new Map<string, string[]>()
  for (const relFile of shardFiles) {
    const abs = resolve(rootDir, relFile)
    if (!existsSync(abs)) continue
    const source = readFileSync(abs, 'utf8')
    const match = SHARED_FIXTURE_IMPORT_RE.exec(source)
    if (!match) continue
    const fixture = match[1]!
    const members = byFixture.get(fixture) ?? []
    members.push(relFile)
    byFixture.set(fixture, members)
  }
  return [...byFixture.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, members]) => members.sort((a, b) => a.localeCompare(b)))
    .filter((members) => members.length >= 2)
}

if (import.meta.main) {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
  const options = new Map<string, string>()
  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!
    const equals = argument.indexOf('=')
    const key = equals < 0 ? argument : argument.slice(0, equals)
    const value = equals < 0 ? args[++index] : argument.slice(equals + 1)
    if (
      ![
        '--report',
        '--platform',
        '--shard',
        '--output',
        '--timings',
        '--tier',
        '--tiers-out',
        '--project',
        '--workers',
      ].includes(key) ||
      !value ||
      options.has(key)
    )
      throw new Error(
        'Usage: plan-e2e-shards.ts --report FILE --platform Linux|macOS|Windows --shard N/M --output FILE [--timings FILE] [--tier pr-full|os-core|nightly-full] [--project chromium|webkit] [--workers 1..8] [--tiers-out FILE]',
      )
    options.set(key, value)
  }
  const required = (name: string) => {
    const value = options.get(name)
    if (!value) throw new Error(`Missing ${name}`)
    return value
  }
  const shard = /^(\d+)\/(\d+)$/.exec(required('--shard'))
  if (!shard) throw new Error('Shard must be N/M')
  const tier = parseE2ETier(options.get('--tier') ?? 'pr-full')
  const rawProject = options.get('--project')
  const project = rawProject !== undefined ? parseE2EProject(rawProject) : undefined
  const expectedWorkers = parseConfiguredE2EWorkers(options.get('--workers'))
  const discovered = parseE2EDiscovery(
    JSON.parse(readFileSync(required('--report'), 'utf8')),
    repoRoot,
    project ?? 'chromium',
  )
  const scope = capabilityScope(process.env.AW_E2E_CAPABILITY_TIER, {
    platform: e2ePlatform(required('--platform')),
    tier,
    project: project ?? 'chromium',
  })
  if (scope) checkFullDiscovery(repoRoot, scope, discovered)
  const tests = filterE2EDiscoveryByTier(discovered, tier)
  const timings = parseE2ETimings(
    JSON.parse(
      readFileSync(
        options.get('--timings') ?? resolve(repoRoot, '.github/e2e-test-timings.json'),
        'utf8',
      ),
    ),
  )
  const plan = planE2EShards(
    tests,
    timings,
    e2ePlatform(required('--platform')),
    Number(shard[1]),
    Number(shard[2]),
    process.env.GITHUB_SHA ?? null,
    tier,
    project !== undefined || expectedWorkers !== undefined
      ? {
          ...(project !== undefined ? { project } : {}),
          ...(expectedWorkers !== undefined ? { expectedWorkers } : {}),
        }
      : undefined,
  )
  writeFileSync(required('--output'), `${JSON.stringify(plan, null, 2)}\n`)
  const tiersOut = options.get('--tiers-out')
  if (tiersOut) {
    const shardFiles = plan.assignments[plan.shard.current - 1]!
    const fixtureGroups = discoverSharedFixtureGroups(repoRoot, shardFiles)
    const tiers = partitionShardFilesIntoDurationTiers(
      shardFiles,
      timings,
      plan.platform,
      plan.project ?? 'chromium',
      {
        coalesceSingleProject: tier === 'os-core',
        ...(fixtureGroups.length > 0 ? { fixtureGroups } : {}),
      },
    )
    writeFileSync(tiersOut, `${JSON.stringify(tiers, null, 2)}\n`)
  }
  console.log(
    `E2E ${plan.platform} [${plan.tier}${plan.project ? `:${plan.project}` : ''}] ${plan.shard.current}/${plan.shard.total}: ${plan.assignments[plan.shard.current - 1]!.length}/${new Set(tests.map((test) => test.file)).size} files; discovery ${plan.discoveryDigest}; ${plan.unknownFiles.length} unmeasured files use ${timings.defaultMs}ms`,
  )
}
