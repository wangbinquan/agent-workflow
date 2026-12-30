#!/usr/bin/env bun
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Database } from 'bun:sqlite'
import { resolveBinary } from './lib/binaries'
import type { BinaryEvidence, ResolveBinaryOptions } from './lib/binaries'
import { captureProjections, ReleaseClient, seedRound } from './lib/client'
import type { ApiProjection, SeedRound } from './lib/client'
import { oldCli, SCENARIO_HOME_PREFIX, startOldDaemon } from './lib/daemon'
import type { DaemonOptions, OldDaemon } from './lib/daemon'
import { startGitServer } from './lib/git-server'
import type { GitFixtureServer } from './lib/git-server'
import { command, readRegistry, writeJson } from './lib/io'
import { belowFloor } from './lib/model'
import type { ReleaseEntry } from './lib/model'
import { inspectPostgresqlRole } from './lib/postgresql'
import { assertStoppedHome, recordingSqlitePath } from './record'

export const VARIANTS = [
  'sqlite',
  'sqlite-no-sidecar',
  'postgresql',
  'postgresql-restricted-role',
  'chain',
  'postgresql-chain',
  'old-backup',
] as const
export type ScenarioVariant = (typeof VARIANTS)[number]

/** Whether other releases serve the home between the old one and the candidate. */
export const goesThroughOthers = (variant: ScenarioVariant): boolean =>
  variant === 'chain' || variant === 'postgresql-chain' || variant === 'old-backup'

export interface ScenarioOptions {
  release: ReleaseEntry
  variant: ScenarioVariant
  /** Empty directory only. Omit for a fresh OS-temp home. */
  home?: string
  binaryOptions?: ResolveBinaryOptions
  stubPath?: string
  env?: NodeJS.ProcessEnv
  /** Caller provisions an empty, dedicated database; only the variable name is recorded. */
  postgresqlUrlEnv?: string
  /** Explicit intermediate releases; the final candidate is started by verify.ts. */
  chain?: ReleaseEntry[]
}
export interface ScenarioManifest {
  formatVersion: 1
  variant: ScenarioVariant
  home: string
  releases: string[]
  binaries: BinaryEvidence[]
  shutdowns: {
    tag: string
    method: OldDaemon['shutdownMethod']
    sqliteCheckpointValidated: boolean
  }[]
  seeds: SeedRound[]
  projectionFile: string
  git: { root: string; repository: string; remoteUrl: string }
  postgresql?: {
    urlEnv: string
    database: string
    user: string
    canCreateDatabase: boolean
    operationId: string
  }
  /** The older release's own backup and the folder it was made in; `old-backup` unpacks it. */
  backup?: { archive: string; madeIn: string }
  candidateWork: string[]
}
/** What a release showed of the rounds seeded until then. */
export interface ShownRounds {
  release: ReleaseEntry
  seeds: SeedRound[]
  projections: ApiProjection
}
export interface PreparedScenario {
  manifest: ScenarioManifest
  /** One entry for every release that served the home. The candidate has to show all of them. */
  shown: ShownRounds[]
  /** The rounds whose waiting tasks can go on; a backup has no worktrees. */
  resumable: SeedRound[]
  /** Remains alive for the candidate to resume pending tasks and clone new repos. */
  git: GitFixtureServer
  env: NodeJS.ProcessEnv
  dispose(): Promise<void>
}

function migrationManifest(home: string): {
  operationId: string
  phase: string
  firstLiveWriteAt: number | null
} {
  const root = join(home, 'database-migrations')
  const candidates = readdirSync(root).filter(
    (name) => name.startsWith('dbm_') && !name.startsWith('dbm_e2_'),
  )
  if (candidates.length !== 1)
    throw new Error(`Expected one RFC-349 migration; found ${candidates.length}`)
  const doc = JSON.parse(readFileSync(join(root, candidates[0]!, 'manifest.json'), 'utf8')) as {
    payload: { operationId: string; phase: string; firstLiveWriteAt: number | null }
  }
  return doc.payload
}

/** A stopped process and a successful integrity/checkpoint check precede removal;
 * historical Windows termination retains the intact WAL until this recovery. */
export function removeCleanSqliteSidecars(home: string): void {
  assertStoppedHome(home)
  const path = recordingSqlitePath(home)
  if (!existsSync(path)) throw new Error(`No SQLite database found: ${path}`)
  const db = new Database(path, { readwrite: true, create: false })
  try {
    const integrity = db.query('PRAGMA quick_check').all() as { quick_check: string }[]
    if (integrity.length !== 1 || integrity[0]!.quick_check !== 'ok')
      throw new Error(`Stopped SQLite home failed quick_check: ${path}`)
    const checkpoint = db.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as {
      busy: number
      log: number
      checkpointed: number
    }
    if (checkpoint.busy !== 0 || checkpoint.log > checkpoint.checkpointed)
      throw new Error(`SQLite WAL was not fully checkpointed: ${path}`)
  } finally {
    db.close()
  }
  for (const suffix of ['-wal', '-shm'])
    if (existsSync(`${path}${suffix}`)) unlinkSync(`${path}${suffix}`)
}

/** A distinct regular-WAL control: closing SQLite normally removes these files.
 * Snapshot only a checkpointed, idle connection's sidecars and restore its exact
 * bytes after close. No connection remains open when the candidate is started. */
function retainCleanSqliteSidecars(home: string): void {
  removeCleanSqliteSidecars(home)
  const path = recordingSqlitePath(home)
  const db = new Database(path, { readwrite: true, create: false })
  let sidecars: { path: string; bytes: Buffer }[]
  try {
    db.query('SELECT count(*) FROM sqlite_schema').get()
    sidecars = ['-wal', '-shm'].map((suffix) => ({
      path: path + suffix,
      bytes: readFileSync(path + suffix),
    }))
  } finally {
    db.close()
  }
  for (const sidecar of sidecars!) writeFileSync(sidecar.path, sidecar.bytes)
}

/**
 * Old binaries that fail their own task writes on PostgreSQL after their own one-click migration
 * (live round only). Each entry is an exact error signature from the release's source; a
 * different error still fails the scenario. The pre-migration SQLite round keeps every task state,
 * so pending review/question rows still cross the migration.
 */
export const OLD_POSTGRESQL_TASK_DEFECTS: Readonly<
  Record<string, { readonly signature: string; readonly reason: string }>
> = {
  'v0.18.18': {
    signature: 'foreign-legacy-actor-projection',
    reason: 'v0.18.18 on PostgreSQL cannot launch tasks after its one-click migration',
  },
  'v0.18.19': {
    signature: 'foreign-legacy-actor-projection',
    reason: 'v0.18.19 on PostgreSQL cannot launch tasks after its one-click migration',
  },
  // v0.19.0 / v0.19.1: the same refusal as v0.19.2, observed in release-upgrade nightly 41287876705.
  'v0.19.0': {
    signature: 'ownerless task mutation refused durable owner',
    reason:
      'v0.19.0 on PostgreSQL refuses its own human-gate task writes after one-click migration',
  },
  'v0.19.1': {
    signature: 'ownerless task mutation refused durable owner',
    reason:
      'v0.19.1 on PostgreSQL refuses its own human-gate task writes after one-click migration',
  },
  'v0.19.2': {
    signature: 'ownerless task mutation refused durable owner',
    reason:
      'v0.19.2 on PostgreSQL refuses its own human-gate task writes after one-click migration',
  },
  // v0.19.3 keeps v0.19.2's code path (the signature is in its source); its PG round was hidden by
  // the retained-asset download failure in that nightly.
  'v0.19.3': {
    signature: 'ownerless task mutation refused durable owner',
    reason:
      'v0.19.3 on PostgreSQL refuses its own human-gate task writes after one-click migration',
  },
}

const newHome = (): string => mkdtempSync(join(tmpdir(), SCENARIO_HOME_PREFIX))

/** The old release's own one-click move. It stays as it ends: in use, and not finalized. */
async function moveToPostgresql(
  driver: DaemonOptions,
  variant: ScenarioVariant,
  urlEnv: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<NonNullable<ScenarioManifest['postgresql']>> {
  if (!driver.release.epoch1?.postgresql && !driver.release.epoch2)
    throw new Error(
      'RFC-349 one-click variant requires a release with PostgreSQL support (v0.18.18+)',
    )
  if (!urlEnv || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(urlEnv))
    throw new Error('postgresqlUrlEnv must name a configured environment variable')
  const url = env[urlEnv]
  if (!url) throw new Error(`Missing PostgreSQL fixture URL in ${urlEnv}`)
  const role = await inspectPostgresqlRole(url)
  if (variant === 'postgresql-restricted-role' && role.canCreateDatabase)
    throw new Error('Restricted-role variant requires NOSUPERUSER NOCREATEDB')
  // The old one-click migrate opens the SQLite source read-only, which cannot open a WAL
  // database without sidecars (RFC-398 S4, fixed only in the candidate). Give the old
  // binary the clean sidecars an idle connection leaves; the data bytes are unchanged.
  retainCleanSqliteSidecars(driver.home)
  const output = await oldCli(driver, [
    'db',
    'migrate',
    '--to',
    'postgresql',
    '--url-env',
    urlEnv,
    '--auto',
  ])
  writeJson(join(driver.home, 'release-upgrade-migrate-output.json'), { stdout: output })
  const migration = migrationManifest(driver.home)
  if (migration.phase !== 'accepting-writes')
    throw new Error('Old one-click migration did not reach accepting-writes')
  return { urlEnv, ...role, operationId: migration.operationId }
}

async function writeBackup(driver: DaemonOptions): Promise<string> {
  const printed = await oldCli(driver, ['backup'])
  const archive = /^backup written: (.+)$/m.exec(printed)?.[1]?.trim()
  if (archive === undefined || !existsSync(archive))
    throw new Error(`${driver.release.tag}: backup named no archive:\n${printed}`)
  return archive
}

/**
 * What the refusal of an older backup tells a person to do. An archive of the previous format holds
 * the database file itself, so unpacked it is a home; it has neither the key nor the files of the
 * runs.
 */
async function unpackBackup(archive: string, madeIn: string): Promise<string> {
  const home = newHome()
  await command(['tar', '-xzf', archive, '-C', home], { label: 'unpack the old backup' })
  // The last one is these tools' own note of the account they made.
  for (const name of ['secret.key', 'runs', 'release-upgrade-auth.json'])
    cpSync(join(madeIn, name), join(home, name), { recursive: true })
  return home
}

/** Seeds and stops old daemons only. Candidate assertions belong to RFC-398 verify.ts. */
export async function prepareScenario(options: ScenarioOptions): Promise<PreparedScenario> {
  const { variant } = options
  let home = options.home ? resolve(options.home) : newHome()
  mkdirSync(home, { recursive: true })
  if (readdirSync(home).length) throw new Error(`Scenario home must be empty: ${home}`)
  if (goesThroughOthers(variant) && !options.chain?.length)
    throw new Error(`${variant} requires at least one explicit intermediate release`)
  if (variant === 'old-backup' && !options.release.epoch1)
    throw new Error('old-backup unpacks an archive of the previous database format')
  const releases = [options.release, ...(goesThroughOthers(variant) ? options.chain! : [])]
  const refused = belowFloor(options.release) && releases.length === 1
  for (const release of releases)
    if (release.l2.unsupported) throw new Error(`${release.tag}: ${release.l2.unsupported}`)
  const git = await startGitServer(join(home, 'release-upgrade-git'))
  const binaries: BinaryEvidence[] = []
  const shutdowns: ScenarioManifest['shutdowns'] = []
  const seeds: SeedRound[] = []
  const shown: ShownRounds[] = []
  let daemon: OldDaemon | undefined
  let postgresql: ScenarioManifest['postgresql']
  let backup: ScenarioManifest['backup']
  let candidateEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    AGENT_WORKFLOW_HOME: home,
  }
  /** One release serves the home once: it seeds a round, shows what there is, and stops. */
  const serve = async (
    driver: DaemonOptions,
    round: string,
    limits?: Parameters<typeof seedRound>[3],
  ): Promise<ShownRounds> => {
    daemon = await startOldDaemon(driver)
    const client = new ReleaseClient(daemon)
    seeds.push(await seedRound(client, git, round, limits))
    const projections = await captureProjections(
      client,
      seeds,
      driver.release,
      backup && { otherHomes: [backup.madeIn] },
    )
    candidateEnv = daemon.env
    await daemon.stop()
    if (!postgresql) removeCleanSqliteSidecars(driver.home)
    shutdowns.push({
      tag: driver.release.tag,
      method: daemon.shutdownMethod,
      sqliteCheckpointValidated: !postgresql,
    })
    daemon = undefined
    return { release: driver.release, seeds: [...seeds], projections }
  }
  try {
    for (const [index, release] of releases.entries()) {
      const binary = await resolveBinary(release, options.binaryOptions)
      binaries.push(binary)
      const driver: DaemonOptions = {
        home,
        release,
        binary,
        stubPath: options.stubPath,
        cacheDir: options.binaryOptions?.cacheDir,
        env: options.env,
      }
      // The first release writes the backup and makes the move; the others find the home where it
      // left it.
      const backsUp = index === 0 && (refused || variant === 'old-backup')
      const moves = index === 0 && variant.startsWith('postgresql')
      let last = await serve(
        driver,
        `round-${index}`,
        // v0.18.18–v0.19.2 grant `users:presence` to every new regular user. Their own `backup` and
        // their own one-click migration then reject that row ("logical database codec rejected
        // invalid JSON at user_permission_grants.permission"). A later round creates the user.
        backsUp || moves
          ? {
              deferUsers: `${release.tag} rejects the users:presence grant it writes for a regular user when it backs up or moves its database`,
            }
          : {},
      )
      if (backsUp) backup = { archive: await writeBackup(driver), madeIn: home }
      if (moves) {
        postgresql = await moveToPostgresql(driver, variant, options.postgresqlUrlEnv, candidateEnv)
        const knownTaskDefect = OLD_POSTGRESQL_TASK_DEFECTS[release.tag]
        last = await serve(driver, 'postgresql-live', knownTaskDefect ? { knownTaskDefect } : {})
        // Reading raw manifest is deliberate: CLI status refreshes firstLiveWriteAt.
        if (migrationManifest(home).phase !== 'accepting-writes')
          throw new Error('Scenario must leave RFC-349 un-finalized')
      }
      shown.push(last)
      if (index === 0 && variant === 'old-backup')
        home = await unpackBackup(backup!.archive, backup!.madeIn)
    }
    if (variant === 'sqlite-no-sidecar') removeCleanSqliteSidecars(home)
    else if (!postgresql) retainCleanSqliteSidecars(home)
    for (const entry of shown.slice(0, -1))
      writeJson(
        join(home, `release-upgrade-api-before-${entry.release.tag}.json`),
        entry.projections,
      )
    const projectionFile = join(home, 'release-upgrade-api-before.json')
    writeJson(projectionFile, shown.at(-1)!.projections)
    const manifest: ScenarioManifest = {
      formatVersion: 1,
      variant,
      home,
      releases: releases.map((release) => release.tag),
      binaries,
      shutdowns,
      seeds,
      projectionFile,
      git: { root: git.root, repository: git.repository, remoteUrl: git.remoteUrl },
      ...(postgresql ? { postgresql } : {}),
      ...(backup ? { backup } : {}),
      candidateWork: refused
        ? ['start candidate against this home: it must refuse', 'compare the home and database']
        : [
            'start candidate against this home',
            'compare API projections',
            'resume pending reviews and questions',
            'run a new task to done',
            'restart and doctor',
          ],
    }
    writeJson(join(home, 'release-upgrade-scenario.json'), manifest)
    return {
      manifest,
      shown,
      resumable: variant === 'old-backup' ? seeds.slice(1) : seeds,
      git,
      env: candidateEnv,
      dispose: () => git.stop(),
    }
  } catch (error) {
    let failure = error
    try {
      if (daemon) {
        const message = error instanceof Error ? error.message : String(error)
        failure = new Error(await daemon.describeFailure(message), { cause: error })
        await daemon.stop()
      }
    } finally {
      await git.stop()
    }
    throw failure
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      tag: { type: 'string' },
      variant: { type: 'string', default: 'sqlite' },
      home: { type: 'string' },
      'postgresql-url-env': { type: 'string' },
      chain: { type: 'string' },
      'no-tag-build': { type: 'boolean', default: false },
    },
  })
  const registry = readRegistry()
  const lookup = (tag: string | undefined) => {
    const release = registry.releases.find((entry) => entry.tag === tag)
    if (!release) throw new Error(`Unknown --tag ${tag}`)
    return release
  }
  if (!(VARIANTS as readonly string[]).includes(values.variant!))
    throw new Error(`Unknown variant: ${values.variant}`)
  const scenario = await prepareScenario({
    release: lookup(values.tag),
    variant: values.variant as ScenarioVariant,
    home: values.home,
    postgresqlUrlEnv: values['postgresql-url-env'],
    chain: values.chain?.split(',').map(lookup),
    binaryOptions: { allowTagBuild: !values['no-tag-build'] },
  })
  console.log(JSON.stringify(scenario.manifest, null, 2))
  await scenario.dispose()
}
