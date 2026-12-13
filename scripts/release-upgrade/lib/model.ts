/** RFC-398: committed, tag-independent contracts shared by L1 and L2 tooling. */
export const PLATFORMS = [
  'linux-x86_64',
  'linux-arm64',
  'macos-arm64',
  'macos-x86_64',
  'windows-x86_64',
] as const
export type Platform = (typeof PLATFORMS)[number]
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Row = Record<string, Json>

export interface SqliteReceipt {
  tag: string
  created_at: number
  hash: string
}
export interface PostgresqlReceipt {
  baselineId: string
  contractDigest: string
  planDigest: string
  sqlFile: string
  sqlSha256: string
}
export interface ReleasedSql {
  provider: 'sqlite' | 'postgresql'
  migration: string
  sha256: string
  file: string
  frozenSha256: string | null
  recognizedAlias: boolean
}
export interface BinarySource {
  kind: 'release-asset' | 'retained-asset'
  release: string
  asset: string
  sha256: string
  digestSource: 'github-metadata' | 'download'
  evidenceLevel: 1 | 2
  provenance?: { runId: number; commit: string; reportedVersion: string }
}
export interface ReleaseCapabilities {
  auth: 'token' | 'session' | 'bootstrap'
  profile: boolean
  /** The profile PATCH accepts `gitName` (v0.18.16+); earlier strict schemas reject unknown keys. */
  profileGitName: boolean
  mcps: boolean
  schedules: boolean
  scheduleEnvelope: boolean
  workgroups: boolean
  memories: boolean
  clarify: boolean
  /** Runs carry an RFC-200 envelope nonce (minted from v0.15.0); RFC-395 refuses pending gates without it. */
  nonce: boolean
  /**
   * Prompts render that nonce (the runner passes it from v0.16.0). v0.15.x mint a nonce but send
   * bare prompts, so the runtime shim must use the legacy transport for them.
   */
  promptNonce: boolean
  agentId: boolean
  skillId: boolean
  workgroupId: boolean
  repoUrl: boolean
  workflowSchema: number
  permission: boolean
  readonly: boolean
  /** The complete sample requires fanout, named port kinds and RFC-200 envelopes. */
  businessWorkflow: boolean
}
export interface ReleaseEntry {
  tag: string
  commit: string
  bunVersion: string
  epoch1: {
    sqlite: SqliteReceipt[]
    postgresql: PostgresqlReceipt[] | null
    /** Fresh databases install the tag's head plan directly under baselineId. */
    postgresqlFresh:
      | Pick<PostgresqlReceipt, 'baselineId' | 'contractDigest' | 'planDigest'>[]
      | null
    postgresqlSource: 'frozen' | 'released-baseline' | null
    /** T3b owns the production baseline bundle at this path. */
    postgresqlBaselinePath: string | null
  } | null
  epoch2: {
    history: string
    version: number
    contractDigest: string
    sqlitePlanDigest: string
    postgresqlPlanDigest: string
  } | null
  releasedSql: ReleasedSql[]
  buildKey: string
  binaries: Partial<Record<Platform, BinarySource>>
  binaryAbsence: string | null
  fallback: { kind: 'tag-build'; evidenceLevel: 4; bunVersion: string }
  runtime: {
    probeVersion: string
    minimum: string | null
    maximumExclusive: string | null
    source: string
    sourceSha256: string
    capabilities: ReleaseCapabilities
  }
  l2: {
    gate: boolean
    nightly: boolean
    shard: string | null
    unsupported?: string
    approval?: { approvedBy: 'user'; approvedAt: string }
  }
}
export interface L2Approval {
  tag: string
  reason: string
  approvedBy: 'user'
  approvedAt: string
}
export interface BuildMapping {
  buildKey: string
  representative: string
  tags: string[]
  providers: ('sqlite' | 'postgresql')[]
}
export interface ReleaseRegistry {
  formatVersion: 1
  repository: string
  releases: ReleaseEntry[]
  l1Builds: BuildMapping[]
  nightlyShards: { id: string; tags: string[] }[]
}

/** Release tags: `v` + semver, published prereleases included (release.yml marks `*-*` tags). */
export const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/

export function compareTags(a: string, b: string): number {
  for (const value of [a, b])
    if (!RELEASE_TAG.test(value)) throw new Error(`Not a release tag: ${value}`)
  return Bun.semver.order(a.slice(1), b.slice(1))
}

/**
 * RFC-398 §7.7: the release gate checks the registry while the candidate tag already exists
 * and its release is still a draft. Only tags strictly below the candidate are evidence;
 * the candidate itself is registered after it is published.
 */
export function selectRegistryTags(tags: readonly string[], candidate?: string): string[] {
  if (candidate !== undefined && !RELEASE_TAG.test(candidate))
    throw new Error(`Not a release tag: ${candidate}`)
  return tags
    .filter((tag) => RELEASE_TAG.test(tag))
    .filter((tag) => candidate === undefined || compareTags(tag, candidate) < 0)
    .sort(compareTags)
}

/** Provenance (tag/asset/path) must not prevent equivalent schemas sharing a build. */
export function buildIdentity(release: Pick<ReleaseEntry, 'epoch1' | 'epoch2' | 'releasedSql'>) {
  return {
    epoch1: release.epoch1 && {
      sqlite: release.epoch1.sqlite,
      postgresql: release.epoch1.postgresql,
      postgresqlFresh: release.epoch1.postgresqlFresh,
    },
    epoch2: release.epoch2,
    releasedSql: release.releasedSql.map(({ provider, migration, sha256 }) => ({
      provider,
      migration,
      sha256,
    })),
  }
}

export function l1Builds(releases: readonly ReleaseEntry[]): BuildMapping[] {
  const builds = new Map<string, BuildMapping>()
  for (const release of releases) {
    let build = builds.get(release.buildKey)
    if (!build) {
      build = {
        buildKey: release.buildKey,
        representative: release.tag,
        tags: [],
        providers:
          release.epoch2 || release.epoch1?.postgresql ? ['sqlite', 'postgresql'] : ['sqlite'],
      }
      builds.set(release.buildKey, build)
    }
    build.tags.push(release.tag)
  }
  return [...builds.values()]
}

export const DEFAULT_NIGHTLY_SHARD_COUNT = 16

function nightlyReleaseWeight(release: ReleaseEntry): number {
  if (release.l2.unsupported) return 1
  if (release.epoch1?.postgresql) return 35
  if (release.epoch2) return 25
  return 10
}

function releaseNeedsPostgresql(release: ReleaseEntry): boolean {
  return !release.l2.unsupported && Boolean(release.epoch1?.postgresql || release.epoch2)
}

/**
 * RFC-700 T1d: Deterministically pack Linux-binary releases into `targetShards` balanced
 * multi-tag nightly shards using 2-stage PG-first LPT over `0..targetShards-1`.
 * Stage 1 distributes PG-capable supported releases evenly across shards (at most ceil(pg/target)
 * per shard); Stage 2 fills SQLite-only and unsupported releases into the least loaded shards.
 */
export function assignNightlyShards(
  releases: readonly ReleaseEntry[],
  targetShards = DEFAULT_NIGHTLY_SHARD_COUNT,
): {
  shardByTag: Map<string, string>
  nightlyShards: { id: string; tags: string[] }[]
} {
  if (!Number.isInteger(targetShards) || targetShards < 1) {
    throw new Error(`Invalid targetShards: ${String(targetShards)}`)
  }
  const linuxReleases = releases.filter((release) => release.binaries['linux-x86_64'] !== undefined)
  const shardByTag = new Map<string, string>()
  if (linuxReleases.length === 0) return { shardByTag, nightlyShards: [] }

  const shardCount = Math.min(targetShards, linuxReleases.length)
  const width = Math.max(2, String(shardCount).length)
  const shards = Array.from({ length: shardCount }, (_, idx) => ({
    id: `linux-${String(idx + 1).padStart(width, '0')}`,
    tags: [] as string[],
    pgLoad: 0,
    totalLoad: 0,
  }))

  const byWeightDesc = (a: ReleaseEntry, b: ReleaseEntry) =>
    nightlyReleaseWeight(b) - nightlyReleaseWeight(a) || compareTags(b.tag, a.tag)
  const pgReleases = linuxReleases.filter(releaseNeedsPostgresql).sort(byWeightDesc)
  const nonPgReleases = linuxReleases
    .filter((release) => !releaseNeedsPostgresql(release))
    .sort(byWeightDesc)

  for (const release of pgReleases) {
    let best = 0
    for (let idx = 1; idx < shards.length; idx++) {
      const cand = shards[idx]!
      const cur = shards[best]!
      if (
        cand.pgLoad < cur.pgLoad ||
        (cand.pgLoad === cur.pgLoad && cand.totalLoad < cur.totalLoad)
      ) {
        best = idx
      }
    }
    const weight = nightlyReleaseWeight(release)
    shards[best]!.tags.push(release.tag)
    shards[best]!.pgLoad += weight
    shards[best]!.totalLoad += weight
    shardByTag.set(release.tag, shards[best]!.id)
  }

  for (const release of nonPgReleases) {
    let best = 0
    for (let idx = 1; idx < shards.length; idx++) {
      const cand = shards[idx]!
      const cur = shards[best]!
      if (cand.totalLoad < cur.totalLoad) best = idx
    }
    const weight = nightlyReleaseWeight(release)
    shards[best]!.tags.push(release.tag)
    shards[best]!.totalLoad += weight
    shardByTag.set(release.tag, shards[best]!.id)
  }

  const nightlyShards = shards
    .filter((shard) => shard.tags.length > 0)
    .map((shard) => ({
      id: shard.id,
      tags: [...shard.tags].sort(compareTags),
    }))
  return { shardByTag, nightlyShards }
}

export function nativePlatform(): Platform {
  const os =
    process.platform === 'darwin'
      ? 'macos'
      : process.platform === 'win32'
        ? 'windows'
        : process.platform
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch
  const platform = `${os}-${arch}`
  if (!(PLATFORMS as readonly string[]).includes(platform))
    throw new Error(`Unsupported host: ${platform}`)
  return platform as Platform
}

export function executableName(platform: Platform): string {
  return `agent-workflow-${platform}${platform.startsWith('windows') ? '.exe' : ''}`
}

/**
 * Where a published tag keeps its OpenCode CLI probe (the version bounds the registry records),
 * tried in this order. A tag matching none of them stops registration until its layout is
 * inspected and added here. RFC-492 appended the runtime-management layout: the runtime driver
 * family moved from `services/runtime/` into runtime-management's infrastructure.
 */
export const OPENCODE_PROBE_SUFFIXES = [
  '/util/opencode.ts',
  '/runtime/opencode/util.ts',
  '/opencodeProbe.ts',
  '/runtime-management/infrastructure/drivers/opencode/util.ts',
] as const

/**
 * The backend HTTP surface: `routes/**` and every module's `inbound/**`. RFC-294 W9-D moves the bindings from
 * `routes/` into their modules' inbound layers (RFC-438 the scheduled tasks, RFC-578 the memories, …), so a release
 * capability that a route file's path used to witness is read from the endpoints this surface registers.
 */
export const HTTP_SURFACE_FILE =
  /^packages\/backend\/src\/(?:routes\/|modules\/[^/]+\/inbound\/).+\.ts$/

/** Whether the HTTP surface registers `endpoint` (its quoted, exact path); the surface is read once, on first use. */
export function httpSurfaceRegisters(
  files: readonly string[],
  text: (path: string) => string,
): (endpoint: string) => boolean {
  let surface: string | undefined
  return (endpoint) => {
    surface ??= files
      .filter((file) => HTTP_SURFACE_FILE.test(file))
      .map(text)
      .join('\n')
    return surface.includes(`'${endpoint}'`)
  }
}

export function opencodeProbePath(files: readonly string[]): string | undefined {
  for (const suffix of OPENCODE_PROBE_SUFFIXES) {
    const path = files.find((file) => file.endsWith(suffix))
    if (path !== undefined) return path
  }
  return undefined
}

/** The production OpenCode driver of each published layout (read for the L2 support judgment). */
export const OPENCODE_DRIVER_PATHS = [
  'packages/backend/src/services/runtime/opencode/driver.ts',
  'packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/driver.ts',
] as const

export function opencodeDriverPath(has: (path: string) => boolean): string | undefined {
  return OPENCODE_DRIVER_PATHS.find((path) => has(path))
}
