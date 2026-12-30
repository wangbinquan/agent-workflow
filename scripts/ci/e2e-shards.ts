// RFC-611: partition Playwright's own discovered tests by complete spec file.
// This module never discovers tests or runs a second test engine.
import { createHash } from 'node:crypto'
import { posix, win32 } from 'node:path'

export type E2EPlatform = 'linux' | 'macos' | 'windows'
export type E2ETier = 'pr-full' | 'os-core' | 'nightly-full'
export type E2EProject = 'chromium' | 'webkit'

/**
 * RFC-629 / RFC-632: single-source authoritative OS-core E2E spec list (23 specs) executed on
 * code pushes on Windows (2 shards, main CI) and macOS (1 shard, `e2e-macos.yml` since RFC-742);
 * neither runs for pure-frontend changes. Linux always executes the complete pr-full suite, and
 * macOS/Windows run the complete pr-full suite daily in `e2e-cross-os-nightly.yml`.
 */
export const OS_CORE_E2E_SPECS = Object.freeze([
  'e2e/main.spec.ts',
  'e2e/system-mocks.spec.ts',
  'e2e/crash-recovery.spec.ts',
  'e2e/crash-recovery-sigterm.spec.ts',
  'e2e/ops-local-recovery.spec.ts',
  'e2e/rfc294-human-gate-restart.spec.ts',
  'e2e/rfc294-human-gate-restart-review.spec.ts',
  'e2e/rfc294-webhook-runtime-failures.spec.ts',
  'e2e/rfc294-webhook-runtime-failures-claude.spec.ts',
  'e2e/webhook-mr-runtime-races.spec.ts',
  'e2e/task-lifecycle-states.spec.ts',
  'e2e/runtime-scenario-matrix.spec.ts',
  'e2e/runtime-scenario-matrix-claude.spec.ts',
  'e2e/commit-push.spec.ts',
  'e2e/commit-push-rejection.spec.ts',
  'e2e/rfc319-worktree-and-commit.spec.ts',
  'e2e/rfc321-code-push-credentials.spec.ts',
  'e2e/repo-group-launch.spec.ts',
  'e2e/repo-governance.spec.ts',
  'e2e/rfc253-script-node.spec.ts',
  'e2e/rfc264-unicode-names.spec.ts',
  'e2e/rfc396-graph-care-repair.spec.ts',
  'e2e/rfc319-canvas-editing-ops.spec.ts',
] as const)

const OS_CORE_E2E_SPEC_SET: ReadonlySet<string> = new Set(OS_CORE_E2E_SPECS)

/**
 * RFC-704 T1d: Shared-fixture spec pairs bundled onto the same shard in multi-shard `os-core`
 * plans so they execute inside one Playwright worker and reuse `sharedCommitTest`.
 */
export const OS_CORE_SHARED_FIXTURE_AFFINITY_GROUPS: readonly (readonly string[])[] = Object.freeze(
  [
    Object.freeze([
      'e2e/commit-push.spec.ts',
      'e2e/commit-push-rejection.spec.ts',
      'e2e/rfc319-worktree-and-commit.spec.ts',
    ] as const),
  ],
)

/**
 * RFC-705 T1d: Bounded shared-fixture spec families bundled onto the same shard in multi-shard
 * `pr-full` / `nightly-full` plans so Playwright workers reuse each specialized shared daemon
 * instead of cold-booting duplicate daemons across shards. Each group stays well below a single
 * shard budget (`rfc396-graph-development.spec.ts` stays standalone to preserve LPT flexibility).
 */
export const FULL_SHARED_FIXTURE_AFFINITY_GROUPS: readonly (readonly string[])[] = Object.freeze([
  Object.freeze([
    'e2e/commit-push.spec.ts',
    'e2e/commit-push-rejection.spec.ts',
    'e2e/rfc319-worktree-and-commit.spec.ts',
  ] as const),
  Object.freeze([
    'e2e/rfc319-workflow-acl-matrix.spec.ts',
    'e2e/rfc319-workflow-list-and-acl.spec.ts',
  ] as const),
  Object.freeze([
    'e2e/workflow-matrix.spec.ts',
    'e2e/workflow-matrix-part2.spec.ts',
    'e2e/workflow-matrix-advanced.spec.ts',
  ] as const),
  Object.freeze([
    'e2e/rfc630-observability.spec.ts',
    'e2e/rfc630-observability-aspects.spec.ts',
    'e2e/rfc633-observability-jobs.spec.ts',
  ] as const),
  Object.freeze([
    'e2e/rfc310-digital-employee-journey.spec.ts',
    'e2e/rfc310-zero-config-onboarding.spec.ts',
    'e2e/rfc319-de-authoring-and-scope.spec.ts',
    'e2e/rfc319-digital-employee-p1.spec.ts',
  ] as const),
  Object.freeze([
    'e2e/rfc372-mindmap.spec.ts',
    'e2e/rfc372-recorded-hierarchy.spec.ts',
    'e2e/rfc490-mindmap-guided-journey.spec.ts',
    'e2e/rfc636-mindmap-workspace-density.spec.ts',
  ] as const),
  Object.freeze([
    'e2e/rfc396-graph-development-diagrams.spec.ts',
    'e2e/rfc396-graph-development-recovery.spec.ts',
    'e2e/rfc748-graph-verification-repair.spec.ts',
  ] as const),
  Object.freeze([
    'e2e/intent-apply-mode.spec.ts',
    'e2e/intent-builder-workflow.spec.ts',
    'e2e/rfc319-intent-access-boundaries.spec.ts',
    'e2e/rfc319-intent-create-and-list.spec.ts',
    'e2e/rfc319-intent-draft-and-commit.spec.ts',
  ] as const),
])

export interface DiscoveredE2ETest {
  id: string
  file: string
  expectedStatus: string
  titlePath?: readonly string[]
}
export interface E2EDurationTier {
  tier: number
  project: string
  files: string[]
}
export const E2E_DURATION_TIER_THRESHOLDS_MS = Object.freeze([55_000, 30_000, 15_000, 0] as const)
export const E2E_TIER_PROJECT_PREFIX = 'chromium-tier-'
export function e2eTierProjectPrefix(project: E2EProject = 'chromium'): string {
  return `${project}-tier-`
}
export function parseE2EProject(value: string): E2EProject {
  if (value === 'chromium' || value === 'webkit') return value
  throw new Error(`Unknown E2E project: ${value}`)
}
export interface E2ETimings {
  version: 1
  defaultMs: number
  platforms: Record<E2EPlatform, Record<string, number>>
}
export interface E2EShardPlan {
  version: 1
  tier: E2ETier
  platform: E2EPlatform
  project?: E2EProject
  expectedWorkers?: number
  sourceSha: string | null
  shard: { current: number; total: number }
  discoveryDigest: string
  tests: DiscoveredE2ETest[]
  assignments: string[][]
  estimatedShardMs: number[]
  unknownFiles: string[]
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a JSON object')
  return value as Record<string, unknown>
}
const text = (value: unknown): string => {
  if (typeof value !== 'string' || !value) throw new Error('Expected a nonempty string')
  return value
}
const array = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error('Expected a JSON array')
  return value
}
const positive = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new Error('Expected a finite positive duration')
  return value
}
export function e2ePlatform(value: string): E2EPlatform {
  if (value === 'Linux' || value === 'linux') return 'linux'
  if (value === 'macOS' || value === 'macos') return 'macos'
  if (value === 'Windows' || value === 'windows') return 'windows'
  throw new Error(`Unknown E2E platform: ${value}`)
}
export function parseE2ETier(value: string): E2ETier {
  if (value === 'pr-full' || value === 'os-core' || value === 'nightly-full') return value
  throw new Error(`Unknown E2E tier: ${value}`)
}
export function filterE2EDiscoveryByTier(
  discovered: DiscoveredE2ETest[],
  tier: E2ETier,
): DiscoveredE2ETest[] {
  const canonical = canonicalTests(discovered)
  if (tier === 'pr-full' || tier === 'nightly-full') return canonical
  const discoveredFiles = new Set(canonical.map((test) => e2eSpecPath(test.file)))
  const missing = OS_CORE_E2E_SPECS.filter((spec) => !discoveredFiles.has(spec))
  if (missing.length > 0) {
    throw new Error(
      `OS-core E2E discovery is missing ${missing.length} required spec(s): ${missing.join(', ')}`,
    )
  }
  return canonicalTests(canonical.filter((test) => OS_CORE_E2E_SPEC_SET.has(test.file)))
}
export function e2eSpecPath(value: string): string {
  const path = value.replaceAll('\\', '/')
  if (
    !path.startsWith('e2e/') ||
    !path.endsWith('.spec.ts') ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new Error(`Not a repository-relative E2E spec: ${value}`)
  return path
}
export function relativeE2ESpec(repoRoot: string, absolute: string): string {
  const paths = /^[A-Za-z]:[\\/]|^\\\\/.test(repoRoot) ? win32 : posix
  return e2eSpecPath(paths.relative(repoRoot, absolute))
}
export function discoveryDigest(tests: DiscoveredE2ETest[]): string {
  return createHash('sha256').update(JSON.stringify(tests)).digest('hex')
}
function canonicalTests(tests: DiscoveredE2ETest[]): DiscoveredE2ETest[] {
  const sorted = [...tests].sort((a, b) => a.file.localeCompare(b.file) || a.id.localeCompare(b.id))
  if (!sorted.length) throw new Error('Playwright discovery is empty')
  if (new Set(sorted.map((test) => test.id)).size !== sorted.length)
    throw new Error('Playwright discovery contains duplicate test identities')
  return sorted
}

export function canonicalE2ETestLookupKey(file: string, titlePath: readonly string[]): string {
  return `${e2eSpecPath(file)}\0${titlePath.join('\0')}`
}

export function partitionShardFilesIntoDurationTiers(
  files: readonly string[],
  timings: E2ETimings,
  platform: E2EPlatform,
  project: E2EProject = 'chromium',
  options?: {
    readonly coalesceSingleProject?: boolean
    readonly fixtureGroups?: readonly (readonly string[])[]
  },
): E2EDurationTier[] {
  const projectPrefix = e2eTierProjectPrefix(project)
  const platformTimings = timings.platforms[platform]
  if (options?.coalesceSingleProject === true) {
    const normalized = files.map((rawFile) => e2eSpecPath(rawFile))
    if (normalized.length === 0) return []
    const durationOf = (file: string): number => platformTimings[file] ?? timings.defaultMs
    const groupByFile = new Map<string, number>()
    const groups = options.fixtureGroups ?? OS_CORE_SHARED_FIXTURE_AFFINITY_GROUPS
    for (let groupIdx = 0; groupIdx < groups.length; groupIdx++) {
      for (const spec of groups[groupIdx]!) {
        groupByFile.set(e2eSpecPath(spec), groupIdx)
      }
    }
    const groupMaxMs = new Map<number, number>()
    for (const file of normalized) {
      const groupIdx = groupByFile.get(file)
      if (groupIdx !== undefined) {
        groupMaxMs.set(groupIdx, Math.max(groupMaxMs.get(groupIdx) ?? 0, durationOf(file)))
      }
    }
    const ordered = [...normalized].sort((a, b) => {
      const ga = groupByFile.get(a)
      const gb = groupByFile.get(b)
      const ka = ga !== undefined ? groupMaxMs.get(ga)! : durationOf(a)
      const kb = gb !== undefined ? groupMaxMs.get(gb)! : durationOf(b)
      if (kb !== ka) return kb - ka
      if (ga !== gb) {
        if (ga !== undefined && gb !== undefined) return ga - gb
        return a.localeCompare(b)
      }
      return durationOf(b) - durationOf(a) || a.localeCompare(b)
    })
    return [
      {
        tier: 0,
        project: `${projectPrefix}0`,
        files: ordered,
      },
    ]
  }
  const tierForDuration = (durationMs: number): number => {
    let tierIndex = E2E_DURATION_TIER_THRESHOLDS_MS.length - 1
    for (let i = 0; i < E2E_DURATION_TIER_THRESHOLDS_MS.length; i++) {
      if (durationMs >= E2E_DURATION_TIER_THRESHOLDS_MS[i]!) {
        tierIndex = i
        break
      }
    }
    return tierIndex
  }
  // RFC-705 T1d: When intra-shard shared-fixture groups are supplied by `plan-e2e-shards.ts`,
  // place every member of a shared-fixture family (with >= 2 files on this shard) into the
  // earliest duration tier of its members so Playwright never splits a shared daemon across
  // `chromium-tier-1/2/3`. Default calls without `fixtureGroups` remain strictly unchanged.
  const normalizedFiles = files.map((rawFile) => e2eSpecPath(rawFile))
  const fileSet = new Set(normalizedFiles)
  const pinnedTierByFile = new Map<string, number>()
  if (options?.fixtureGroups && options.fixtureGroups.length > 0) {
    for (const rawGroup of options.fixtureGroups) {
      const present = [...new Set(rawGroup.map((spec) => e2eSpecPath(spec)))].filter((spec) =>
        fileSet.has(spec),
      )
      if (present.length < 2) continue
      let earliestTier = E2E_DURATION_TIER_THRESHOLDS_MS.length - 1
      for (const spec of present) {
        const tierIdx = tierForDuration(platformTimings[spec] ?? timings.defaultMs)
        if (tierIdx < earliestTier) earliestTier = tierIdx
      }
      for (const spec of present) {
        if (!pinnedTierByFile.has(spec)) pinnedTierByFile.set(spec, earliestTier)
      }
    }
  }
  const buckets: string[][] = E2E_DURATION_TIER_THRESHOLDS_MS.map(() => [])
  for (const file of normalizedFiles) {
    const durationMs = platformTimings[file] ?? timings.defaultMs
    const tierIndex = pinnedTierByFile.get(file) ?? tierForDuration(durationMs)
    buckets[tierIndex]!.push(file)
  }
  const result: E2EDurationTier[] = []
  for (let tier = 0; tier < buckets.length; tier++) {
    const tierFiles = [...buckets[tier]!].sort((a, b) => a.localeCompare(b))
    if (tierFiles.length > 0) {
      result.push({
        tier,
        project: `${projectPrefix}${tier}`,
        files: tierFiles,
      })
    }
  }
  return result
}

export function parseE2EDurationTiers(
  value: unknown,
  expectedProject: E2EProject = 'chromium',
): E2EDurationTier[] {
  const projectPrefix = e2eTierProjectPrefix(expectedProject)
  const items = array(value)
  if (items.length === 0) throw new Error('Expected at least one E2E duration tier')
  const seenProjects = new Set<string>()
  const seenFiles = new Set<string>()
  return items.map((entry) => {
    const row = object(entry)
    const tier = row.tier
    if (typeof tier !== 'number' || !Number.isInteger(tier) || tier < 0 || tier > 3)
      throw new Error(`Invalid E2E duration tier index: ${String(tier)}`)
    const project = text(row.project)
    if (project !== `${projectPrefix}${tier}` || seenProjects.has(project))
      throw new Error(`Invalid or duplicate E2E duration tier project: ${project}`)
    seenProjects.add(project)
    const files = array(row.files).map((file) => {
      const normalized = e2eSpecPath(text(file))
      if (seenFiles.has(normalized))
        throw new Error(`Duplicate E2E spec across duration tiers: ${normalized}`)
      seenFiles.add(normalized)
      return normalized
    })
    if (files.length === 0) throw new Error(`Empty E2E duration tier: ${project}`)
    return { tier, project, files }
  })
}

/** JSON comes from `playwright test --list --reporter=json`, with the same grep as execution. */
export function parseE2EDiscovery(
  value: unknown,
  repoRoot: string,
  expectedProject: E2EProject = 'chromium',
): DiscoveredE2ETest[] {
  const report = object(value)
  if (array(report.errors).length) throw new Error('Playwright discovery reported errors')
  const config = object(report.config)
  if (config.shard) throw new Error('Discovery must not use native sharding')
  const paths = /^[A-Za-z]:[\\/]|^\\\\/.test(repoRoot) ? win32 : posix
  const reportRoot = text(config.rootDir)
  if (!paths.isAbsolute(reportRoot)) throw new Error('Playwright rootDir must be absolute')
  const tests: DiscoveredE2ETest[] = []
  const visit = (value: unknown, describeTitles: readonly string[], isFileSuite: boolean) => {
    const suite = object(value)
    const nextDescribeTitles =
      !isFileSuite && typeof suite.title === 'string' && suite.title.length > 0
        ? [...describeTitles, suite.title]
        : describeTitles
    for (const value of array(suite.specs)) {
      const spec = object(value)
      const entries = array(spec.tests)
      if (entries.length !== 1 || object(entries[0]).projectName !== expectedProject)
        throw new Error(`The main CI discovery must contain ${expectedProject} only, exactly once`)
      const test = object(entries[0])
      if (array(test.results).length)
        throw new Error('Expected discovery, not an executed test report')
      const entry: DiscoveredE2ETest = {
        id: text(spec.id),
        file: relativeE2ESpec(repoRoot, paths.resolve(reportRoot, text(spec.file))),
        expectedStatus: text(test.expectedStatus),
      }
      if (typeof spec.title === 'string') {
        entry.titlePath = [...nextDescribeTitles, spec.title]
      }
      tests.push(entry)
    }
    for (const child of array(suite.suites ?? [])) visit(child, nextDescribeTitles, false)
  }
  for (const suite of array(report.suites)) visit(suite, [], true)
  return canonicalTests(tests)
}

export function parseE2ETimings(value: unknown): E2ETimings {
  const data = object(value)
  if (data.version !== 1) throw new Error('Unsupported E2E timings version')
  const sources = object(data.platforms)
  const platforms = {} as E2ETimings['platforms']
  for (const platform of ['linux', 'macos', 'windows'] as const) {
    platforms[platform] = Object.fromEntries(
      Object.entries(object(sources[platform])).map(([file, ms]) => [
        e2eSpecPath(file),
        positive(ms),
      ]),
    )
  }
  return { version: 1, defaultMs: positive(data.defaultMs), platforms }
}

export function planE2EShards(
  discovered: DiscoveredE2ETest[],
  timings: E2ETimings,
  platform: E2EPlatform,
  current: number,
  total: number,
  sourceSha: string | null = null,
  tier: E2ETier = 'pr-full',
  options?: { readonly project?: E2EProject; readonly expectedWorkers?: number },
): E2EShardPlan {
  if (
    !Number.isInteger(total) ||
    total < 1 ||
    !Number.isInteger(current) ||
    current < 1 ||
    current > total
  )
    throw new Error('Invalid E2E shard N/M')
  parseE2ETier(tier)
  const project = options?.project !== undefined ? parseE2EProject(options.project) : undefined
  const expectedWorkers = options?.expectedWorkers
  if (
    expectedWorkers !== undefined &&
    (!Number.isInteger(expectedWorkers) || expectedWorkers < 1 || expectedWorkers > 8)
  ) {
    throw new Error(`Invalid E2E expectedWorkers '${String(expectedWorkers)}': expected 1..8`)
  }
  const tests = canonicalTests(discovered)
  const files = [...new Set(tests.map((test) => e2eSpecPath(test.file)))]
  if (files.length < total) throw new Error('More E2E shards than discovered files')
  const unknownFiles: string[] = []
  const weightedByFile = new Map<string, number>()
  for (const file of files) {
    // A fully skipped spec still belongs to exactly one shard; it has no worker workload.
    const skipped = tests
      .filter((test) => test.file === file)
      .every((test) => test.expectedStatus === 'skipped')
    const known = timings.platforms[platform][file]
    if (known === undefined && !skipped) unknownFiles.push(file)
    weightedByFile.set(file, skipped ? 1 : (known ?? timings.defaultMs))
  }
  const units: Array<{ files: string[]; ms: number; key: string }> = []
  const bundledFiles = new Set<string>()
  const affinityGroups =
    total > 1
      ? tier === 'os-core'
        ? OS_CORE_SHARED_FIXTURE_AFFINITY_GROUPS
        : tier === 'pr-full' || tier === 'nightly-full'
          ? FULL_SHARED_FIXTURE_AFFINITY_GROUPS
          : []
      : []
  for (const group of affinityGroups) {
    const present = group.filter((file) => weightedByFile.has(file) && !bundledFiles.has(file))
    if (present.length >= 2) {
      const remainingIfBundled =
        files.length - (bundledFiles.size + present.length) + units.length + 1
      if (remainingIfBundled >= total) {
        const sortedGroup = [...present].sort((a, b) => a.localeCompare(b))
        const ms = sortedGroup.reduce((sum, file) => sum + weightedByFile.get(file)!, 0)
        units.push({ files: sortedGroup, ms, key: sortedGroup[0]! })
        for (const file of sortedGroup) bundledFiles.add(file)
      }
    }
  }
  for (const file of files) {
    if (bundledFiles.has(file)) continue
    units.push({ files: [file], ms: weightedByFile.get(file)!, key: file })
  }
  units.sort((a, b) => b.ms - a.ms || a.key.localeCompare(b.key))
  const assignments: string[][] = Array.from({ length: total }, () => [])
  const estimatedShardMs = Array.from({ length: total }, () => 0)
  for (const { files: unitFiles, ms } of units) {
    let index = 0
    for (let candidate = 1; candidate < total; candidate++)
      if (estimatedShardMs[candidate]! < estimatedShardMs[index]!) index = candidate
    assignments[index]!.push(...unitFiles)
    estimatedShardMs[index]! += ms
  }
  for (const files of assignments) files.sort()
  return {
    version: 1,
    tier,
    platform,
    ...(project !== undefined ? { project } : {}),
    ...(expectedWorkers !== undefined ? { expectedWorkers } : {}),
    sourceSha,
    shard: { current, total },
    discoveryDigest: discoveryDigest(tests),
    tests,
    assignments,
    estimatedShardMs,
    unknownFiles: unknownFiles.sort(),
  }
}

export function parseE2EShardPlan(value: unknown): E2EShardPlan {
  const data = object(value)
  if (data.version !== 1) throw new Error('Unsupported E2E shard plan version')
  const tier: E2ETier = data.tier === undefined ? 'pr-full' : parseE2ETier(text(data.tier))
  const project: E2EProject | undefined =
    data.project === undefined ? undefined : parseE2EProject(text(data.project))
  let expectedWorkers: number | undefined
  if (data.expectedWorkers !== undefined) {
    const parsedWorkers = positive(data.expectedWorkers)
    if (!Number.isInteger(parsedWorkers) || parsedWorkers < 1 || parsedWorkers > 8) {
      throw new Error(
        `Invalid E2E expectedWorkers '${String(data.expectedWorkers)}': expected 1..8`,
      )
    }
    expectedWorkers = parsedWorkers
  }
  const shard = object(data.shard)
  const current = positive(shard.current)
  const total = positive(shard.total)
  if (!Number.isInteger(current) || !Number.isInteger(total) || current > total)
    throw new Error('Invalid E2E shard N/M')
  const tests = canonicalTests(
    array(data.tests).map((value) => {
      const test = object(value)
      const parsed: DiscoveredE2ETest = {
        id: text(test.id),
        file: e2eSpecPath(text(test.file)),
        expectedStatus: text(test.expectedStatus),
      }
      if (test.titlePath !== undefined) {
        parsed.titlePath = array(test.titlePath).map((segment) => {
          if (typeof segment !== 'string')
            throw new Error('Expected E2E titlePath segments to be strings')
          return segment
        })
      }
      return parsed
    }),
  )
  if (data.discoveryDigest !== discoveryDigest(tests))
    throw new Error('E2E discovery digest mismatch')
  const assignments = array(data.assignments).map((files) =>
    array(files).map((file) => e2eSpecPath(text(file))),
  )
  const assigned = assignments.flat()
  const discoveredFiles = [...new Set(tests.map((test) => test.file))].sort()
  if (
    assignments.length !== total ||
    assignments.some((files) => files.length === 0) ||
    assigned.length !== new Set(assigned).size ||
    JSON.stringify([...assigned].sort()) !== JSON.stringify(discoveredFiles)
  )
    throw new Error('E2E assignments must be a complete, disjoint partition of discovered files')
  const estimatedShardMs = array(data.estimatedShardMs).map(positive)
  if (estimatedShardMs.length !== total) throw new Error('E2E shard duration count mismatch')
  const unknownFiles = array(data.unknownFiles).map((file) => e2eSpecPath(text(file)))
  if (unknownFiles.some((file) => !discoveredFiles.includes(file)))
    throw new Error('Unknown timing path is outside discovery')
  return {
    version: 1,
    tier,
    platform: e2ePlatform(text(data.platform)),
    ...(project !== undefined ? { project } : {}),
    ...(expectedWorkers !== undefined ? { expectedWorkers } : {}),
    sourceSha: data.sourceSha === null ? null : text(data.sourceSha),
    shard: { current, total },
    discoveryDigest: discoveryDigest(tests),
    tests,
    assignments,
    estimatedShardMs,
    unknownFiles,
  }
}

export function selectedE2ETests(plan: E2EShardPlan): DiscoveredE2ETest[] {
  const files = new Set(plan.assignments[plan.shard.current - 1])
  return plan.tests.filter((test) => files.has(test.file))
}
export function assertE2ESelection(plan: E2EShardPlan, actualIds: string[]): void {
  const expected = selectedE2ETests(plan)
    .map((test) => test.id)
    .sort()
  if (JSON.stringify([...actualIds].sort()) !== JSON.stringify(expected))
    throw new Error(
      'Actual Playwright tests differ from the planned shard; refusing incomplete or duplicated coverage',
    )
}
export const EXPECTED_E2E_WORKERS: Readonly<Record<E2EPlatform, number>> = Object.freeze({
  linux: 4,
  macos: 3,
  windows: 4,
})

export function parseConfiguredE2EWorkers(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined
  if (!/^[1-8]$/.test(raw))
    throw new Error(`Invalid AW_E2E_WORKERS '${raw}': expected an integer from 1 to 8`)
  return Number(raw)
}

export function assertE2ERuntimeSelection(
  plan: E2EShardPlan,
  actualIds: string[],
  config: { shard: unknown; workers: number; fullyParallel: boolean },
): void {
  if (config.shard) throw new Error('Do not combine a duration plan with native --shard')
  const expectedWorkers = plan.expectedWorkers ?? EXPECTED_E2E_WORKERS[plan.platform]
  if (config.workers !== expectedWorkers || config.fullyParallel)
    throw new Error(
      `The main E2E plan for ${plan.platform} requires ${expectedWorkers} workers and file-local sequential execution`,
    )
  assertE2ESelection(plan, actualIds)
}
/** Regex matching avoids glob metacharacters in otherwise legitimate filenames. */
export function exactE2EMatch(absolutePath: string): RegExp {
  return new RegExp(
    `^${absolutePath
      .split(/[\\/]/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[\\\\/]')}$`,
  )
}
