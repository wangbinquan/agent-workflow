// RFC-398: these checks are also run by the workflows before real binary verification.
//
// RFC-749: upgrading is supported from v0.20.0 on. Of the older releases the newest one runs, to
// prove that its home is refused and unchanged and that the way through v0.20.1 works. What only a
// direct upgrade of an older home needed is gone: the presence grant and the gitignore commit as
// accepted differences, the statements of a refused database creation, the shards of `l1-start`,
// the binaries kept in a draft release.
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import {
  assertCandidateHeadUsed,
  assertExpectedStartupFailure,
  assertOlderProgram,
  assertRecorded,
  applyDocumentedConversions,
  assertProjectionEqual,
  buildVerificationCases,
  candidateSchemaVersion,
  checkoutSchemaVersion,
  directOpenApplies,
  directOpenLabel,
  halfwayStop,
  halfwayVersion,
  hasFailed,
  intermediatesFor,
  judgeNegativeControl,
  plannedVariants,
  postgresqlReopenApplies,
  postgresqlReopenLabel,
  readSqliteSchemaVersion,
  recordCheck,
  REFUSAL,
  reopensUpgradedDatabase,
  requiredReopenAssertions,
  resolveCandidateRef,
  selectReleases,
  verifyRefusal,
} from '../../scripts/release-upgrade/verify'
import type { VerificationResult } from '../../scripts/release-upgrade/verify'
import { spawnSync } from 'node:child_process'
import { OLD_POSTGRESQL_TASK_DEFECTS, VARIANTS } from '../../scripts/release-upgrade/scenario'
import { captureProjections, runNewTask } from '../../scripts/release-upgrade/lib/client'
import type { ReleaseClient, SeedRound } from '../../scripts/release-upgrade/lib/client'
import type { GitFixtureServer } from '../../scripts/release-upgrade/lib/git-server'
import type { Json, ReleaseEntry, Row } from '../../scripts/release-upgrade/lib/model'
import { DaemonStartError, startOldDaemon } from '../../scripts/release-upgrade/lib/daemon'
import type { DaemonOptions } from '../../scripts/release-upgrade/lib/daemon'
import {
  backupBelowFloor,
  UPGRADE_FLOOR,
} from '../../packages/backend/src/modules/system-operations/domain/epochSwitch/upgradeFloor'
import {
  explainLockfileRefusal,
  isPreWindowsOutfileStat,
  lockfileDrift,
  tagSourceArchive,
} from '../../scripts/release-upgrade/lib/binaries'
import { changedFiles, homeState } from '../../scripts/release-upgrade/lib/home-state'
import {
  recordedSchemaVersion,
  schemaHistoryStopSql,
} from '../../scripts/release-upgrade/lib/postgresql'
import { FIXTURES, REPO_ROOT, readRegistry, sha256 } from '../../scripts/release-upgrade/lib/io'
import {
  belowFloor,
  buildsToRun,
  nativePlatform,
  releasesToRun,
} from '../../scripts/release-upgrade/lib/model'
import { candidatePreMigrationCopy } from '../../scripts/release-upgrade/verify'
import {
  l1StartFiles,
  l1StartChildEnv,
  nightlyMatrix,
  previousPublishedRelease,
  requireSeedCoverage,
} from './release-upgrade'
import type { BuildCoverage, CoverageLedger } from '../../scripts/release-upgrade/lib/seed-model'
import {
  buildSeedDatabase,
  readApprovedExemptions,
} from '../../scripts/release-upgrade/lib/seed-ledger'

test('a refusal counts only with a seeded home, a real exit of the candidate and the sentence itself', () => {
  const failure = (
    started = true,
    code: number | null = 1,
    output: string = REFUSAL,
    timedOut = false,
  ) =>
    new DaemonStartError('fixture failure', started, code, output, '/tmp/candidate.log', timedOut)
  expect(() => assertExpectedStartupFailure(failure(), true, REFUSAL)).not.toThrow()
  for (const invalid of [
    // A candidate that came up after all leaves no error behind.
    undefined,
    new Error('asset download failed'),
    failure(false),
    failure(true, null),
    failure(true, 0),
    failure(true, 1, 'different failure'),
    failure(true, 1, REFUSAL, true),
  ])
    expect(() => assertExpectedStartupFailure(invalid, true, REFUSAL)).toThrow()
  expect(() => assertExpectedStartupFailure(failure(), false, REFUSAL)).toThrow()
})

test('the negative control needs an ordinary case that ends with the refusal, not one that passes or fails otherwise', () => {
  const result = (changes: Partial<VerificationResult>): VerificationResult => ({
    tag: 'v0.19.2',
    variant: 'sqlite',
    status: 'failed',
    reason: `candidate exited 1: ${REFUSAL}`,
    oldHomeSeeded: true,
    candidateStarted: true,
    assertions: [],
    durationMs: 1,
    ...changes,
  })
  expect(judgeNegativeControl(result({}))).toMatchObject({
    status: 'expected-failure',
    signature: REFUSAL,
  })
  expect(judgeNegativeControl(result({ status: 'skipped' })).status).toBe('skipped')
  for (const wrong of [
    result({ status: 'passed', reason: undefined }),
    result({ reason: 'candidate exited 1: port in use' }),
    result({ oldHomeSeeded: false }),
    result({ candidateStarted: false }),
  ]) {
    const judged = judgeNegativeControl(wrong)
    expect(judged.status).toBe('failed')
    expect(judged.reason).toContain('did not end with the refusal')
  }
})

// Nothing else tells the workflow that a case failed: `publish` waits for the job, the job for this exit code.
test('a failed case and a run that broke off end the verifier with 1, and the release workflow takes that as it is', () => {
  const results = (...all: VerificationResult['status'][]) => ({
    results: all.map((status) => ({ status })),
  })
  expect(hasFailed(results('passed', 'skipped', 'expected-failure'))).toBe(false)
  expect(hasFailed(results('passed', 'failed', 'passed'))).toBe(true)
  expect(hasFailed({ ...results('passed'), fatal: 'Supply --candidate' })).toBe(true)

  const folder = mkdtempSync(join(tmpdir(), 'aw-upgrade-exit-'))
  try {
    const summary = join(folder, 'summary.json')
    const run = spawnSync(
      process.execPath,
      ['scripts/release-upgrade/verify.ts', '--summary', summary],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
    expect(JSON.parse(readFileSync(summary, 'utf8'))).toMatchObject({
      fatal: 'Supply --candidate',
    })
    expect(run.status).toBe(1)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }

  const { jobs } = parse(
    readFileSync(new URL('../workflows/release.yml', import.meta.url), 'utf8'),
  ) as { jobs: Record<string, { steps: { run?: string }[] }> }
  const gate = jobs['upgrade-gate']!
  const verifies = gate.steps.find((step) => step.run?.includes('verify.ts --candidate'))!
  for (const part of [gate, verifies]) expect(part).not.toHaveProperty('continue-on-error')
  expect(verifies.run).toStartWith('set -euo pipefail\n')
  // The verifier is the last command of its step, and nothing on its line answers in its place.
  const last = verifies
    .run!.replaceAll(/\\\n\s*/g, '')
    .trimEnd()
    .split('\n')
    .at(-1)!
  expect(last).toStartWith('bun scripts/release-upgrade/verify.ts ')
  expect(last).not.toMatch(/[|&;]/)
})

test('an older release is tried as it is and through the release the refusal names, a newer one directly', () => {
  const older = { tag: 'v0.19.2' }
  const newer = { tag: 'v0.20.0' }
  expect(plannedVariants(older, { nightly: false, linux: true })).toEqual(['sqlite', 'chain'])
  expect(plannedVariants(older, { nightly: false, linux: false })).toEqual(['sqlite', 'chain'])
  expect(plannedVariants(older, { nightly: true, linux: true })).toEqual([
    'sqlite',
    'postgresql',
    'chain',
    'postgresql-chain',
    'old-backup',
  ])
  for (const nightly of [true, false]) {
    expect(plannedVariants(newer, { nightly, linux: true })).toEqual([
      'sqlite',
      'sqlite-no-sidecar',
      'postgresql',
      'postgresql-restricted-role',
      'chain',
    ])
    // Neither the macOS nor the Windows runner has a PostgreSQL server.
    expect(plannedVariants(newer, { nightly, linux: false })).toEqual([
      'sqlite',
      'sqlite-no-sidecar',
    ])
  }
})

test('an older home keeps going through v0.20.1 when later releases exist; a newer one goes through the latest', () => {
  const registry = readRegistry()
  const through = registry.releases.find((release) => release.tag === 'v0.20.1')!
  const later = { ...through, tag: 'v0.99.0' }
  const grown = { ...registry, releases: [...registry.releases, later] }
  const via = (tag: string, variant: Parameters<typeof intermediatesFor>[2], chainTag?: string) =>
    intermediatesFor(
      grown,
      grown.releases.find((release) => release.tag === tag)!,
      variant,
      chainTag,
    ).map((release) => release.tag)
  for (const variant of ['chain', 'postgresql-chain', 'old-backup'] as const)
    expect(via('v0.19.2', variant)).toEqual(['v0.20.1'])
  expect(via('v0.20.0', 'chain')).toEqual(['v0.99.0'])
  expect(via('v0.19.2', 'chain', 'v0.20.0')).toEqual(['v0.20.0'])
  // Nothing lies between the latest release and the candidate, and a direct case has nobody between.
  expect(via('v0.99.0', 'chain')).toEqual([])
  expect(via('v0.19.2', 'sqlite')).toEqual([])
  expect(() => via('v0.19.2', 'chain', 'v0.20.99')).toThrow('Unregistered intermediate release')
})

test('the homes the candidate has to refuse are the older ones that nothing serves before it; the negative control expects none', async () => {
  const registry = readRegistry()
  const refused = async (negativeControl: boolean) => {
    const { cases } = await buildVerificationCases({
      registry,
      releases: selectReleases(registry, 'gate'),
      variants: (release) => plannedVariants(release, { nightly: true, linux: true }),
      candidate: {
        path: '/fixture/candidate',
        tag: 'candidate',
        commit: 'local',
        platform: 'linux-x86_64',
        kind: 'local-candidate',
        evidenceLevel: 3,
        sha256: 'fixture',
        verification: 'candidate-sha256',
      },
      protocol: registry.releases.at(-1)!,
      candidateSource: {},
      binaryOptions: {},
      negativeControl,
    })
    expect(cases.length).toBeGreaterThan(5)
    return cases
      .filter((entry) => entry.refuses)
      .map(({ release, variant }) => [release.tag, variant])
  }
  expect(await refused(false)).toEqual([
    ['v0.19.2', 'sqlite'],
    ['v0.19.2', 'postgresql'],
  ])
  expect(await refused(true)).toEqual([])
})

test('a refused home counts as changed when a single file is new, gone or different', () => {
  const home = mkdtempSync(join(tmpdir(), 'aw-home-state-'))
  try {
    mkdirSync(join(home, 'skills', 'one'), { recursive: true })
    mkdirSync(join(home, 'logs'))
    writeFileSync(join(home, 'db.sqlite'), 'pages')
    writeFileSync(join(home, 'db.sqlite-wal'), 'frames')
    writeFileSync(join(home, 'config.json'), '{}')
    writeFileSync(join(home, 'skills', 'one', 'SKILL.md'), 'text')
    const before = homeState(home)
    expect(Object.keys(before)).toEqual([
      'config.json',
      'db.sqlite',
      'db.sqlite-wal',
      'skills/one/SKILL.md',
    ])

    // What a refusing program may write, and the notes of these tools.
    for (const name of [
      join('logs', 'daemon.log'),
      '.daemon.lock',
      '.daemon.info',
      '.daemon.control',
      'db.sqlite-shm',
      'release-upgrade-scenario.json',
    ])
      writeFileSync(join(home, name), 'written')
    expect(changedFiles(before, homeState(home))).toEqual([])

    writeFileSync(join(home, 'db.sqlite-wal'), 'more frames')
    unlinkSync(join(home, 'skills', 'one', 'SKILL.md'))
    symlinkSync('elsewhere', join(home, 'skills', 'one', 'SKILL.md'))
    unlinkSync(join(home, 'config.json'))
    writeFileSync(join(home, 'secret.key'), 'key')
    expect(changedFiles(before, homeState(home))).toEqual([
      'config.json',
      'db.sqlite-wal',
      'secret.key',
      'skills/one/SKILL.md',
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// The gate alone shows with released programs that a refused home keeps every byte. Here a small script plays the candidate,
// says each sentence, and once does the one thing more that the case has to notice.
test('a refusal passes when every command refuses and the home is as it was, and on no other terms', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'aw-upgrade-refusal-'))
  const release = readRegistry().releases.find((entry) => entry.tag === 'v0.19.2')!
  // No script ever starts the runtime, but the driver looks for it, and compiles its adapter when there is none.
  const shim = join(
    folder,
    'cache/runtime-shim',
    nativePlatform(),
    sha256(readFileSync(join(REPO_ROOT, 'scripts/release-upgrade/lib/runtime-shim.ts'))),
  )
  mkdirSync(shim, { recursive: true })
  writeFileSync(join(shim, 'opencode'), '')
  writeFileSync(join(folder, 'stub'), '')

  const refuse = async (name: string, command = '', does = '') => {
    const home = join(folder, name)
    mkdirSync(home)
    writeFileSync(join(home, 'db.sqlite'), 'pages')
    const path = join(folder, `${name}.ts`)
    writeFileSync(
      path,
      `#!${process.execPath}
import { writeFileSync } from 'node:fs'
const command = process.argv.slice(2).join(' ')
if (command.startsWith(${JSON.stringify(command)})) {
  ${does}
}
console.error(command === 'restore own-backup.tar.gz --yes'
  ? ${JSON.stringify(backupBelowFloor(UPGRADE_FLOOR, 'old-sqlite'))}
  : ${JSON.stringify(REFUSAL)})
process.exit(1)
`,
    )
    chmodSync(path, 0o755)
    const driver: DaemonOptions = {
      home,
      release,
      binary: {
        path,
        tag: 'candidate',
        commit: release.commit,
        platform: nativePlatform(),
        kind: 'local-candidate',
        evidenceLevel: 1,
        sha256: sha256(readFileSync(path)),
        verification: 'candidate-sha256',
      },
      stubPath: join(folder, 'stub'),
      cacheDir: join(folder, 'cache'),
    }
    const result: VerificationResult = {
      tag: release.tag,
      variant: 'sqlite',
      status: 'failed',
      oldHomeSeeded: true,
      candidateStarted: true,
      assertions: [],
      durationMs: 0,
    }
    await verifyRefusal(result, {
      release,
      driver,
      fixture: undefined,
      ownBackup: 'own-backup.tar.gz',
      start: (logName) => startOldDaemon({ ...driver, logName }),
    })
    return result
  }

  try {
    expect(await refuse('as-it-should')).toMatchObject({
      status: 'passed',
      assertions: [
        'start-refused',
        'migrate-refused',
        'doctor-refused',
        'user-list-refused',
        'db-migration-auto-refused',
        'own-backup-refused',
        'home-and-database-unchanged',
      ],
    })
    for (const [name, command, does, reason] of [
      ['writes-at-start', 'start', `writeFileSync('db.sqlite', 'others')`, 'changed: db.sqlite'],
      ['writes-at-restore', 'restore', `writeFileSync('new.json', '{}')`, 'changed: new.json'],
      ['says-nothing', 'doctor', `process.exit(1)`, '`doctor` did not refuse'],
      ['goes-on', 'user list', `process.exit(0)`, '`user list` did not refuse: it succeeded'],
    ] as const)
      await expect(refuse(name, command, does)).rejects.toThrow(reason)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}, 60_000)

test('projections preserve source fields, values and populations while accepting additional candidate fields', () => {
  const before = [
    { id: 'a', body: 'original' },
    { id: 'b', body: 'second' },
  ]
  expect(() =>
    assertProjectionEqual(before, [
      { id: 'b', body: 'second', extra: 1 },
      { id: 'a', body: 'original' },
    ]),
  ).not.toThrow()
  for (const after of [
    [{ id: 'a', body: 'original' }],
    [{ id: 'a', body: 'changed' }, before[1]!],
    [{ id: 'a' }, before[1]!],
    [before[0]!, before[0]!],
  ])
    expect(() => assertProjectionEqual(before, after)).toThrow()
})

// RFC-744: an answered review has two outputs. Matching by node run alone refused every upgraded database once the seeded
// reviews were done, although the older program and the candidate answered the same rows.
test('outputs of one node run are compared port by port', () => {
  const before = [
    { nodeRunId: 'r1', port: 'approval_meta', value: 'approved' },
    { nodeRunId: 'r1', port: 'approved_doc', value: 'text' },
    { nodeRunId: 'r2', port: 'approved_doc', value: 'other' },
  ]
  expect(() => assertProjectionEqual(before, [before[2]!, before[1]!, before[0]!])).not.toThrow()
  for (const after of [
    [before[0]!, { ...before[1]!, value: 'changed' }, before[2]!],
    [before[0]!, before[0]!, before[2]!],
    [before[0]!, { ...before[1]!, port: 'renamed' }, before[2]!],
  ])
    expect(() => assertProjectionEqual(before, after)).toThrow()
  // Only for want of an ID: a row that has one is the same row on another port.
  expect(() => assertProjectionEqual([{ id: 'x', port: 'a' }], [{ id: 'x', port: 'b' }])).toThrow(
    '$[x].port: expected "a", received "b"',
  )
})

test('schedule repoUrl is accepted as cachedRepoId only when the candidate resolves the same URL', () => {
  const url = 'http://127.0.0.1:1/git/business'
  const before = {
    schedules: [{ id: 's1', launchPayload: { workflowId: 'w', repoUrl: url, ref: 'main' } }],
  }
  const after = {
    schedules: [{ id: 's1', launchPayload: { workflowId: 'w', cachedRepoId: 'r1', ref: 'main' } }],
  }
  const documented = applyDocumentedConversions(before, after, [{ id: 'r1', urlRedacted: url }])
  expect(documented.proofs).toEqual(['schedule-repo-url-as-cached-repo:s1'])
  expect(() => assertProjectionEqual(documented.collections, after)).not.toThrow()
  // The source projection itself is untouched (it is the recorded evidence).
  expect(before.schedules[0]!.launchPayload.repoUrl).toBe(url)
  expect(() =>
    applyDocumentedConversions(before, after, [{ id: 'r1', urlRedacted: 'http://other/x' }]),
  ).toThrow('does not resolve')
  expect(() => applyDocumentedConversions(before, after, [])).toThrow('does not resolve')
  // A candidate that simply dropped the field is still data loss.
  const dropped = { schedules: [{ id: 's1', launchPayload: { workflowId: 'w', ref: 'main' } }] }
  const unchanged = applyDocumentedConversions(before, dropped, [{ id: 'r1', urlRedacted: url }])
  expect(unchanged.proofs).toEqual([])
  expect(() => assertProjectionEqual(unchanged.collections, dropped)).toThrow(
    'repoUrl: source field is missing',
  )
})

test('an older workflow definition is compared after the published format migration', () => {
  const definition = { $schema_version: 6, inputs: [], nodes: [], edges: [] }
  const before = { workflows: [{ id: 'w1', definition }] }
  const migrated = { workflows: [{ id: 'w1', definition: { ...definition, $schema_version: 7 } }] }
  const documented = applyDocumentedConversions(before, migrated, [])
  expect(documented.proofs).toEqual(['workflow-definition-format:w1:v6->v7'])
  expect(() => assertProjectionEqual(documented.collections, migrated)).not.toThrow()
  // Anything beyond the format migration is still a value change.
  const changed = {
    workflows: [{ id: 'w1', definition: { ...definition, $schema_version: 7, nodes: [{}] } }],
  }
  expect(() =>
    assertProjectionEqual(applyDocumentedConversions(before, changed, []).collections, changed),
  ).toThrow()
})

test('published predecessor lookup excludes draft, withdrawn tags and the candidate itself', () => {
  expect(
    previousPublishedRelease(
      [
        { tag_name: 'v0.19.4', draft: true, prerelease: false },
        { tag_name: 'v0.19.2', draft: false, prerelease: false },
        { tag_name: 'v0.18.19', draft: false, prerelease: false },
      ],
      'v0.19.4',
    ),
  ).toBe('v0.19.2')
})

test('published prereleases participate in predecessor coverage in semver order', () => {
  const releases = [
    { tag_name: 'v0.19.2', draft: false, prerelease: false },
    { tag_name: 'v0.19.4-rc.2', draft: false, prerelease: true },
    { tag_name: 'v0.19.4-rc.10', draft: false, prerelease: true },
    { tag_name: 'v0.19.4', draft: false, prerelease: false },
  ]
  expect(previousPublishedRelease(releases, 'v0.19.4')).toBe('v0.19.4-rc.10')
  expect(previousPublishedRelease(releases, 'v0.19.4-rc.10')).toBe('v0.19.4-rc.2')
  expect(previousPublishedRelease(releases, 'v0.19.4-rc.1')).toBe('v0.19.2')
  expect(() => previousPublishedRelease(releases, 'main')).toThrow()
})

test('missing, partial, stale and unapproved seed coverage fail release preflight', () => {
  const registry = readRegistry()
  const release = registry.releases.at(-1)!
  const build = {
    buildKey: release.buildKey,
    tags: [release.tag],
    epoch: release.epoch2 ? (2 as const) : (1 as const),
    tables: [
      { table: 'agents', rows: 1, coverage: 'curated' as const, sources: ['fixture'] },
      { table: 'users', rows: 2, coverage: 'curated' as const, sources: ['fixture'] },
    ],
    failures: [],
  }
  const ledger: CoverageLedger = {
    formatVersion: 1,
    evidence: 'receipt-and-seed-sqlite-reconstruction',
    exemptions: [],
    builds: [build],
  }
  const rebuilt = (value: BuildCoverage) => () => value
  expect(() => requireSeedCoverage(registry, ledger, release.tag, rebuilt(build))).not.toThrow()
  expect(() => requireSeedCoverage(registry, ledger, 'v99.99.99', rebuilt(build))).toThrow()
  expect(() =>
    requireSeedCoverage(registry, { ...ledger, builds: [] }, release.tag, rebuilt(build)),
  ).toThrow()
  // A whole table entry dropped from the committed ledger (the rebuild still enumerates it).
  expect(() =>
    requireSeedCoverage(
      registry,
      { ...ledger, builds: [{ ...build, tables: [build.tables[0]!] }] },
      release.tag,
      rebuilt(build),
    ),
  ).toThrow('differs from the rebuilt build')
  // Seeds deleted while the committed ledger still claims rows.
  expect(() =>
    requireSeedCoverage(
      registry,
      ledger,
      release.tag,
      rebuilt({
        ...build,
        tables: [build.tables[0]!, { table: 'users', rows: 0, coverage: 'missing', sources: [] }],
      }),
    ),
  ).toThrow('differs from the rebuilt build')
  const missing = {
    ...build,
    tables: [{ table: 'agents', rows: 0, coverage: 'missing' as const, sources: [] }],
  }
  expect(() =>
    requireSeedCoverage(registry, { ...ledger, builds: [missing] }, release.tag, rebuilt(missing)),
  ).toThrow('incomplete seed coverage')
  const unapproved = {
    ...build,
    tables: [
      {
        table: 'agents',
        rows: 0,
        coverage: 'exempt' as const,
        sources: [],
        exemption: 'unapproved',
      },
    ],
  }
  expect(() =>
    requireSeedCoverage(
      registry,
      { ...ledger, builds: [unapproved] },
      release.tag,
      rebuilt(unapproved),
    ),
  ).toThrow('incomplete seed coverage')
})

test('the committed ledger equals a real rebuild of the latest registered release', () => {
  const registry = readRegistry()
  const release = registry.releases.at(-1)!
  const ledger = JSON.parse(readFileSync(join(FIXTURES, 'coverage.json'), 'utf8')) as CoverageLedger
  const root = mkdtempSync(join(tmpdir(), 'aw-release-seed-test-'))
  try {
    expect(() =>
      requireSeedCoverage(registry, ledger, release.tag, (representative) =>
        buildSeedDatabase(representative, join(root, representative.tag), {
          exemptions: readApprovedExemptions(),
        }),
      ),
    ).not.toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 120_000)

test('the nightly matrix runs every release that has something to prove on Linux and the gate on the other systems', () => {
  const registry = readRegistry()
  const matrix = nightlyMatrix(registry, false).include
  const linux = matrix.filter((job) => job.os === 'ubuntu-latest')
  expect(linux.map((job) => job.shard)).toEqual(registry.nightlyShards.map((shard) => shard.id))
  for (const shard of registry.nightlyShards)
    expect(selectReleases(registry, 'nightly', undefined, shard.id).map((r) => r.tag)).toEqual(
      shard.tags,
    )
  // What an older release has to show differs from a newer one; a job must not name it for both.
  expect(new Set(matrix.map((job) => job.variants))).toEqual(new Set(['']))
  expect(linux.every((job) => job.needsPg)).toBe(true)
  const others = matrix.filter((job) => job.os !== 'ubuntu-latest')
  expect(others.map(({ os, selection, needsPg }) => ({ os, selection, needsPg }))).toEqual([
    { os: 'macos-latest', selection: 'gate', needsPg: false },
    { os: 'windows-latest', selection: 'gate', needsPg: false },
  ])
  expect(() => selectReleases(registry, 'nightly', undefined, 'absent')).toThrow()
  // A release that no job runs, and one that two jobs run.
  const [first, ...rest] = registry.nightlyShards
  expect(() => nightlyMatrix({ ...registry, nightlyShards: rest }, false)).toThrow('exactly once')
  expect(() =>
    nightlyMatrix({ ...registry, nightlyShards: [first!, ...registry.nightlyShards] }, false),
  ).toThrow('exactly once')
})

test('the negative control runs the refused gate release on every system and nothing else', () => {
  expect(nightlyMatrix(readRegistry(), true).include).toEqual([
    {
      os: 'ubuntu-latest',
      id: 'linux-negative-control',
      selection: 'gate',
      shard: '',
      tags: 'v0.19.2',
      variants: 'sqlite,sqlite-no-sidecar,postgresql',
      needsPg: true,
    },
    ...['macos-latest', 'windows-latest'].map((os) => ({
      os,
      id: os,
      selection: 'gate',
      shard: '',
      tags: 'v0.19.2',
      variants: 'sqlite,sqlite-no-sidecar',
      needsPg: false,
    })),
  ])
})

test('the L1 nightly starts every build from the floor on with both providers, in one job', () => {
  const registry = readRegistry()
  const files = l1StartFiles(registry)
  const comingUp = buildsToRun(registry).filter((build) =>
    build.tags.some((tag) => !belowFloor({ tag })),
  )
  expect(comingUp.length).toBeGreaterThan(0)
  expect(new Set(files).size).toBe(files.length)
  for (const provider of ['sqlite', 'postgresql'])
    expect(files.filter((file) => file.endsWith(`-${provider}.test.ts`))).toHaveLength(
      comingUp.length,
    )
  // A new release whose build has no file yet, and a file whose build nobody runs any more.
  const newest = releasesToRun(registry.releases).at(-1)!
  expect(() =>
    l1StartFiles({
      ...registry,
      releases: [...registry.releases, { ...newest, tag: 'v0.99.0' }],
      l1Builds: [
        ...registry.l1Builds,
        {
          buildKey: 'unwritten',
          representative: 'v0.99.0',
          tags: ['v0.99.0'],
          providers: ['sqlite', 'postgresql'],
        },
      ],
    }),
  ).toThrow('every build that runs')
  expect(() => l1StartFiles({ ...registry, l1Builds: registry.l1Builds.slice(0, -1) })).toThrow(
    'every build that runs',
  )
  const workflow = parse(
    readFileSync(new URL('../workflows/release-upgrade-nightly.yml', import.meta.url), 'utf8'),
  )
  const job = workflow.jobs['l1-start']
  expect(job.needs).toBe('plan')
  expect(job['runs-on']).toBe('ubuntu-latest')
  expect(job.if).toBeUndefined()
  expect(job.strategy).toBeUndefined()
  const steps = job.steps as {
    uses?: string
    run?: string
    id?: string
    if?: string
    with?: Record<string, unknown>
    env?: Record<string, string>
  }[]
  expect(steps.find((s) => s.uses === 'actions/checkout@v5')?.with).toEqual({
    ref: '${{ needs.plan.outputs.tools-ref }}',
    'fetch-depth': 1,
  })
  expect(steps.find((s) => s.uses === 'oven-sh/setup-bun@v2')?.with?.['bun-version']).toBe('1.4.3')
  expect(steps.find((s) => s.uses === 'actions/cache@v6')?.with?.path).toBe('~/.bun/install/cache')
  expect(JSON.stringify(steps)).not.toContain('AW_BACKEND_CLI_BINARY')
  const start = steps.findIndex(
    (s) =>
      s.id === 'postgres' &&
      typeof s.run === 'string' &&
      s.run.includes('bash .github/scripts/ci-postgresql-service.sh start awtest'),
  )
  const run = steps.findIndex((s) => s.run === 'bun .github/scripts/release-upgrade.ts l1-start')
  const upload = steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'))
  expect(upload?.with?.name).toBe('release-upgrade-l1-start')
  const stop = steps.findIndex(
    (s) => s.run === 'bash .github/scripts/ci-postgresql-service.sh stop',
  )
  expect(start).toBeGreaterThan(0)
  expect(run).toBeGreaterThan(start)
  expect(stop).toBeGreaterThan(run)
  expect(steps[run]!.if).toBeUndefined()
  // RFC-359 W8: AW_TEST_PROVIDERS stays out of workflows (default = both providers); the
  // runner pins both for every child, asserted with the runner below.
  expect(steps[run]!.env).toEqual({
    AW_TEST_POSTGRESQL_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/awtest',
    AW_RELEASE_UPGRADE_MODE: 'start',
  })
  expect(steps[stop]!.if).toBe(
    "always() && steps.postgres.outcome != '' && steps.postgres.outcome != 'skipped'",
  )
})

test('L1 start children run both providers in start mode even when the caller narrowed', () => {
  expect(
    l1StartChildEnv({
      AW_TEST_PROVIDERS: 'sqlite',
      AW_RELEASE_UPGRADE_MODE: 'in-process',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      AW_TEST_POSTGRESQL_URL: 'postgresql://ci/awtest',
    }),
  ).toEqual({
    AW_TEST_PROVIDERS: 'sqlite,postgresql',
    AW_RELEASE_UPGRADE_MODE: 'start',
    AW_TEST_POSTGRESQL_URL: 'postgresql://ci/awtest',
  })
})

test('release re-runs have no public asset mutation before all upgrade gates pass', () => {
  const workflow = parse(readFileSync(new URL('../workflows/release.yml', import.meta.url), 'utf8'))
  expect(workflow.jobs.publish.needs).toEqual(['build', 'upgrade-gate', 'macos-e2e-evidence'])
  for (const name of ['build', 'upgrade-gate', 'macos-e2e-evidence']) {
    expect(JSON.stringify(workflow.jobs[name])).not.toContain('gh release upload')
    expect(JSON.stringify(workflow.jobs[name])).not.toContain('--draft=false')
  }
  const create = workflow.jobs['create-release'].steps[0].run as string
  expect(create.indexOf('gh release view')).toBeLessThan(create.indexOf('gh release create'))
  expect(create).toContain('exit 0')
  const publish = JSON.stringify(workflow.jobs.publish.steps)
  expect(publish.indexOf('gh release upload')).toBeLessThan(publish.indexOf('--draft=false'))
})

// Release-upgrade nightly 41287876705: v0.15.0 / v0.15.1 stub runs exited 3 ("prompt is missing the
// RFC-200 envelope nonce"). Those releases mint a run nonce but render bare prompts; the runner
// passes the nonce into the prompt only from v0.16.0. Pending gates follow the stored nonce
// (RFC-395 v2-run-null-nonce), the runtime shim's transport follows the prompt.
test('run nonce and prompt nonce are registered separately; the shim follows the prompt', () => {
  const caps = new Map(readRegistry().releases.map((r) => [r.tag, r.runtime.capabilities]))
  const pick = (tag: string) => {
    const c = caps.get(tag)!
    return { nonce: c.nonce, promptNonce: c.promptNonce }
  }
  expect(pick('v0.14.1')).toEqual({ nonce: false, promptNonce: false })
  expect(pick('v0.15.0')).toEqual({ nonce: true, promptNonce: false })
  expect(pick('v0.15.1')).toEqual({ nonce: true, promptNonce: false })
  expect(pick('v0.16.0')).toEqual({ nonce: true, promptNonce: true })
  for (const [tag, c] of caps)
    if (c.promptNonce) expect({ tag, nonce: c.nonce }).toEqual({ tag, nonce: true })
  const daemon = readFileSync(
    new URL('../../scripts/release-upgrade/lib/daemon.ts', import.meta.url),
    'utf8',
  )
  expect(daemon).toContain(
    "AW_RELEASE_LEGACY_ENVELOPE: options.release.runtime.capabilities.promptNonce ? '0' : '1'",
  )
})

// Release-upgrade nightly 41287876705 (Windows): under Git Bash `tar` is MSYS GNU tar, which cannot
// use a native `C:\…` path as `-C`; extraction runs in the archive directory instead.
test('tag-build extraction passes no native path to tar', () => {
  const binaries = readFileSync(
    new URL('../../scripts/release-upgrade/lib/binaries.ts', import.meta.url),
    'utf8',
  )
  expect(binaries).toContain("command(['tar', '-xf', '-'], { input: archive, cwd: scratch })")
  expect(binaries).not.toMatch(/\['tar',[^\]]*'-C'/)
})

/** The bytes of one regular file in a tar stream (git archive writes ustar plus a pax header). */
function tarMember(archive: Buffer, name: string): Buffer | null {
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) return null
    const member = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    const size = Number.parseInt(header.subarray(124, 136).toString('utf8').trim() || '0', 8)
    if (member === name) return archive.subarray(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return null
}

// Tags before RFC-254's .gitattributes carry no eol rule and `git archive` applies the Windows
// runner's `core.autocrlf=true`. The tag build must archive the committed bytes whatever the host's
// line-ending configuration. (Release-upgrade nightly 41303628365 blamed this CRLF for Bun's
// frozen-lockfile refusals; that was wrong, see the drift report test below.)
test('tag-build archives committed bytes under core.autocrlf=true', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'aw-tag-archive-'))
  try {
    const git = (...args: string[]) => {
      const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
      const signing = ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false']
      const result = spawnSync('git', [...identity, ...signing, ...args], { cwd: repo })
      if (result.status !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`)
      return result.stdout
    }
    const committed = '{\n  "lockfileVersion": 1,\n  "workspaces": {}\n}\n'
    git('init', '-q')
    writeFileSync(join(repo, 'bun.lock'), committed)
    git('add', 'bun.lock')
    git('commit', '-q', '-m', 'lock')
    git('tag', 'v9.9.9')
    // The windows-latest runner's global configuration, scoped to this repository.
    git('config', 'core.autocrlf', 'true')
    // Control: the plain archive reproduces the nightly's CRLF lockfile on this host too.
    expect(tarMember(git('archive', '--format=tar', 'v9.9.9'), 'bun.lock')?.toString()).toBe(
      committed.replaceAll('\n', '\r\n'),
    )
    expect(tarMember(await tagSourceArchive('v9.9.9', repo), 'bun.lock')?.toString()).toBe(
      committed,
    )
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

// Release-upgrade nightlies 41303628365 and 41363751171 (Windows): `bun install --frozen-lockfile`
// refused the v0.1.0, v0.10.0 and v0.16.3 lockfiles with "lockfile had changes". The first fix
// assumed CRLF, yet the LF archives were refused just the same, and Bun 1.3.13 accepts a CRLF
// bun.lock. A refusal now reports the lines a regenerated lockfile changes, so the diagnosis starts
// from evidence instead of a guess.
test('a frozen-lockfile refusal reports the lockfile drift', async () => {
  const tag = '{\n  "workspaces": {\n    "packages/a": {\n      "name": "a",\n    },\n  },\n}\n'
  const moved = tag.replace('"packages/a"', '"../../x/packages/a"')
  expect(lockfileDrift(tag, moved)).toEqual([
    'lockfile drift (tag → regenerated): 1 removed, 1 added',
    '- "    \\"packages/a\\": {"',
    '+ "    \\"../../x/packages/a\\": {"',
  ])
  // Invisible bytes stay visible; the same lines in another order are no drift.
  expect(lockfileDrift('a\nb\n', 'a\r\nb\n')).toEqual([
    'lockfile drift (tag → regenerated): 1 removed, 1 added',
    '- "a"',
    '+ "a\\r"',
  ])
  expect(lockfileDrift('a\nb\n', 'b\na\n')).toEqual([
    'lockfile drift: none (the regenerated lockfile has the same lines as the tag)',
  ])
  expect(lockfileDrift('x\ny\nz', 'w', 2)).toEqual([
    'lockfile drift (tag → regenerated): 3 removed, 1 added',
    '- "x"',
    '- "y"',
    '  … 1 more',
    '+ "w"',
  ])
  const dir = mkdtempSync(join(tmpdir(), 'aw-lockfile-drift-'))
  try {
    writeFileSync(join(dir, 'bun.lock'), tag)
    const report = await explainLockfileRefusal(dir, async () =>
      writeFileSync(join(dir, 'bun.lock'), moved),
    )
    expect(report).toContain(`\nbuild directory: ${dir}\n`)
    expect(report).toContain('+ "    \\"../../x/packages/a\\": {"')
    // A failing probe is reported without masking the original refusal.
    const failed = await explainLockfileRefusal(dir, async () => {
      throw new Error('registry offline')
    })
    expect(failed).toContain('lockfile drift probe failed: Error: registry offline')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// GitHub's windows-latest `os.tmpdir()` is the 8.3 short name `C:\Users\RUNNER~1\…`
// (docs/dev-gotchas.md). Tag builds run under the expanded long name, and only a lockfile refusal
// triggers the drift probe, which regenerates the lockfile without installing or running scripts.
test('tag builds run under the long path and explain lockfile refusals', () => {
  const binaries = readFileSync(
    new URL('../../scripts/release-upgrade/lib/binaries.ts', import.meta.url),
    'utf8',
  )
  expect(binaries).toContain("mkdtempSync(join(realpathSync.native(buildDir), 'archive-'))")
  expect(binaries).not.toContain("mkdtempSync(join(buildDir, 'archive-'))")
  expect(binaries).toContain("if (!String(error).includes('lockfile had changes')) throw error")
  expect(binaries).toContain("command([bun, 'install', '--lockfile-only', '--ignore-scripts']")
})

// Release-upgrade nightly 41367335740 (Windows): with the lockfile accepted, the v0.1.0, v0.10.0 and
// v0.16.3 build scripts compiled `dist\agent-workflow-win32-x86_64.exe` (Bun appends `.exe`), then
// `statSync` on the extension-less `--outfile` failed with ENOENT and the scripts exited 1 before
// their `version` smoke run. Only that exact failure is accepted, and the verifier runs the smoke.
test('a Windows tag build tolerates only the pre-Windows outfile stat', () => {
  const dist = join('C:', 'Users', 'runneradmin', 'archive-x', 'dist')
  const stat = (path: string) =>
    `v0.1.0 tag-build exited 1: $ bun run scripts/build-binary.ts\n\nbuild failed: ENOENT: no such file or directory, stat '${path}'\nerror: script "build:binary" exited with code 1`
  expect(isPreWindowsOutfileStat(stat(join(dist, 'agent-workflow-win32-x86_64')), dist)).toBe(true)
  // Drive-letter case is not identity.
  expect(
    isPreWindowsOutfileStat(
      stat(join(dist, 'agent-workflow-win32-x86_64')).replace('C:', 'c:'),
      dist,
    ),
  ).toBe(true)
  for (const other of [
    stat(join(dist, 'agent-workflow-win32-x86_64.exe')),
    stat(join(dist, 'agent-workflow-linux-x86_64')),
    stat(join('C:', 'elsewhere', 'dist', 'agent-workflow-win32-x86_64')),
    stat(join(dist, 'agent-workflow-win32-x86_64')).replace('ENOENT', 'EACCES'),
    'build failed: error: Could not resolve: "./embed.generated"',
  ])
    expect(isPreWindowsOutfileStat(other, dist)).toBe(false)
  const binaries = readFileSync(
    new URL('../../scripts/release-upgrade/lib/binaries.ts', import.meta.url),
    'utf8',
  )
  expect(binaries).toContain("platform !== 'windows-x86_64' ||")
  expect(binaries).toContain("!isPreWindowsOutfileStat(String(error), join(scratch, 'dist')) ||")
  expect(binaries).toContain('!existsSync(compiled)')
  expect(binaries).toContain("await command([compiled, 'version'], {")
})

// No job of the nightly needs more than to read the repository, and none of them publishes.
test('the nightly reads the repository and publishes nothing', () => {
  const nightly = parse(
    readFileSync(new URL('../workflows/release-upgrade-nightly.yml', import.meta.url), 'utf8'),
  )
  expect(nightly.permissions).toEqual({ contents: 'read', actions: 'read' })
  // 2026-12-03 nightly 47073868276 cancelled a passing `Verify windows-latest` at 30m 13s; keep
  // nightly verify aligned with release.yml's 60-minute ceiling (`dfabe146d`).
  expect(nightly.jobs.verify['timeout-minutes']).toBeGreaterThanOrEqual(60)
  for (const [name, job] of Object.entries(
    nightly.jobs as Record<string, { permissions?: unknown }>,
  ))
    expect({ name, permissions: job.permissions }).toEqual({ name, permissions: undefined })
  const steps = JSON.stringify(nightly.jobs.verify.steps)
  for (const mutation of [
    'gh release upload',
    'gh release create',
    'gh release edit',
    '--draft=false',
  ])
    expect(steps).not.toContain(mutation)
})

// Release-upgrade nightly 41287876705: v0.18.13–v0.18.15 have the profile route but a strict schema
// without gitName (HTTP 422 unrecognized_keys); the field arrived in v0.18.16.
test('the profile PATCH sends gitName only to releases whose schema accepts it', () => {
  const caps = new Map(readRegistry().releases.map((r) => [r.tag, r.runtime.capabilities]))
  expect([caps.get('v0.18.15')!.profileGitName, caps.get('v0.18.16')!.profileGitName]).toEqual([
    false,
    true,
  ])
  for (const [tag, c] of caps)
    if (c.profileGitName) expect({ tag, profile: c.profile }).toEqual({ tag, profile: true })
  const client = readFileSync(
    new URL('../../scripts/release-upgrade/lib/client.ts', import.meta.url),
    'utf8',
  )
  expect(client).toContain(
    "...(capabilities.profileGitName ? { gitName: 'Release Upgrade Fixture' } : {})",
  )
  expect(client).not.toMatch(/^\s+gitName: 'Release Upgrade Fixture',$/m)
})

// Old PostgreSQL releases may fail their own task writes after their one-click migration; the
// scenario tolerates only the recorded exact message, and each one must exist in that release.
//
// The working directory is REPO_ROOT, a native path. Release run 47018456203 (the first v0.20.0
// tag) failed its Windows gate here and nowhere else: the directory was the `pathname` of a file
// URL built from this module's URL, which on Windows is `/D:/a/...`, so git could not be started
// and every tag read as "not found". The file had only ever run on Linux and macOS.
test('recorded old PostgreSQL task defects are exact messages from each release source', () => {
  const tags = Object.keys(OLD_POSTGRESQL_TASK_DEFECTS)
  expect(tags).toEqual(['v0.18.18', 'v0.18.19', 'v0.19.0', 'v0.19.1', 'v0.19.2', 'v0.19.3'])
  for (const [tag, defect] of Object.entries(OLD_POSTGRESQL_TASK_DEFECTS)) {
    const grep = spawnSync(
      'git',
      ['grep', '-l', '-F', defect.signature, tag, '--', 'packages/backend/src'],
      { cwd: REPO_ROOT },
    )
    // A git that could not be started is reported as such, not as a missing message.
    expect({ tag, started: grep.error === undefined }).toEqual({ tag, started: true })
    expect({ tag, found: grep.status === 0 && grep.stdout.toString().trim().length > 0 }).toEqual({
      tag,
      found: true,
    })
  }
})

// The same mistake anywhere else in the release tooling would surface the same way: on the
// Windows leg of a release, with nothing published. A file URL's `pathname` is not a path there.
test('release tooling derives no filesystem path from a file URL pathname', () => {
  const sources = (directory: string) =>
    readdirSync(join(REPO_ROOT, directory))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `${directory}/${name}`)
  const files = [
    ...sources('.github/scripts').filter((file) => file.includes('release-upgrade')),
    ...sources('scripts/release-upgrade'),
    ...sources('scripts/release-upgrade/lib'),
  ]
  expect(files).toContain('.github/scripts/release-upgrade.test.ts')
  expect(files).toContain('scripts/release-upgrade/verify.ts')
  expect(files).toContain('scripts/release-upgrade/lib/io.ts')
  const offenders = files.filter((file) =>
    /import\.meta\.url\s*\)\s*\.pathname/.test(readFileSync(join(REPO_ROOT, file), 'utf8')),
  )
  expect(offenders).toEqual([])
})

// RFC-716 (design gate S5): the downgrade step restores the CANDIDATE's own pre-migration copy — the newest one whose
// receipt dates from the case's candidate run; never a forensic copy, a copy without a receipt (an older binary's) or
// one a chain's earlier upgrade left.
test('the downgrade step picks the candidate pre-migration copy by its receipt', () => {
  const home = mkdtempSync(join(tmpdir(), 'rfc716-downgrade-'))
  try {
    const backups = join(home, 'backups')
    expect(candidatePreMigrationCopy(home, 0)).toBeNull()
    mkdirSync(backups)
    const write = (name: string, receipt: Record<string, unknown> | null) => {
      writeFileSync(join(backups, name), 'archive bytes')
      if (receipt !== null)
        writeFileSync(
          join(backups, `${name}.receipt.json`),
          JSON.stringify({ fileName: name, ...receipt }),
        )
    }
    write('pre-migration-18-20-2026-01-01T00-00-00-000.tar.gz', null) // an older binary's copy
    write('pre-migration-20-29-2026-12-01T00-00-00-000.tar.gz', {
      kind: 'pre-migration',
      createdAt: 500,
      sourceIntegrity: 'ok',
    }) // before this case's candidate run
    write('pre-migration-unknown-29-2026-12-17T00-00-00-000.tar.gz', {
      kind: 'pre-migration',
      createdAt: 2_000,
      sourceIntegrity: 'failed',
    }) // a forensic copy
    write('agent-workflow-2026-12-17T00-00-00-000.tar.gz', {
      kind: 'manual',
      createdAt: 3_000,
      sourceIntegrity: null,
    })
    expect(candidatePreMigrationCopy(home, 1_000)).toBeNull()
    write('pre-migration-20-29-2026-12-17T00-00-01-000.tar.gz', {
      kind: 'pre-migration',
      createdAt: 1_500,
      sourceIntegrity: 'ok',
    })
    expect(candidatePreMigrationCopy(home, 1_000)).toBe(
      join(backups, 'pre-migration-20-29-2026-12-17T00-00-01-000.tar.gz'),
    )
    // The newest of the candidate's copies.
    write('pre-migration-20-29-2026-12-17T00-00-02-000.tar.gz', {
      kind: 'pre-migration',
      createdAt: 1_700,
      sourceIntegrity: 'ok',
    })
    const newest = join(backups, 'pre-migration-20-29-2026-12-17T00-00-02-000.tar.gz')
    expect(candidatePreMigrationCopy(home, 1_000)).toBe(newest)
    // A receipt whose archive is gone does not count.
    writeFileSync(
      join(backups, 'pre-migration-20-29-2026-12-17T00-00-05-000.tar.gz.receipt.json'),
      JSON.stringify({
        fileName: 'pre-migration-20-29-2026-12-17T00-00-05-000.tar.gz',
        kind: 'pre-migration',
        createdAt: 5_000,
        sourceIntegrity: 'ok',
      }),
    )
    expect(candidatePreMigrationCopy(home, 1_000)).toBe(newest)
    // A receipt beside another name (copied with an archive) does not describe that archive.
    write('pre-migration-20-29-2026-12-17T00-00-09-000.tar.gz', null)
    writeFileSync(
      join(backups, 'renamed.tar.gz.receipt.json'),
      JSON.stringify({
        fileName: 'pre-migration-20-29-2026-12-17T00-00-09-000.tar.gz',
        kind: 'pre-migration',
        createdAt: 9_000,
        sourceIntegrity: 'ok',
      }),
    )
    expect(candidatePreMigrationCopy(home, 1_000)).toBe(newest)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// RFC-744 design §5 group 3: the real older binary on the PostgreSQL database, stopped half-way and fully upgraded.
// These are the decisions of that step; the step itself needs real binaries and runs in the release gate and the
// nightly. That `verifyCase` still calls it is asserted in the backend suite, which every push runs.
test('RFC-744: the upgrade is stopped at the middle one of the versions still to apply', () => {
  expect(halfwayVersion(20, 30)).toBe(25)
  expect(halfwayVersion(0, 30)).toBe(15)
  // An odd number of versions has one exact middle; of two, the first.
  expect(halfwayVersion(20, 23)).toBe(22)
  expect(halfwayVersion(20, 22)).toBe(21)
  // Nothing lies between the same version or two neighbours.
  expect(halfwayVersion(30, 30)).toBeNull()
  expect(halfwayVersion(29, 30)).toBeNull()
  for (let installed = 0; installed < 30; installed++)
    for (let head = installed + 2; head <= 30; head++) {
      const version = halfwayVersion(installed, head)!
      expect(version).toBeGreaterThan(installed)
      expect(version).toBeLessThan(head)
    }
})

test('RFC-744: only the plain PostgreSQL variant of releases from v0.20.0 on reopens with the older binary', () => {
  const registry = readRegistry()
  const release = (tag: string) => registry.releases.find((entry) => entry.tag === tag)!
  for (const tag of ['v0.20.0', 'v0.20.1'])
    expect(
      VARIANTS.filter((variant) => postgresqlReopenApplies(variant, release(tag))),
      tag,
    ).toEqual(['postgresql'])
  // The candidate does not upgrade older ones any more (RFC-749), v0.19.3 with its numbered schema included.
  expect(release('v0.19.3').epoch2).not.toBeNull()
  for (const tag of ['v0.18.18', 'v0.19.2', 'v0.19.3'])
    expect(
      VARIANTS.filter((variant) => postgresqlReopenApplies(variant, release(tag))),
      tag,
    ).toEqual([])
  expect(registry.releases.filter(reopensUpgradedDatabase).map((entry) => entry.tag)).toEqual(
    registry.releases
      .filter((entry) => Bun.semver.order(entry.tag.slice(1), '0.20.0') >= 0)
      .map((entry) => entry.tag),
  )
  // The gate always holds two such releases: the oldest one the candidate upgrades, and the newest registered one.
  expect(selectReleases(registry, 'gate').filter(reopensUpgradedDatabase).length).toBe(2)
})

test('RFC-744: the recorded assertions name both schema versions, or that there was only one', () => {
  expect(postgresqlReopenLabel(20, 30)).toBe('postgresql-reopen:20->30')
  expect(postgresqlReopenLabel(30, 30)).toBe('postgresql-reopen:same-schema')
  expect(halfwayStop(20, 30)).toEqual({ version: 25, assertion: 'postgresql-halfway:25' })
  for (const head of [20, 21])
    expect(halfwayStop(20, head)).toEqual({
      version: null,
      assertion: 'postgresql-halfway:not-applicable',
    })
})

test('RFC-744: the candidate schema version comes from its own checkout, never from another commit', () => {
  const checkout = { commit: 'a'.repeat(40), version: 31 }
  // --candidate-ref naming this checkout (the daily nightly), and none at all (the release gate).
  expect(candidateSchemaVersion({ ref: checkout.commit, checkout })).toBe(31)
  expect(candidateSchemaVersion({ checkout })).toBe(31)
  // A manual nightly on another commit: unknown, so nothing is stopped half-way, and the summary says why.
  const other = candidateSchemaVersion({ ref: 'b'.repeat(40), checkout })
  expect(other).toBeNull()
  expect(halfwayStop(20, other)).toEqual({
    version: null,
    assertion: 'postgresql-halfway:not-applicable:candidate-source-differs',
  })
  // "None at all" is only visible while the option has no default.
  const verify = readFileSync(join(REPO_ROOT, 'scripts/release-upgrade/verify.ts'), 'utf8')
  expect(verify).toContain("'candidate-ref': { type: 'string' },")
  expect(verify).toContain("values['candidate-ref'] ?? process.env.GITHUB_SHA ?? 'local'")
})

test('RFC-744: the checkout schema version is the highest one with a contract file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rfc744-history-'))
  try {
    expect(() => checkoutSchemaVersion(directory)).toThrow('No schema history versions')
    for (const name of [
      '0000_base.contract.json',
      '0009_nine.contract.json',
      '0010_ten.contract.json',
      '0011_eleven.sqlite-plan.json',
      'README.md',
    ])
      writeFileSync(join(directory, name), '{}')
    expect(checkoutSchemaVersion(directory)).toBe(10)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  // The real history is contiguous from 0, so its last number is one less than its length.
  const contracts = readdirSync(
    join(REPO_ROOT, 'packages/backend/db/schema-history/epoch2'),
  ).filter((name) => name.endsWith('.contract.json'))
  expect(checkoutSchemaVersion()).toBe(contracts.length - 1)
})

test('RFC-744: the injected stop refuses exactly the later version rows and can be removed completely', () => {
  const { signature, install, remove } = schemaHistoryStopSql(25)
  expect(signature).toContain('25')
  expect(install).toHaveLength(2)
  expect(install[0]).toContain(`RAISE EXCEPTION '${signature}'`)
  expect(install[1]).toContain('BEFORE INSERT ON "agent_workflow_meta"."schema_history"')
  expect(install[1]).toContain('WHEN (NEW.version > 25)')
  // The function stays out of the schemas whose catalog the binaries compare.
  expect(install[0]).toContain('CREATE FUNCTION "public".')
  // Trigger first: the function cannot be dropped while the trigger uses it.
  expect(remove.map((statement) => statement.split(' ').slice(0, 4).join(' '))).toEqual([
    'DROP TRIGGER IF EXISTS',
    'DROP FUNCTION IF EXISTS',
  ])
  for (const invalid of [-1, 1.5, Number.NaN])
    expect(() => schemaHistoryStopSql(invalid)).toThrow('Invalid schema version')
})

test('RFC-744: an empty schema history is an error and not version 0', () => {
  expect(recordedSchemaVersion({ version: 0 })).toBe(0)
  expect(recordedSchemaVersion({ version: '30' })).toBe(30)
  for (const row of [{ version: null }, {}, undefined])
    expect(() => recordedSchemaVersion(row)).toThrow('PostgreSQL schema history is empty')
})

test('RFC-744: a passed case must have recorded every check of the steps that apply to it', () => {
  const registry = readRegistry()
  const release = (tag: string) => registry.releases.find((entry) => entry.tag === tag)!
  const reopen = [
    'postgresql-reopen-older-program:v0.20.1',
    'postgresql-reopen-candidate-task-found',
    'postgresql-reopen-projections-equal',
    'postgresql-reopen-task-done',
    'postgresql-reopen-returned',
    'postgresql-reopen-task-retained',
  ]
  const required = (candidateHead: number | null, reached: number | null) =>
    requiredReopenAssertions('postgresql', release('v0.20.1'), {
      source: 20,
      candidateHead,
      reached,
    })
  const full = required(30, 30)
  expect(full).toEqual([
    'postgresql-halfway:25',
    'postgresql-halfway-version-reached:25',
    'postgresql-halfway-older-program:v0.20.1',
    'postgresql-halfway-projections-equal',
    'postgresql-halfway-task-done',
    'postgresql-halfway-task-retained',
    'postgresql-reopen:20->30',
    ...reopen,
  ])
  // Nothing lies in between, or nobody knows what does: the reason is required instead, and the other steps all the same.
  expect(required(21, 21)).toEqual([
    'postgresql-halfway:not-applicable',
    'postgresql-reopen:20->21',
    ...reopen,
  ])
  expect(required(20, 20)).toEqual([
    'postgresql-halfway:not-applicable',
    'postgresql-reopen:same-schema',
    ...reopen,
  ])
  expect(required(null, 30)).toEqual([
    'postgresql-halfway:not-applicable:candidate-source-differs',
    'postgresql-reopen:20->30',
    ...reopen,
  ])
  expect(() => required(30, null)).toThrow('schema versions of the database are unknown')
  // Nothing is asked of the cases without these steps, whatever is known of their versions.
  const unknown = { source: null, candidateHead: 30, reached: null }
  for (const variant of VARIANTS.filter((name) => name !== 'postgresql'))
    expect(requiredReopenAssertions(variant, release('v0.20.1'), unknown), variant).toEqual([])
  for (const tag of ['v0.18.18', 'v0.19.2', 'v0.19.3'])
    expect(requiredReopenAssertions('postgresql', release(tag), unknown), tag).toEqual([])

  expect(() => assertRecorded(['doctor-passed', ...full], full)).not.toThrow()
  expect(() => assertRecorded(['doctor-passed'], [])).not.toThrow()
  for (const name of full)
    expect(() =>
      assertRecorded(
        full.filter((recorded) => recorded !== name),
        full,
      ),
    ).toThrow(`without these checks: ${name}`)
})

test('RFC-744: a check that fails, or never ran, leaves no name', async () => {
  const assertions: string[] = []
  expect(await recordCheck(assertions, 'synchronous', () => 1)).toBe(1)
  expect(
    await recordCheck(assertions, 'asynchronous', async () => {
      expect(assertions).toEqual(['synchronous'])
      return 2
    }),
  ).toBe(2)
  await expect(
    recordCheck(assertions, 'failed', async () => {
      throw new Error('differs')
    }),
  ).rejects.toThrow('differs')
  expect(assertions).toEqual(['synchronous', 'asynchronous'])
})

test('RFC-744: the older program is told from the candidate by its file, its own version and the schema it carries', () => {
  const release = readRegistry().releases.find((entry) => entry.tag === 'v0.20.1')!
  const binary = {
    path: '/fixture/agent-workflow',
    tag: 'v0.20.1',
    commit: release.commit,
    platform: 'linux-x86_64',
    kind: 'release-asset',
    evidenceLevel: 1,
    sha256: release.binaries['linux-x86_64']!.sha256,
    verification: 'registry-sha256',
  } as const
  const opened = {
    binary,
    reportedVersion: 'agent-workflow v0.20.1',
    healthSchemaVersion: 20,
  } as const
  expect(() => assertOlderProgram(release, opened)).not.toThrow()
  for (const [different, message] of [
    [{ binary: { ...binary, tag: 'candidate', kind: 'local-candidate' } }, 'opened candidate'],
    [
      { binary: { ...binary, sha256: 'f'.repeat(64) } },
      'opened v0.20.1 (release-asset, sha256 fff',
    ],
    [{ reportedVersion: 'agent-workflow v0.20.1-555-gcbc2325c7' }, 'it calls itself'],
    [{ healthSchemaVersion: 30 }, 'with schema version 20, it carries 30'],
    [{ healthSchemaVersion: null }, 'it carries null'],
  ] as const)
    expect(() => assertOlderProgram(release, { ...opened, ...different })).toThrow(message)
  // A tag-build has other bytes and no version of its own; it must still be of the registered commit.
  const built = {
    ...opened,
    binary: { ...binary, kind: 'tag-build', sha256: 'e'.repeat(64) },
    reportedVersion: 'agent-workflow 0.0.0-unknown',
  } as const
  expect(() => assertOlderProgram(release, built)).not.toThrow()
  expect(() =>
    assertOlderProgram(release, { ...built, binary: { ...built.binary, commit: 'c'.repeat(40) } }),
  ).toThrow('opened v0.20.1 (tag-build')
  expect(() => assertOlderProgram(release, { ...built, healthSchemaVersion: 30 })).toThrow(
    'it carries 30',
  )
})

test('RFC-744: a run that knows the schema version of the candidate has no case that did not', () => {
  const result = (assertion: string): VerificationResult => ({
    tag: 'v0.20.1',
    variant: 'postgresql',
    status: 'passed',
    oldHomeSeeded: true,
    candidateStarted: true,
    assertions: [assertion],
    durationMs: 1,
  })
  const unaware = result(halfwayStop(20, null).assertion)
  expect(() => assertCandidateHeadUsed(30, [unaware])).toThrow('v0.20.1 postgresql')
  expect(() => assertCandidateHeadUsed(null, [unaware])).not.toThrow()
  expect(() =>
    assertCandidateHeadUsed(30, [
      result(halfwayStop(20, 30).assertion),
      result(halfwayStop(20, 20).assertion),
    ]),
  ).not.toThrow()
})

test('RFC-744: any name of the checked-out commit is this checkout; what git does not know here differs', async () => {
  const repository = mkdtempSync(join(tmpdir(), 'rfc744-ref-'))
  try {
    const git = (...args: string[]) => {
      const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
      const signing = ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false']
      const run = spawnSync('git', [...identity, ...signing, ...args], {
        cwd: repository,
        encoding: 'utf8',
      })
      if (run.status !== 0) throw new Error(run.stderr)
      return run.stdout.trim()
    }
    git('init', '--quiet', '--initial-branch=main')
    git('commit', '--quiet', '--allow-empty', '-m', 'one')
    const former = git('rev-parse', 'HEAD')
    git('commit', '--quiet', '--allow-empty', '-m', 'two')
    git('tag', '-a', 'v9.9.9', '-m', 'annotated')
    const commit = git('rev-parse', 'HEAD')
    const checkout = { commit, version: 31 }
    const version = async (ref: string) =>
      candidateSchemaVersion({ ref: await resolveCandidateRef(ref, repository), checkout })
    for (const ref of ['HEAD', 'main', 'v9.9.9', commit, commit.slice(0, 12)])
      expect([ref, await version(ref)]).toEqual([ref, 31])
    for (const ref of [former, 'HEAD~1', 'no-such-branch', 'b'.repeat(40), 'local', ''])
      expect([ref, await version(ref)]).toEqual([ref, null])
    expect(await resolveCandidateRef('no-such-branch', repository)).toBe('no-such-branch')
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})

/** A client that answers from a table; captureProjections and runNewTask use nothing else of it. */
function answeringClient(
  release: ReleaseEntry,
  answers: Record<string, Json>,
  created: Row[] = [],
): ReleaseClient {
  const request = async (path: string) => {
    if (!(path in answers)) throw new Error(`Unexpected request: ${path}`)
    return answers[path]!
  }
  return {
    release,
    daemon: { home: '/fixture-home' },
    request,
    list: request,
    taskBody: (workflow: Row, _git: unknown, name: string) => ({ workflowId: workflow.id!, name }),
    create: async (_path: string, body: Row) => {
      created.push(body)
      return { id: `created-${created.length}` }
    },
    waitForTask: async () => ({}),
  } as unknown as ReleaseClient
}

/** What a home answers that holds nothing but these tasks, all done. */
const homeWithTasks = (...tasks: Row[]): Record<string, Json> => ({
  '/api/auth/me': {},
  '/api/users': [],
  '/api/agents': [],
  '/api/workflows': [],
  '/api/skills': [],
  '/api/mcps': [],
  '/api/scheduled-tasks': [],
  '/api/workgroups': [],
  '/api/memories?include=body': [],
  '/api/reviews': [],
  '/api/clarify': [],
  ...Object.fromEntries(
    tasks.flatMap((task): [string, Json][] => [
      [`/api/tasks/${String(task.id)}`, { ...task, status: 'done' }],
      [`/api/tasks/${String(task.id)}/node-runs`, { runs: [] }],
    ]),
  ),
})
const seededTasks = (tasks: Record<string, string>): SeedRound[] => [
  { round: 'round-0', resources: {}, tasks, unavailable: [] },
]

test('RFC-744: answered reviews and questions are missing data unless the caller says they were answered', async () => {
  const release = readRegistry().releases.find((entry) => entry.tag === 'v0.20.1')!
  for (const [state, message] of [
    ['awaiting_review', 'Missing pending review projections'],
    ['awaiting_human', 'Missing pending question projections'],
  ] as const) {
    const client = answeringClient(release, homeWithTasks({ id: 't1' }))
    const seeds = seededTasks({ [state]: 't1' })
    await expect(captureProjections(client, seeds)).rejects.toThrow(message)
    await expect(
      captureProjections(client, seeds, release, { requirePending: true }),
    ).rejects.toThrow(message)
    const captured = await captureProjections(client, seeds, release, { requirePending: false })
    expect(captured.collections.tasks).toEqual([{ id: 't1', status: 'done' }])
    // A missing seeded resource stays an error: the option only covers what was answered.
    const lost = [{ ...seeds[0]!, resources: { agents: ['a1'] } }]
    await expect(
      captureProjections(client, lost, release, { requirePending: false }),
    ).rejects.toThrow('Missing seeded agents')
  }
})

test('RFC-749: a home rebuilt from a backup is compared without the folder that its rows still name', async () => {
  const release = readRegistry().releases.find((entry) => entry.tag === 'v0.20.1')!
  const seen = async (home: string, options?: Parameters<typeof captureProjections>[3]) => {
    const task = { id: 't1', repoPath: `${home}/repos/business` }
    const client = answeringClient(release, homeWithTasks(task))
    const { collections } = await captureProjections(
      client,
      seededTasks({ done: 't1' }),
      release,
      options,
    )
    return collections.tasks
  }
  const inPlace = await seen('/fixture-home')
  expect(await seen('/backed-up-home', { otherHomes: ['/backed-up-home'] })).toEqual(inPlace)
  expect(await seen('/backed-up-home')).not.toEqual(inPlace)
})

test('RFC-744: each step names the task it creates', async () => {
  const release = readRegistry().releases.find((entry) => entry.tag === 'v0.20.1')!
  const created: Row[] = []
  const client = answeringClient(
    release,
    { '/api/tasks/t1': { id: 't1', workflowId: 'w1' }, '/api/workflows/w1': { id: 'w1' } },
    created,
  )
  const seeds: SeedRound[] = [
    { round: 'round-0', resources: {}, tasks: { done: 't1' }, unavailable: [] },
  ]
  const git = {} as GitFixtureServer
  expect(await runNewTask(client, seeds, git)).toBe('created-1')
  expect(await runNewTask(client, seeds, git, 'older-program-halfway-task')).toBe('created-2')
  expect(created.map((body) => body.name)).toEqual([
    'candidate-new-task',
    'older-program-halfway-task',
  ])
})

// RFC-745 design §7 group 5: the real older binary opens the upgraded SQLite home, with no copy restored. These are the
// decisions of that step; the step itself needs real binaries. That `verifyCase` takes it, and what a passed case must have
// recorded, is asserted in the backend suite, which every push runs (`rfc745-release-gate-direct-open.test.ts`). The option
// of `captureProjections` it relies on is covered by the RFC-744 case above.
test('RFC-745: only the plain SQLite variant of releases from v0.20.0 on is opened directly by the older binary', () => {
  const registry = readRegistry()
  const variantsOf = (tag: string) => {
    const release = registry.releases.find((entry) => entry.tag === tag)!
    return VARIANTS.filter((variant) => directOpenApplies(variant, release))
  }
  for (const tag of ['v0.20.0', 'v0.20.1']) expect(variantsOf(tag), tag).toEqual(['sqlite'])
  // Epoch-1 sources are converted; v0.19.3 is epoch 2 and was withdrawn.
  for (const tag of ['v0.18.18', 'v0.19.2', 'v0.19.3']) expect(variantsOf(tag), tag).toEqual([])
  // The release gate takes the step for two sources, on every system: the floor and the newest release.
  expect(
    selectReleases(registry, 'gate')
      .filter((release) => directOpenApplies('sqlite', release))
      .map((release) => release.tag),
  ).toEqual(['v0.20.0', registry.releases.at(-1)!.tag])
})

test('RFC-745: the direct-open assertion names both schema versions, or that there was only one', () => {
  expect(directOpenLabel(20, 30)).toBe('direct-open:20->30')
  expect(directOpenLabel(30, 30)).toBe('direct-open:same-schema')
})

test('RFC-745: the upgraded version is read from the database the home points to', () => {
  const home = mkdtempSync(join(tmpdir(), 'rfc745-schema-version-'))
  const record = (name: string, versions: number[]) => {
    const db = new Database(join(home, name))
    try {
      db.run('PRAGMA journal_mode = WAL')
      db.run('CREATE TABLE aw_meta_schema_history (version INTEGER PRIMARY KEY)')
      for (const version of versions)
        db.run('INSERT INTO aw_meta_schema_history (version) VALUES (?)', [version])
    } finally {
      db.close()
    }
  }
  const pointTo = (relativePath: string) =>
    writeFileSync(
      join(home, 'database-generation.json'),
      JSON.stringify({ payload: { database: { kind: 'sqlite-file', relativePath } } }),
    )
  try {
    // No database at all is an error, not a new empty file.
    expect(() => readSqliteSchemaVersion(home)).toThrow()
    expect(readdirSync(home)).toEqual([])
    record('db.sqlite', [20, 9, 30, 21])
    expect(readSqliteSchemaVersion(home)).toBe(30)
    record('other.sqlite', [20])
    pointTo('other.sqlite')
    expect(readSqliteSchemaVersion(home)).toBe(20)
    record('empty.sqlite', [])
    pointTo('empty.sqlite')
    expect(() => readSqliteSchemaVersion(home)).toThrow('SQLite schema history is empty')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
