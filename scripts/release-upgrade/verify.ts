#!/usr/bin/env bun
/** RFC-398 §7.7. Run only after development: real old and candidate binaries. */
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  candidateBinary,
  resolveBinary,
  resolveDefaultReleaseUpgradeCacheDir,
  resolveRuntimeShim,
} from './lib/binaries'
import type { BinaryEvidence, ResolveBinaryOptions } from './lib/binaries'
import {
  captureProjections,
  continueMigratedTasks,
  id,
  ReleaseClient,
  runNewTask,
} from './lib/client'
import { daemonEnvironment, DaemonStartError, oldCli, startOldDaemon } from './lib/daemon'
import type { DaemonOptions, OldDaemon } from './lib/daemon'
import { changedFiles, homeState } from './lib/home-state'
import type { HomeState } from './lib/home-state'
import { canonical, command, readRegistry, REPO_ROOT, sha256, writeJson } from './lib/io'
import { belowFloor, compareTags, nativePlatform } from './lib/model'
import type { Json, ReleaseEntry, ReleaseRegistry, Row } from './lib/model'
import {
  inspectPostgresqlRole,
  provisionPostgresqlFixture,
  readPostgresqlSchemaVersion,
  withSchemaHistoryStop,
} from './lib/postgresql'
import type { PostgresqlFixture } from './lib/postgresql'
import { recordDataset, recordingSqlitePath } from './record'
import { goesThroughOthers, prepareScenario, VARIANTS } from './scenario'
import {
  backupBelowFloor,
  installationBelowFloor,
  UPGRADE_FLOOR,
} from '../../packages/backend/src/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { migrateWorkflowDefinitionToLatest } from '../../packages/shared/src/workflowMigration'
import { WORKFLOW_SCHEMA_VERSION } from '../../packages/shared/src/schemas/workflow'
import type { PreparedScenario, ScenarioVariant } from './scenario'

/** The candidate's answer to a home from before the floor. */
export const REFUSAL = installationBelowFloor(UPGRADE_FLOOR, { restorePending: false })

export function assertExpectedStartupFailure(
  error: unknown,
  oldHomeSeeded: boolean,
  sentence: string,
): asserts error is DaemonStartError {
  if (
    !oldHomeSeeded ||
    !(error instanceof DaemonStartError) ||
    !error.started ||
    error.timedOut ||
    error.exitCode === null ||
    error.exitCode === 0 ||
    !error.output.includes(sentence)
  )
    throw new Error(
      `Not a valid seeded candidate startup failure: ${error instanceof Error ? error.message : String(error)}`,
    )
}

/**
 * RFC-749: proves that a case can fail. An older home is run as if the candidate still upgraded it,
 * so the ordinary case has to end with the refusal, and with nothing else.
 */
export function judgeNegativeControl(result: VerificationResult): VerificationResult {
  if (result.status === 'skipped') return result
  if (
    result.status === 'failed' &&
    result.oldHomeSeeded &&
    result.candidateStarted &&
    result.reason?.includes(REFUSAL)
  )
    return { ...result, status: 'expected-failure', signature: REFUSAL }
  return {
    ...result,
    status: 'failed',
    reason: `The negative control did not end with the refusal (${result.status}): ${result.reason ?? 'no reason'}`,
  }
}

export interface VerificationResult {
  tag: string
  variant: ScenarioVariant
  status: 'passed' | 'failed' | 'skipped' | 'expected-failure'
  reason?: string
  oldHomeSeeded: boolean
  candidateStarted: boolean
  assertions: string[]
  home?: string
  /** `old-backup`: the other home of the case, which its release backed up. */
  madeIn?: string
  oldBinaries?: BinaryEvidence[]
  sourceShutdowns?: PreparedScenario['manifest']['shutdowns']
  candidateLog?: string
  exitCode?: number | null
  signature?: string
  unavailable?: { feature: string; reason: string }[]
  durationMs: number
}

/** Additional candidate API fields are allowed. Every source field and array
 * member must still exist with the same value; no data-loss mismatch is skipped. */
export function assertProjectionEqual(expected: Json, actual: Json, path = '$'): void {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length)
      throw new Error(`${path}: projection array cardinality changed`)
    // Collection ordering is not a persistence contract. Match by stable IDs
    // when available; nested ordered arrays (ports, answers) retain their order.
    const identity = (value: Json): string | undefined => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
      const key = value.id ?? value.nodeRunId
      if (typeof key !== 'string') return undefined
      // An output has no ID of its own, and one node run may have several, one for each port.
      return value.id === undefined && typeof value.port === 'string' ? `${key}/${value.port}` : key
    }
    for (const [index, item] of expected.entries()) {
      const key = identity(item)
      const matches =
        key === undefined ? [actual[index]!] : actual.filter((row) => identity(row) === key)
      if (matches.length !== 1) throw new Error(`${path}: missing or duplicate identity ${key}`)
      assertProjectionEqual(item, matches[0]!, `${path}[${key ?? index}]`)
    }
  } else if (expected !== null && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual))
      throw new Error(`${path}: projection object is missing`)
    for (const [key, value] of Object.entries(expected)) {
      if (!(key in actual)) throw new Error(`${path}.${key}: source field is missing`)
      assertProjectionEqual(value, actual[key]!, `${path}.${key}`)
    }
  } else if (expected !== actual) {
    throw new Error(`${path}: expected ${canonical(expected)}, received ${canonical(actual)}`)
  }
}

/**
 * Documented epoch-2 representation changes that keep the value but move it. Each one is proved
 * against the candidate's own API before the source field is replaced by its new form; anything
 * that cannot be proved stays in `expected` and fails as data loss.
 *
 * - Schedules: RFC-395 `integration/scheduled-payload` stores a launch repository as
 *   `cachedRepoId` (StartTask accepts `repoUrl` xor `cachedRepoId`); the URL lives on the
 *   cached-repository row, whose wire form is `urlRedacted`.
 * - Workflows: an older `$schema_version` is compared after the published, pure format
 *   migration (`migrateWorkflowDefinitionToLatest`, packages/shared/src/workflowMigration.ts);
 *   the candidate must return exactly the migrated definition.
 */
export function applyDocumentedConversions(
  expected: Record<string, Json>,
  actual: Record<string, Json>,
  cachedRepos: readonly Row[],
): { collections: Record<string, Json>; proofs: string[] } {
  const proofs: string[] = []
  const collections = structuredClone(expected)
  if (Array.isArray(collections.workflows))
    for (const workflow of collections.workflows as Row[]) {
      const definition = workflow.definition as Row | null | undefined
      const version = definition?.$schema_version
      if (typeof version !== 'number' || version >= WORKFLOW_SCHEMA_VERSION) continue
      workflow.definition = migrateWorkflowDefinitionToLatest(
        definition as unknown as Parameters<typeof migrateWorkflowDefinitionToLatest>[0],
      ) as unknown as Json
      proofs.push(
        `workflow-definition-format:${String(workflow.id)}:v${version}->v${WORKFLOW_SCHEMA_VERSION}`,
      )
    }
  const schedules = collections.schedules
  const candidate = Array.isArray(actual.schedules) ? (actual.schedules as Row[]) : []
  if (Array.isArray(schedules))
    for (const schedule of schedules as Row[]) {
      const payload = schedule.launchPayload as Row | null | undefined
      if (!payload || typeof payload.repoUrl !== 'string') continue
      const converted = candidate.find((row) => row.id === schedule.id)?.launchPayload as
        | Row
        | null
        | undefined
      if (!converted || 'repoUrl' in converted || typeof converted.cachedRepoId !== 'string')
        continue
      const repo = cachedRepos.find((row) => row.id === converted.cachedRepoId)
      if (!repo || repo.urlRedacted !== payload.repoUrl)
        throw new Error(
          `$.schedules[${String(schedule.id)}].launchPayload.cachedRepoId does not resolve to ${payload.repoUrl}`,
        )
      const { repoUrl: _repoUrl, ...rest } = payload
      schedule.launchPayload = { ...rest, cachedRepoId: converted.cachedRepoId }
      proofs.push(`schedule-repo-url-as-cached-repo:${String(schedule.id)}`)
    }
  return { collections, proofs }
}

export function selectReleases(
  registry: ReleaseRegistry,
  selection: string,
  tags?: string,
  shard?: string,
): ReleaseEntry[] {
  let selected: string[]
  if (tags) selected = tags.split(',')
  else if (selection === 'gate')
    selected = registry.releases.filter((r) => r.l2.gate).map((r) => r.tag)
  else if (selection === 'nightly') {
    const shards = shard
      ? registry.nightlyShards.filter((s) => s.id === shard)
      : registry.nightlyShards
    if (!shards.length) throw new Error(`Unknown or empty nightly shard: ${shard}`)
    selected = shards.flatMap((s) => s.tags)
  } else throw new Error(`Unknown selection: ${selection}`)
  if (!selected.length) throw new Error('Empty release selection')
  return [...new Set(selected)].map((tag) => {
    const release = registry.releases.find((r) => r.tag === tag)
    if (!release) throw new Error(`Unregistered old release: ${tag}`)
    return release
  })
}

/**
 * What a release is tried with. From the floor on: that its homes come up. Below it: that they are
 * refused as they are, and that the way the refusal names works. The nightly also takes that way on
 * PostgreSQL and from a backup. Only Linux has a PostgreSQL server.
 */
export function plannedVariants(
  release: Pick<ReleaseEntry, 'tag'>,
  where: { readonly nightly: boolean; readonly linux: boolean },
): ScenarioVariant[] {
  if (belowFloor(release))
    return where.nightly
      ? ['sqlite', 'postgresql', 'chain', 'postgresql-chain', 'old-backup']
      : ['sqlite', 'chain']
  return where.linux
    ? ['sqlite', 'sqlite-no-sidecar', 'postgresql', 'postgresql-restricted-role', 'chain']
    : ['sqlite', 'sqlite-no-sidecar']
}

/**
 * Who serves a home before the candidate does. An older one goes through the release the refusal
 * names, whatever is released later; any other through the latest there is.
 */
export function intermediatesFor(
  registry: ReleaseRegistry,
  release: ReleaseEntry,
  variant: ScenarioVariant,
  chainTag?: string,
): ReleaseEntry[] {
  if (!goesThroughOthers(variant)) return []
  const latest = registry.releases
    .filter((entry) => Object.keys(entry.binaries).length > 0 && !entry.l2.unsupported)
    .sort((a, b) => compareTags(a.tag, b.tag))
    .at(-1)?.tag
  const tag = chainTag ?? (belowFloor(release) ? UPGRADE_FLOOR.through : latest)
  const intermediate = registry.releases.find((entry) => entry.tag === tag)
  if (!intermediate) throw new Error(`Unregistered intermediate release: ${tag}`)
  return compareTags(intermediate.tag, release.tag) > 0 ? [intermediate] : []
}

/** The candidate speaks today's API; source capability flags never drive it. */
function candidateProtocol(registry: ReleaseRegistry, binary: BinaryEvidence): ReleaseEntry {
  const latest = [...registry.releases].sort((a, b) => compareTags(a.tag, b.tag)).at(-1)
  if (!latest?.epoch2) throw new Error('Candidate protocol requires an epoch-2 registry entry')
  return {
    ...latest,
    tag: binary.tag,
    commit: binary.commit,
    l2: { gate: false, nightly: false, shard: null },
  }
}

/**
 * RFC-716 (design gate S5) — the newest pre-migration copy the CANDIDATE published while it upgraded this home: its
 * receipt (`<name>.tar.gz.receipt.json`) is RFC-716's and dates from this case's candidate run (a chain's older
 * binaries leave copies without receipts, or older ones). Null when the case had no pending schema upgrade or the copy
 * is a forensic one.
 */
export function candidatePreMigrationCopy(home: string, since: number): string | null {
  const backups = join(home, 'backups')
  if (!existsSync(backups)) return null
  const copies = readdirSync(backups)
    .filter((name) => name.endsWith('.tar.gz.receipt.json'))
    .flatMap((name) => {
      try {
        const receipt = JSON.parse(readFileSync(join(backups, name), 'utf8')) as {
          kind?: unknown
          fileName?: unknown
          createdAt?: unknown
          sourceIntegrity?: unknown
        }
        return receipt.kind === 'pre-migration' &&
          receipt.sourceIntegrity !== 'failed' &&
          typeof receipt.fileName === 'string' &&
          `${receipt.fileName}.receipt.json` === name &&
          typeof receipt.createdAt === 'number' &&
          receipt.createdAt >= since &&
          existsSync(join(backups, receipt.fileName))
          ? [{ path: join(backups, receipt.fileName), createdAt: receipt.createdAt }]
          : []
      } catch {
        return []
      }
    })
    .sort((a, b) => b.createdAt - a.createdAt)
  return copies[0]?.path ?? null
}

async function assertHealth(client: ReleaseClient, scenario: PreparedScenario): Promise<void> {
  const health = (await client.request('/health')) as Row
  if (health.ok !== true) throw new Error('Health is not ok')
  if (!scenario.manifest.postgresql) return
  const pointer = JSON.parse(
    readFileSync(join(client.daemon.home, 'database-generation.json'), 'utf8'),
  ) as {
    payload: { database: { kind: string; profileRef: string } }
  }
  const location = pointer.payload.database
  if (location.kind !== 'postgresql-target')
    throw new Error('PostgreSQL scenario switched providers')
  const match = /^env:([^/]+)(?:\/(.+))?$/.exec(location.profileRef)
  if (!match || !scenario.env[match[1]!]) throw new Error('PostgreSQL pointer is not resolvable')
  const url = new URL(scenario.env[match[1]!]!)
  if (match[2]) url.pathname = `/${match[2]}`
  const actual = await inspectPostgresqlRole(url.toString())
  assertProjectionEqual(
    { provider: 'postgresql', databaseName: actual.database },
    health.database ?? null,
    '$.health.database',
  )
}

/**
 * An upgraded database must still open in the release it was upgraded from. Older ones are not upgraded any more (RFC-749).
 * The only place this rule is written; the variant is the caller's.
 */
export function reopensUpgradedDatabase(release: ReleaseEntry): boolean {
  return !belowFloor(release)
}

/** RFC-744: the restricted role runs the same binaries over the same structure, so it is not repeated there. */
export function postgresqlReopenApplies(variant: ScenarioVariant, release: ReleaseEntry): boolean {
  return variant === 'postgresql' && reopensUpgradedDatabase(release)
}

/** RFC-745: `sqlite-no-sidecar` and `chain` run the same binaries over the same structure, so they do not repeat it. */
export function directOpenApplies(variant: ScenarioVariant, release: ReleaseEntry): boolean {
  return variant === 'sqlite' && reopensUpgradedDatabase(release)
}

/** The middle one of the versions still to apply, or null when fewer than two are (nothing lies in between). */
export function halfwayVersion(installed: number, head: number): number | null {
  const pending = head - installed
  return pending < 2 ? null : installed + Math.ceil(pending / 2)
}

const HALFWAY_HEAD_UNKNOWN = 'postgresql-halfway:not-applicable:candidate-source-differs'

/** Where the candidate's upgrade is stopped, and the assertion that records it. An unknown head is not guessed. */
export function halfwayStop(
  installed: number,
  candidateHead: number | null,
): { version: number | null; assertion: string } {
  if (candidateHead === null) return { version: null, assertion: HALFWAY_HEAD_UNKNOWN }
  const version = halfwayVersion(installed, candidateHead)
  return { version, assertion: `postgresql-halfway:${version ?? 'not-applicable'}` }
}

export function postgresqlReopenLabel(source: number, upgraded: number): string {
  return `postgresql-reopen:${source === upgraded ? 'same-schema' : `${source}->${upgraded}`}`
}

export function directOpenLabel(source: number, upgraded: number): string {
  return `direct-open:${source === upgraded ? 'same-schema' : `${source}->${upgraded}`}`
}

/** The last schema version an epoch-2 SQLite home records. */
export function readSqliteSchemaVersion(home: string): number {
  // Read-write: macOS's SQLite refuses a read-only WAL database whose sidecars are gone.
  const db = new Database(recordingSqlitePath(home), { readwrite: true, create: false })
  try {
    const row = db.query('SELECT max(version) AS version FROM aw_meta_schema_history').get() as {
      version: number | null
    }
    if (row.version === null) throw new Error('SQLite schema history is empty')
    return row.version
  } finally {
    db.close()
  }
}

/** The schema versions a case went through, as far as `requiredReopenAssertions` needs them. */
export interface ReopenVersions {
  /** The registered schema version of the release that wrote the database. */
  source: number | null
  candidateHead: number | null
  /** Read from the database once the candidate has upgraded it. */
  reached: number | null
}

/**
 * Every assertion the steps with the older binary leave in a case that passed; none where they do not apply. The list is
 * drawn from the case alone and not from what ran: a step or a check that is skipped, taken out or handed the wrong
 * version is a missing name, not a green run.
 */
export function requiredReopenAssertions(
  variant: ScenarioVariant,
  release: ReleaseEntry,
  versions: ReopenVersions,
): string[] {
  if (!postgresqlReopenApplies(variant, release)) return []
  const { source, candidateHead, reached } = versions
  if (source === null || reached === null)
    throw new Error('PostgreSQL reopen: the schema versions of the database are unknown')
  const stop = halfwayStop(source, candidateHead)
  return [
    stop.assertion,
    ...(stop.version === null
      ? []
      : [
          `postgresql-halfway-version-reached:${stop.version}`,
          `postgresql-halfway-older-program:${release.tag}`,
          'postgresql-halfway-projections-equal',
          'postgresql-halfway-task-done',
          'postgresql-halfway-task-retained',
        ]),
    postgresqlReopenLabel(source, reached),
    `postgresql-reopen-older-program:${release.tag}`,
    'postgresql-reopen-candidate-task-found',
    'postgresql-reopen-projections-equal',
    'postgresql-reopen-task-done',
    'postgresql-reopen-returned',
    'postgresql-reopen-task-retained',
  ]
}

/**
 * RFC-745: the same for the step on SQLite. `reached` is read from the database once the candidate has upgraded it and
 * before the restore, which takes it back.
 */
export function requiredDirectOpenAssertions(
  variant: ScenarioVariant,
  release: ReleaseEntry,
  reached: number | null,
): string[] {
  if (!directOpenApplies(variant, release)) return []
  const source = release.epoch2?.version
  if (source === undefined || reached === null)
    throw new Error('direct open: the schema versions of the database are unknown')
  return [
    directOpenLabel(source, reached),
    `direct-open-older-program:${release.tag}`,
    'direct-open-candidate-task-found',
    'direct-open-new-data-visible',
    'direct-open-projections-equal',
    'direct-open-task-done',
    'direct-open-returned',
    'direct-open-task-retained',
  ]
}

/** The last thing before a case passes. */
export function assertRecorded(recorded: readonly string[], required: readonly string[]): void {
  const missing = required.filter((name) => !recorded.includes(name))
  if (missing.length) throw new Error(`The case ran without these checks: ${missing.join(', ')}`)
}

/** Runs one check and records its name only then, so a check that is taken out takes its name with it. */
export async function recordCheck<T>(
  assertions: string[],
  name: string,
  check: () => T | Promise<T>,
): Promise<T> {
  const value = await check()
  assertions.push(name)
  return value
}

const SCHEMA_HISTORY_DIRECTORY = 'packages/backend/db/schema-history/epoch2'

/** The newest schema version of the checked-out source: its history has one contract file per version. */
export function checkoutSchemaVersion(
  directory = join(REPO_ROOT, SCHEMA_HISTORY_DIRECTORY),
): number {
  const versions = readdirSync(directory).flatMap((name) => {
    const match = /^(\d{4})_.+\.contract\.json$/.exec(name)
    return match ? [Number(match[1])] : []
  })
  if (!versions.length) throw new Error(`No schema history versions in ${directory}`)
  return Math.max(...versions)
}

/**
 * The newest schema version the candidate carries, or null when it cannot be known: a manual nightly may verify a
 * binary built from another commit than this checkout, whose history then says nothing about it. The registry's newest
 * release (`candidateProtocol`) is not the answer either; it is the last published schema, not the candidate's.
 */
export function candidateSchemaVersion(input: {
  /** The commit --candidate-ref names (`resolveCandidateRef`); undefined when none was given. */
  ref?: string
  checkout: { commit: string; version: number }
}): number | null {
  return input.ref === undefined || input.ref === input.checkout.commit
    ? input.checkout.version
    : null
}

/**
 * --candidate-ref as this checkout reads it: a branch, a tag, `HEAD` or a short SHA becomes the full commit, so that naming
 * this very checkout in another way does not count as another source. What the checkout does not know stays as given, and
 * therefore differs from its commit.
 */
export async function resolveCandidateRef(ref: string, cwd = REPO_ROOT): Promise<string> {
  try {
    const commit = await command(['git', 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd,
      label: 'Candidate ref',
    })
    return commit.toString().trim()
  } catch {
    return ref
  }
}

export interface CaseOptions {
  release: ReleaseEntry
  variant: ScenarioVariant
  candidate: BinaryEvidence
  protocol: ReleaseEntry
  /** `candidateSchemaVersion`: null when this checkout does not describe the candidate. */
  candidateHead: number | null
  /** `directOpenApplies`: this case has the SQLite step with the older binary. */
  directOpen: boolean
  chain: ReleaseEntry[]
  binaryOptions: ResolveBinaryOptions
  adminUrl?: string
  stubPath?: string
  /** The candidate must refuse this home and leave it as it is; every other home must come up. */
  refuses: boolean
}

/**
 * The files of a home and, on PostgreSQL, the rows of its database and the databases an upgrade
 * would have made beside it.
 */
async function sourceState(
  home: string,
  tag: string,
  fixture: PostgresqlFixture | undefined,
): Promise<HomeState> {
  const files = homeState(home)
  if (!fixture) return files
  const output = mkdtempSync(join(tmpdir(), 'aw-release-upgrade-tables-'))
  try {
    const { tables } = await recordDataset({
      home,
      output,
      tag,
      provider: 'postgresql',
      postgresqlUrl: fixture.url,
      contentRoots: [],
    })
    return Object.fromEntries([
      ...Object.entries(files),
      ...tables.map((table) => [`table ${table.schema}.${table.name}`, canonical(table)]),
      ...(await fixture.derivedDatabases()).map((name) => [`database ${name}`, 'made']),
    ])
  } finally {
    rmSync(output, { recursive: true, force: true })
  }
}

function assertUnchanged(before: HomeState, after: HomeState): void {
  const changed = changedFiles(before, after)
  if (changed.length)
    throw new Error(`The refused home changed: ${changed.slice(0, 20).join(', ')}`)
}

/** The answer to the backup the home's own release made of it, while the home was still on SQLite. */
const ownBackupRefusal = (release: ReleaseEntry): string =>
  backupBelowFloor(UPGRADE_FLOOR, release.epoch1 ? 'old-sqlite' : 'numbered')

/** A command that has to end with this sentence and an exit code of its own. */
async function assertCommandRefuses(
  driver: DaemonOptions,
  args: string[],
  sentence: string,
): Promise<void> {
  const answer = await oldCli(driver, args).then(
    () => null,
    (error: unknown) => String(error),
  )
  if (answer === null || !answer.includes(sentence))
    throw new Error(`\`${args.join(' ')}\` did not refuse: ${answer ?? 'it succeeded'}`)
}

/** What a person tries next when `start` refuses; every one of them has to say the same. */
const ALSO_REFUSED = [['migrate'], ['doctor'], ['user', 'list'], ['db', 'migration', 'auto']]

export function parseConcurrency(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 1
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid --concurrency value: ${raw}`)
  const value = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid --concurrency value: ${raw}`)
  }
  return value
}

export function isCaseSkipped(
  release: ReleaseEntry,
  variant: ScenarioVariant,
  chain: readonly ReleaseEntry[],
): string | undefined {
  return (
    release.l2.unsupported ??
    (variant.startsWith('postgresql') && !release.epoch1?.postgresql && !release.epoch2
      ? 'This release predates PostgreSQL support'
      : goesThroughOthers(variant) && !chain.length
        ? 'No later published intermediate below the candidate; direct variants cover this release'
        : undefined)
  )
}

/**
 * RFC-705 T3a: Return the unique non-unsupported releases (plus any chain intermediates)
 * that actually execute at least one non-skipped variant, preserving deterministic order
 * for serial pre-warming before concurrent worker execution.
 */
export function selectPrewarmReleases(
  tasks: readonly {
    readonly release: ReleaseEntry
    readonly variant: ScenarioVariant
    readonly chain: readonly ReleaseEntry[]
  }[],
): ReleaseEntry[] {
  const seen = new Set<string>()
  const releases: ReleaseEntry[] = []
  const add = (entry: ReleaseEntry) => {
    if (entry.l2.unsupported || seen.has(entry.tag)) return
    seen.add(entry.tag)
    releases.push(entry)
  }
  for (const task of tasks) {
    if (isCaseSkipped(task.release, task.variant, task.chain)) continue
    add(task.release)
    for (const hop of task.chain) add(hop)
  }
  return releases
}

/**
 * RFC-705 T3a: Serial pre-warm of runtime shim and unique release binaries before concurrent
 * worker execution. Isolates per-release errors so a single broken historical release never
 * aborts the shard or suppresses verification evidence for healthy sibling releases (the broken
 * release still fails cleanly inside `verifyCase`'s per-case `try/catch`).
 */
export async function prewarmReleaseBinaries(
  releases: readonly ReleaseEntry[],
  resolveShim: () => Promise<unknown>,
  resolveRelease: (release: ReleaseEntry) => Promise<unknown>,
  onWarn: (message: string) => void = (msg) => console.warn(msg),
): Promise<{ readonly shimOk: boolean; readonly failedTags: string[] }> {
  let shimOk = true
  try {
    await resolveShim()
  } catch (error) {
    shimOk = false
    onWarn(
      `pre-warm runtime shim failed (deferred to per-case verification): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const failedTags: string[] = []
  for (const release of releases) {
    try {
      await resolveRelease(release)
    } catch (error) {
      failedTags.push(release.tag)
      onWarn(
        `pre-warm release ${release.tag} failed (deferred to per-case verification): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return { shimOk, failedTags }
}

/**
 * RFC-705 T3a: Bounded concurrent worker pool preserving exact original task index order
 * in every incremental and final `results` projection.
 */
export async function runVerificationTasks<T>(
  tasks: readonly T[],
  concurrency: number,
  runTask: (task: T, index: number) => Promise<VerificationResult>,
  onResult?: (
    result: VerificationResult,
    index: number,
    orderedSoFar: VerificationResult[],
  ) => void,
): Promise<VerificationResult[]> {
  if (tasks.length === 0) return []
  const workerCount = Math.min(Math.max(1, concurrency), tasks.length)
  const resultsByIndex: Array<VerificationResult | undefined> = Array.from(
    { length: tasks.length },
    () => undefined,
  )
  let nextIndex = 0
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = nextIndex
        if (index >= tasks.length) return
        nextIndex += 1
        const result = await runTask(tasks[index]!, index)
        resultsByIndex[index] = result
        const ordered = resultsByIndex.filter(
          (item): item is VerificationResult => item !== undefined,
        )
        onResult?.(result, index, ordered)
      }
    }),
  )
  return resultsByIndex.filter((item): item is VerificationResult => item !== undefined)
}

/**
 * A failure whose message already says which program it is about: that program's port, pid, state and log, or for a
 * start that failed its port and log.
 */
export class DescribedFailure extends Error {}

/**
 * Whether the message names its program. A start that failed does: it gives its own port, end and log — unless the
 * program also did not stop when told; then the failed stop has replaced the start error and nothing is named.
 */
export function namesItsProgram(error: unknown): boolean {
  return error instanceof DescribedFailure || error instanceof DaemonStartError
}

/** Failures of the extra program starts name their step; the original error stays the cause. */
export async function inStep<T>(step: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body()
  } catch (error) {
    const message = `${step}: ${error instanceof Error ? error.message : String(error)}`
    throw namesItsProgram(error)
      ? new DescribedFailure(message, { cause: error })
      : new Error(message, { cause: error })
  }
}

/**
 * Starts one program on the case's home, signs in, and stops it again whatever `body` does. A failure in between is
 * described with this program; the case's own daemon, if it has one by then, is another one and has been stopped.
 */
export async function withProgram<T>(
  options: DaemonOptions,
  body: (client: ReleaseClient) => Promise<T>,
  start: (options: DaemonOptions) => Promise<OldDaemon> = startOldDaemon,
): Promise<T> {
  const daemon = await start(options)
  try {
    const client = new ReleaseClient(daemon)
    await client.bootstrap({ updateProfile: false })
    const value = await body(client)
    await daemon.stop()
    return value
  } catch (error) {
    // Before the stop: the reader needs the state the program was in when the check failed.
    const message = await daemon.describeFailure(
      error instanceof Error ? error.message : String(error),
    )
    // The failure of the step is the one to report; the log keeps what a stop that fails as well said.
    await daemon.stop().catch(() => undefined)
    throw new DescribedFailure(message, { cause: error })
  }
}

/**
 * RFC-744: that the program just started is the published one of `release`. With the candidate in its place every other
 * check of these steps would pass, because the candidate opens its own database. The file must be the registered asset (a
 * tag-build, where one is allowed, must be of the registered commit), name the tag, and the running program must carry the
 * schema version of that release.
 */
export function assertOlderProgram(
  release: ReleaseEntry,
  opened: { binary: BinaryEvidence; reportedVersion: string; healthSchemaVersion: Json },
): void {
  const { binary } = opened
  const published = release.binaries[binary.platform]?.sha256
  const built = binary.kind === 'tag-build' && binary.commit === release.commit
  if (binary.tag !== release.tag || !(built || (published && binary.sha256 === published)))
    throw new Error(
      `expected the program of ${release.tag}, opened ${binary.tag} (${binary.kind}, sha256 ${binary.sha256})`,
    )
  // A tag-build has no git directory to name its version from.
  if (!built && opened.reportedVersion !== `agent-workflow ${release.tag}`)
    throw new Error(
      `expected the program of ${release.tag}, it calls itself ${JSON.stringify(opened.reportedVersion)}`,
    )
  if (opened.healthSchemaVersion !== release.epoch2?.version)
    throw new Error(
      `expected the program of ${release.tag} with schema version ${release.epoch2?.version}, it carries ${canonical(opened.healthSchemaVersion)}`,
    )
}

async function openedProgram(
  client: ReleaseClient,
): Promise<Parameters<typeof assertOlderProgram>[1]> {
  const { binary, env, home } = client.daemon
  const version = await command([binary.path, 'version'], {
    cwd: home,
    env,
    label: 'older program version',
  })
  const health = (await client.request('/health')) as Row
  return {
    binary,
    reportedVersion: version.toString().trim(),
    healthSchemaVersion: health.dbVersion ?? null,
  }
}

/** What every step with the real older binary needs, on PostgreSQL (RFC-744) and on SQLite (RFC-745). */
export interface OlderProgramCase {
  scenario: PreparedScenario
  /** The release that last wrote this home, with its published binary. */
  older: DaemonOptions
  candidate: DaemonOptions
  assertions: string[]
}

function olderProgramCase(
  step: string,
  input: Omit<OlderProgramCase, 'older'> & { release: ReleaseEntry },
): OlderProgramCase {
  const { release, scenario, candidate, assertions } = input
  const binary = scenario.manifest.binaries.at(-1)
  if (binary === undefined || scenario.manifest.releases.at(-1) !== release.tag)
    throw new Error(`${step}: the scenario does not name the release that wrote its home`)
  return { scenario, older: { ...candidate, release, binary }, candidate, assertions }
}

/** RFC-744: what the two PostgreSQL steps share. */
export interface PostgresqlReopenCase extends OlderProgramCase {
  databaseUrl: string
}

/** The steps' case, or null where they do not apply (`postgresqlReopenApplies`). */
export function postgresqlReopenCase(input: {
  variant: ScenarioVariant
  release: ReleaseEntry
  scenario: PreparedScenario
  fixture: Pick<PostgresqlFixture, 'url'> | undefined
  candidate: DaemonOptions
  assertions: string[]
}): PostgresqlReopenCase | null {
  const { variant, release, fixture } = input
  if (!postgresqlReopenApplies(variant, release)) return null
  if (!fixture) throw new Error('PostgreSQL reopen: the case has no database')
  return { ...olderProgramCase('PostgreSQL reopen', input), databaseUrl: fixture.url }
}

/** RFC-745: the case of the SQLite step, or null where the case list says it does not apply (`CaseOptions.directOpen`). */
export function directOpenCase(input: {
  applies: boolean
  release: ReleaseEntry
  scenario: PreparedScenario
  candidate: DaemonOptions
  assertions: string[]
}): OlderProgramCase | null {
  return input.applies ? olderProgramCase('direct open', input) : null
}

/**
 * RFC-744 design §3.2 steps 1 and 2, before the candidate starts for the first time: its upgrade is stopped in the
 * middle, and the older binary opens what that leaves, sees exactly the state before the upgrade, and runs a task.
 * The caller lets the candidate finish the upgrade and looks for that task (step 3).
 */
async function verifyPostgresqlHalfway(
  reopen: PostgresqlReopenCase,
  candidateHead: number | null,
): Promise<{ sourceVersion: number; taskId: string | null }> {
  return inStep('half-way', async () => {
    const { scenario, databaseUrl } = reopen
    const sourceVersion = await readPostgresqlSchemaVersion(databaseUrl)
    const stop = halfwayStop(sourceVersion, candidateHead)
    const { version } = stop
    if (version === null) {
      reopen.assertions.push(stop.assertion)
      return { sourceVersion, taskId: null }
    }
    const checked = <T>(name: string, check: () => T | Promise<T>) =>
      recordCheck(reopen.assertions, name, check)
    await checked(stop.assertion, () =>
      withSchemaHistoryStop(databaseUrl, version, async (signature) => {
        let started: OldDaemon
        try {
          started = await startOldDaemon({
            ...reopen.candidate,
            logName: 'release-upgrade-halfway-candidate.log',
          })
        } catch (error) {
          assertExpectedStartupFailure(error, true, signature)
          return
        }
        await started.stop()
        throw new Error(
          `the candidate did not write schema version ${version + 1}; was it built from this checkout?`,
        )
      }),
    )
    await checked(`postgresql-halfway-version-reached:${version}`, async () => {
      const reached = await readPostgresqlSchemaVersion(databaseUrl)
      if (reached !== version)
        throw new Error(`the upgrade stopped at schema version ${reached}, expected ${version}`)
    })
    const { release } = reopen.older
    const before = scenario.shown.at(-1)!.projections
    const taskId = await withProgram(
      { ...reopen.older, logName: 'release-upgrade-halfway-older.log' },
      async (client) => {
        await checked(`postgresql-halfway-older-program:${release.tag}`, async () =>
          assertOlderProgram(release, await openedProgram(client)),
        )
        await checked('postgresql-halfway-projections-equal', async () => {
          const seen = await captureProjections(client, scenario.manifest.seeds)
          writeJson(join(reopen.older.home, 'release-upgrade-api-halfway.json'), seen)
          // The same binary over data nobody has touched since: equal, not merely containing.
          assertProjectionEqual(before.collections, seen.collections)
          assertProjectionEqual(seen.collections, before.collections)
        })
        return checked('postgresql-halfway-task-done', () =>
          runNewTask(client, scenario.manifest.seeds, scenario.git, 'older-program-halfway-task'),
        )
      },
    )
    return { sourceVersion, taskId }
  })
}

/** What a step on the upgraded database writes under its own names. */
interface UpgradedDatabaseStep {
  /** Prefix of its assertions. */
  assertion: string
  /** Middle part of its two log names. */
  log: string
  projections: { before: string; seen: string }
  taskName: string
}
const POSTGRESQL_REOPEN: UpgradedDatabaseStep = {
  assertion: 'postgresql-reopen',
  log: 'reopen',
  projections: {
    before: 'release-upgrade-api-before-reopen.json',
    seen: 'release-upgrade-api-reopened.json',
  },
  taskName: 'older-program-reopen-task',
}
const SQLITE_DIRECT_OPEN: UpgradedDatabaseStep = {
  assertion: 'direct-open',
  log: 'direct-open',
  projections: {
    before: 'release-upgrade-api-before-direct-open.json',
    seen: 'release-upgrade-api-direct-open.json',
  },
  taskName: 'older-program-direct-open-task',
}

/**
 * RFC-744 design §3.2 steps 4 and 5 and RFC-745 design §4.2, once the candidate has finished the upgrade and worked on it:
 * the older binary opens the upgraded database, misses nothing the candidate shows, and runs a task the candidate still
 * has after it takes over again. `running` is the candidate, still up; this stops it, and no program runs afterwards.
 */
async function reopenWithOlderBinary(
  step: UpgradedDatabaseStep,
  opened: OlderProgramCase,
  running: ReleaseClient,
  candidateTaskId: string,
  own: {
    /** Names the schema versions; called while no program runs. */
    label: () => string | Promise<string>
    /** What else the older binary must show of the candidate's work; records its own names. */
    alsoVisible?: (client: ReleaseClient) => Promise<void>
  },
): Promise<void> {
  const { scenario, older, candidate, assertions } = opened
  const { release } = older
  const { seeds } = scenario.manifest
  // The seeded reviews and questions are answered by now, so the state before the upgrade is no longer the measure.
  const answered = { requirePending: false }
  const current = await captureProjections(running, seeds, release, answered)
  writeJson(join(older.home, step.projections.before), current)
  const cachedRepos = await running.list('/api/cached-repos')
  await running.daemon.stop()
  const label = await own.label()
  const checked = <T>(name: string, check: () => T | Promise<T>) =>
    recordCheck(assertions, name, check)
  const olderTaskId = await withProgram(
    { ...older, logName: `release-upgrade-${step.log}-older.log` },
    async (client) => {
      await checked(label, () => assertHealth(client, scenario))
      await checked(`${step.assertion}-older-program:${release.tag}`, async () =>
        assertOlderProgram(release, await openedProgram(client)),
      )
      await checked(`${step.assertion}-candidate-task-found`, () =>
        client.waitForTask(candidateTaskId, 'done'),
      )
      await own.alsoVisible?.(client)
      await checked(`${step.assertion}-projections-equal`, async () => {
        const seen = await captureProjections(client, seeds, release, answered)
        writeJson(join(older.home, step.projections.seen), seen)
        const documented = applyDocumentedConversions(
          seen.collections,
          current.collections,
          cachedRepos,
        )
        assertProjectionEqual(documented.collections, current.collections)
      })
      return checked(`${step.assertion}-task-done`, () =>
        runNewTask(client, seeds, scenario.git, step.taskName),
      )
    },
  )
  await withProgram(
    { ...candidate, logName: `release-upgrade-${step.log}-candidate.log` },
    async (client) => {
      await checked(`${step.assertion}-returned`, () => assertHealth(client, scenario))
      await checked(`${step.assertion}-task-retained`, () =>
        client.waitForTask(olderTaskId, 'done'),
      )
    },
  )
}

/** RFC-744 design §3.2 steps 4 and 5. */
async function verifyPostgresqlReopen(
  reopen: PostgresqlReopenCase,
  running: ReleaseClient,
  sourceVersion: number,
  candidateTaskId: string,
): Promise<void> {
  await inStep('reopen', () =>
    reopenWithOlderBinary(POSTGRESQL_REOPEN, reopen, running, candidateTaskId, {
      label: async () =>
        postgresqlReopenLabel(sourceVersion, await readPostgresqlSchemaVersion(reopen.databaseUrl)),
    }),
  )
}

/**
 * RFC-745 design §4.2, on the upgraded SQLite home and with no copy restored. The candidate first creates an agent the
 * older binary must show. Backups by the older binary are not tried: they are known to fail once a table was added
 * (design §1.3).
 */
async function verifyDirectOpen(
  directOpen: OlderProgramCase,
  running: ReleaseClient,
  candidateTaskId: string,
): Promise<void> {
  await inStep('direct open', async () => {
    const { older, assertions } = directOpen
    const { epoch2, tag } = older.release
    if (epoch2 === null) throw new Error(`${tag} has no epoch-2 schema version`)
    // The projections hold only seeded resources, so they cannot show that later ones survive.
    const agent: Row = {
      name: 'release-upgrade-direct-open',
      description: 'Created by the candidate after the upgrade',
      bodyMd: 'The older binary must still show this agent.',
    }
    const agentId = id(await running.create('/api/agents', agent))
    await reopenWithOlderBinary(SQLITE_DIRECT_OPEN, directOpen, running, candidateTaskId, {
      label: () => directOpenLabel(epoch2.version, readSqliteSchemaVersion(older.home)),
      alsoVisible: (client) =>
        recordCheck(assertions, 'direct-open-new-data-visible', async () => {
          const seen = (await client.list('/api/agents')).find((row) => row.id === agentId)
          if (!seen) throw new Error(`the agent the candidate created is missing: ${agentId}`)
          assertProjectionEqual(agent, seen, '$.agent')
        }),
    })
  })
}

/**
 * RFC-749: a home from before the floor. The candidate has to refuse it, whichever command meets it first, refuse the
 * backup its own release made of it, and leave the home and its database as they are.
 */
export async function verifyRefusal(
  result: VerificationResult,
  home: {
    release: ReleaseEntry
    driver: DaemonOptions
    fixture: PostgresqlFixture | undefined
    ownBackup: string
    start: (logName: string) => Promise<OldDaemon>
  },
): Promise<void> {
  const { release, driver, fixture } = home
  // The driver writes the settings a daemon is started with; they belong to the state before.
  await daemonEnvironment(driver)
  const before = await sourceState(driver.home, release.tag, fixture)
  let refusal: unknown
  try {
    const daemon = await home.start('release-upgrade-refusal.log')
    await daemon.stop()
  } catch (error) {
    refusal = error
  }
  assertExpectedStartupFailure(refusal, result.oldHomeSeeded, REFUSAL)
  for (const args of ALSO_REFUSED) await assertCommandRefuses(driver, args, REFUSAL)
  await assertCommandRefuses(
    driver,
    ['restore', home.ownBackup, '--yes'],
    ownBackupRefusal(release),
  )
  assertUnchanged(before, await sourceState(driver.home, release.tag, fixture))
  result.assertions.push(
    'start-refused',
    ...ALSO_REFUSED.map((args) => `${args.join('-')}-refused`),
    'own-backup-refused',
    'home-and-database-unchanged',
  )
  result.status = 'passed'
}

export async function verifyCase(options: CaseOptions): Promise<VerificationResult> {
  const startedAt = Date.now()
  const result: VerificationResult = {
    tag: options.release.tag,
    variant: options.variant,
    status: 'failed',
    oldHomeSeeded: false,
    candidateStarted: false,
    assertions: [],
    durationMs: 0,
  }
  let scenario: PreparedScenario | undefined
  let fixture: PostgresqlFixture | undefined
  let daemon: OldDaemon | undefined
  try {
    const skip = isCaseSkipped(options.release, options.variant, options.chain)
    if (skip) {
      result.status = 'skipped'
      result.reason = skip
      return result
    }
    if (options.variant.startsWith('postgresql')) {
      if (!options.adminUrl)
        throw new Error('PostgreSQL variants require --postgresql-admin-url-env')
      fixture = await provisionPostgresqlFixture(
        options.adminUrl,
        options.variant === 'postgresql-restricted-role',
      )
    }
    scenario = await prepareScenario({
      release: options.release,
      variant: options.variant,
      chain: options.chain,
      binaryOptions: options.binaryOptions,
      stubPath: options.stubPath,
      ...(fixture
        ? { postgresqlUrlEnv: 'AW_UPGRADE_SOURCE_URL', env: { AW_UPGRADE_SOURCE_URL: fixture.url } }
        : {}),
    })
    result.home = scenario.manifest.home
    result.oldBinaries = scenario.manifest.binaries
    result.sourceShutdowns = scenario.manifest.shutdowns
    const { shown } = scenario
    const last = shown.at(-1)!
    const { backup } = scenario.manifest
    if (backup) result.madeIn = backup.madeIn
    const rebuilt = backup && { otherHomes: [backup.madeIn] }
    result.unavailable = last.projections.unavailable
    // Reaching this point requires every old seed task to reach its specified
    // state, API snapshots to succeed, and a validated stop (including PG live writes).
    result.oldHomeSeeded = true
    result.assertions.push('old-binary-seeded-and-stopped', 'source-api-projections-captured')
    // RFC-716: the candidate's own pre-migration copy is the one published from here on.
    const candidateStartedAt = Date.now()
    const driver: DaemonOptions = {
      home: result.home,
      release: options.protocol,
      binary: options.candidate,
      env: scenario.env,
      stubPath: options.stubPath,
      startupTimeoutMs: 600_000,
      logName: 'release-upgrade-candidate.log',
    }
    const start = async (name: string) => {
      try {
        const process = await startOldDaemon({ ...driver, logName: name })
        result.candidateStarted = true
        result.candidateLog = process.logPath
        return process
      } catch (error) {
        if (error instanceof DaemonStartError) {
          result.candidateStarted ||= error.started
          result.candidateLog = error.logPath
          result.exitCode = error.exitCode
        }
        throw error
      }
    }
    if (options.refuses) {
      await verifyRefusal(result, {
        release: options.release,
        driver,
        fixture,
        ownBackup: backup!.archive,
        start,
      })
      return result
    }
    // RFC-744: the older binary on the PostgreSQL database, stopped half-way here and fully upgraded after `doctor`.
    const reopen = postgresqlReopenCase({
      variant: options.variant,
      release: options.release,
      scenario,
      fixture,
      candidate: driver,
      assertions: result.assertions,
    })
    const halfway = reopen && (await verifyPostgresqlHalfway(reopen, options.candidateHead))
    // RFC-745: the older binary on the upgraded SQLite home, after `doctor`.
    const directOpen = directOpenCase({
      applies: options.directOpen,
      release: options.release,
      scenario,
      candidate: driver,
      assertions: result.assertions,
    })
    daemon = await start('release-upgrade-candidate.log')
    result.assertions.push('plain-start-healthy')
    const client = new ReleaseClient(daemon)
    // Authenticate without rewriting the profile whose migration is under test.
    await client.bootstrap({ updateProfile: false })
    await assertHealth(client, scenario)
    const cachedRepos = await client.list('/api/cached-repos')
    for (const { release, seeds, projections } of shown) {
      const after = await captureProjections(client, seeds, release, rebuilt)
      writeJson(join(result.home, `release-upgrade-api-after-${release.tag}.json`), after)
      const documented = applyDocumentedConversions(
        projections.collections,
        after.collections,
        cachedRepos,
      )
      assertProjectionEqual(documented.collections, after.collections)
      result.assertions.push(...documented.proofs, `source-api-projections-equal:${release.tag}`)
    }
    if (halfway?.taskId) {
      const { taskId } = halfway
      await recordCheck(result.assertions, 'postgresql-halfway-task-retained', () =>
        inStep('half-way', () => client.waitForTask(taskId, 'done')),
      )
    }
    if (scenario.resumable.length < scenario.manifest.seeds.length)
      result.assertions.push('waiting-tasks-without-worktrees-compared-only')
    const continued = await continueMigratedTasks(client, scenario.resumable)
    result.assertions.push(`migrated-reviews-done:${continued.reviews.length}`)
    if (continued.questions.length)
      result.assertions.push(`migrated-questions-done:${continued.questions.length}`)
    const newTaskId = await runNewTask(client, scenario.manifest.seeds, scenario.git)
    result.assertions.push(`new-task-done:${newTaskId}`)
    await daemon.stop()
    daemon = undefined
    daemon = await start('release-upgrade-candidate-restart.log')
    const restarted = new ReleaseClient(daemon)
    await restarted.bootstrap({ updateProfile: false })
    await assertHealth(restarted, scenario)
    await restarted.waitForTask(newTaskId, 'done')
    result.assertions.push('restart-healthy', 'new-task-retained-after-restart')
    const doctor = await oldCli({ ...driver, env: daemon.env }, ['doctor'])
    if (!doctor.includes('database provider'))
      throw new Error('Doctor output lacks database provider check')
    writeJson(join(result.home, 'release-upgrade-doctor.json'), { exitCode: 0, stdout: doctor })
    result.assertions.push('doctor-passed')
    // Stops the candidate behind `daemon`; the stop below then has nothing left to do.
    if (reopen && halfway)
      await verifyPostgresqlReopen(reopen, restarted, halfway.sourceVersion, newTaskId)
    // The restore below replaces the whole database, so both the step and the version it is judged by come before it.
    if (directOpen) await verifyDirectOpen(directOpen, restarted, newTaskId)
    const directOpenReached = directOpen && readSqliteSchemaVersion(result.home)
    if (backup) {
      // Given the archive itself, the candidate names the way this case took, and leaves its own
      // home alone.
      await daemon.stop()
      daemon = undefined
      const before = homeState(result.home)
      await assertCommandRefuses(
        driver,
        ['restore', backup.archive, '--yes'],
        ownBackupRefusal(options.release),
      )
      assertUnchanged(before, homeState(result.home))
      result.assertions.push('own-backup-refused')
    }
    // RFC-716 (design gate S5): the documented downgrade path with the real older binary — the release that last wrote
    // this home restores the pre-migration copy the candidate took before upgrading it (`restore <copy> --yes
    // --no-migrate`, research P9), starts healthy and serves exactly the state captured before the upgrade.
    if (!options.variant.startsWith('postgresql')) {
      const copy = candidatePreMigrationCopy(result.home, candidateStartedAt)
      if (copy === null) result.assertions.push('downgrade-restore-not-applicable')
      else {
        const sourceRelease = last.release
        const sourceBinary = scenario.manifest.binaries.at(-1)
        if (sourceBinary === undefined || scenario.manifest.releases.at(-1) !== sourceRelease.tag)
          throw new Error(
            'downgrade restore: the scenario does not name the release that wrote this home',
          )
        await daemon?.stop()
        daemon = undefined
        const sourceDriver: DaemonOptions = {
          ...driver,
          release: sourceRelease,
          binary: sourceBinary,
          logName: 'release-upgrade-downgrade.log',
        }
        await oldCli(sourceDriver, ['restore', copy, '--yes', '--no-migrate'])
        daemon = await startOldDaemon(sourceDriver)
        const downgraded = new ReleaseClient(daemon)
        await downgraded.bootstrap({ updateProfile: false })
        const restored = await captureProjections(downgraded, last.seeds, last.release, rebuilt)
        writeJson(join(result.home, 'release-upgrade-api-downgraded.json'), restored)
        assertProjectionEqual(last.projections.collections, restored.collections)
        result.assertions.push(
          `downgrade-restored:${basename(copy)}`,
          'downgrade-projections-equal',
        )
      }
    }
    if (fixture && options.variant === 'postgresql-restricted-role') {
      if ((await inspectPostgresqlRole(fixture.url)).canCreateDatabase)
        throw new Error('Fixture role privileges changed')
      result.assertions.push('role-remains-restricted')
    }
    assertRecorded(result.assertions, [
      ...requiredReopenAssertions(options.variant, options.release, {
        source: options.release.epoch2?.version ?? null,
        candidateHead: options.candidateHead,
        // Only an epoch-2 source keeps its database; the conversion of an older one leaves it behind.
        reached:
          fixture && options.release.epoch2 ? await readPostgresqlSchemaVersion(fixture.url) : null,
      }),
      ...requiredDirectOpenAssertions(options.variant, options.release, directOpenReached),
    ])
    result.status = 'passed'
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // `daemon` is the case's own; a failure that names its program is about that one.
    if (namesItsProgram(error)) result.reason = message
    else result.reason = daemon ? await daemon.describeFailure(message) : message
  } finally {
    try {
      try {
        await daemon?.stop()
      } finally {
        await scenario?.dispose()
      }
      // Failed cases keep databases and home evidence for diagnosis. Successful
      // cases drop only this randomly named fixture and what an upgrade made from it.
      if (fixture && result.status === 'passed') await fixture.dispose()
    } catch (error) {
      result.status = 'failed'
      result.reason = `${result.reason ?? ''}\nCleanup: ${String(error)}`
    }
    result.durationMs = Date.now() - startedAt
  }
  return result
}

/**
 * The cases of one run, release by release. The candidate's schema version is worked out here, once for all of them: a case
 * without it leaves out the half-way steps and says that the candidate comes from another source. --candidate-ref comes in as
 * it was given and is resolved here and nowhere else, so that no caller can compare the unresolved name with a commit.
 */
export async function buildVerificationCases(
  input: Omit<
    CaseOptions,
    'release' | 'variant' | 'candidateHead' | 'directOpen' | 'chain' | 'refuses'
  > & {
    registry: ReleaseRegistry
    releases: readonly ReleaseEntry[]
    /** What a release is tried with: its plan, or what --variants says. */
    variants: (release: ReleaseEntry) => readonly ScenarioVariant[]
    candidateSource: {
      /** --candidate-ref as given; undefined when it was not. */
      ref?: string
      /** The checkout this verifier runs from; only the tests name another one. */
      checkout?: string
    }
    /** --chain-tag: the release that serves a home before the candidate, in place of `intermediatesFor`'s own. */
    chainTag?: string
    /** Older homes run as if the candidate still upgraded them (`judgeNegativeControl`). */
    negativeControl: boolean
  },
): Promise<{ candidateHead: number | null; cases: CaseOptions[] }> {
  const { registry, releases, variants, candidateSource, chainTag, negativeControl, ...shared } =
    input
  const { ref, checkout = REPO_ROOT } = candidateSource
  const commit = await command(['git', 'rev-parse', 'HEAD'], {
    cwd: checkout,
    label: 'Verifier checkout commit',
  })
  const candidateHead = candidateSchemaVersion({
    ref: ref === undefined ? undefined : await resolveCandidateRef(ref, checkout),
    checkout: {
      commit: commit.toString().trim(),
      version: checkoutSchemaVersion(join(checkout, SCHEMA_HISTORY_DIRECTORY)),
    },
  })
  const cases = releases.flatMap((release) =>
    variants(release).map((variant) => {
      const chain = intermediatesFor(registry, release, variant, chainTag)
      return {
        ...shared,
        release,
        variant,
        candidateHead,
        directOpen: directOpenApplies(variant, release),
        chain,
        refuses: !negativeControl && belowFloor(release) && !chain.length,
      }
    }),
  )
  return { candidateHead, cases }
}

/** A run that knows the candidate's schema version has no case that says it did not. */
export function assertCandidateHeadUsed(
  candidateHead: number | null,
  results: readonly VerificationResult[],
): void {
  const unaware = results.filter((result) => result.assertions.includes(HALFWAY_HEAD_UNKNOWN))
  if (candidateHead !== null && unaware.length)
    throw new Error(
      `The candidate carries schema version ${candidateHead}, but these cases did not know it: ${unaware.map(({ tag, variant }) => `${tag} ${variant}`).join(', ')}`,
    )
}

/** Such a run ends with 1. The release workflow goes by that alone: it publishes after a run that ends with 0. */
export const hasFailed = (run: {
  fatal?: string
  results: readonly Pick<VerificationResult, 'status'>[]
}): boolean => run.fatal !== undefined || run.results.some((result) => result.status === 'failed')

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      candidate: { type: 'string' },
      // No default here: whether it was given decides if this checkout describes the candidate.
      'candidate-ref': { type: 'string' },
      'candidate-sha256': { type: 'string' },
      selection: { type: 'string', default: 'gate' },
      tags: { type: 'string' },
      shard: { type: 'string' },
      variants: { type: 'string' },
      'chain-tag': { type: 'string' },
      'postgresql-admin-url-env': { type: 'string' },
      stub: { type: 'string' },
      'cache-dir': { type: 'string' },
      'no-tag-build': { type: 'boolean', default: false },
      'negative-control': { type: 'boolean', default: false },
      concurrency: { type: 'string', default: '1' },
      summary: { type: 'string', default: 'release-upgrade-summary.json' },
    },
  })
  const negativeControl = values['negative-control']!
  const summary: {
    formatVersion: 1
    platform: string
    mode: string
    candidate?: BinaryEvidence
    results: VerificationResult[]
    fatal?: string
  } = {
    formatVersion: 1,
    platform: nativePlatform(),
    mode: negativeControl ? 'negative-control' : 'upgrade',
    results: [],
  }
  try {
    const registry = readRegistry()
    if (!values.candidate) throw new Error('Supply --candidate')
    const binaryOptions = {
      allowTagBuild: !values['no-tag-build'],
      repository: registry.repository,
      cacheDir: values['cache-dir']
        ? resolve(values['cache-dir'])
        : resolveDefaultReleaseUpgradeCacheDir(),
    }
    const candidate = candidateBinary(
      values.candidate,
      values['candidate-ref'] ?? process.env.GITHUB_SHA ?? 'local',
      values['candidate-sha256'],
    )
    summary.candidate = candidate
    const requested = values.variants?.split(',') as ScenarioVariant[] | undefined
    for (const variant of requested ?? [])
      if (!(VARIANTS as readonly string[]).includes(variant))
        throw new Error(`Unknown variant: ${variant}`)
    const concurrency = parseConcurrency(values.concurrency)
    const { candidateHead, cases: tasks } = await buildVerificationCases({
      registry,
      releases: selectReleases(registry, values.selection!, values.tags, values.shard),
      variants: (release) =>
        requested ??
        plannedVariants(release, {
          nightly: values.selection === 'nightly',
          linux: nativePlatform().startsWith('linux'),
        }),
      candidate,
      protocol: candidateProtocol(registry, candidate),
      candidateSource: { ref: values['candidate-ref'] },
      binaryOptions,
      chainTag: values['chain-tag'],
      adminUrl: values['postgresql-admin-url-env']
        ? process.env[values['postgresql-admin-url-env']]
        : undefined,
      stubPath: values.stub ? resolve(values.stub) : undefined,
      negativeControl,
    })
    const prewarmReleases = selectPrewarmReleases(tasks)
    if (prewarmReleases.length > 0) {
      await prewarmReleaseBinaries(
        prewarmReleases,
        () => resolveRuntimeShim(binaryOptions.cacheDir),
        (release) => resolveBinary(release, binaryOptions),
      )
    }
    summary.results = await runVerificationTasks(
      tasks,
      concurrency,
      async (task) => {
        const result = await verifyCase(task)
        return negativeControl ? judgeNegativeControl(result) : result
      },
      (result, _index, orderedSoFar) => {
        summary.results = orderedSoFar
        writeJson(resolve(values.summary!), summary)
        console.log(
          `${result.tag} ${result.variant}: ${result.status}${result.reason ? ` — ${result.reason}` : ''}`,
        )
      },
    )
    if (negativeControl && !summary.results.some((r) => r.status === 'expected-failure'))
      throw new Error('No negative control actually executed')
    assertCandidateHeadUsed(candidateHead, summary.results)
  } catch (error) {
    summary.fatal = error instanceof Error ? error.message : String(error)
  }
  writeJson(resolve(values.summary!), summary)
  console.log(
    JSON.stringify({
      summary: resolve(values.summary!),
      sha256: sha256(canonical(summary)),
      results: summary.results.map(({ tag, variant, status }) => ({ tag, variant, status })),
      fatal: summary.fatal ?? null,
    }),
  )
  if (hasFailed(summary)) process.exitCode = 1
}
