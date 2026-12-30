// RFC-398 T7: offline receipt/provenance guards. These tests deliberately do not
// read Git tags, download releases, start a daemon, or call the registry generator.
//
// RFC-749: every release stays registered, and which of them run follows from the upgrade floor. The binaries that a draft
// release kept for the withdrawn v0.19.3 are not used any more, so that release has none.
import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { LEGACY_MIGRATION_HASHES } from '../src/platform/persistence/migration/epoch1/journalAliases'
import {
  belowFloor,
  buildIdentity,
  compareTags,
  l1Builds,
  planRuns,
  PLATFORMS,
  releasesToRun,
  selectRegistryTags,
} from '../../../scripts/release-upgrade/lib/model'
import type {
  Json,
  ReleaseEntry,
  ReleaseRegistry,
  Row,
} from '../../../scripts/release-upgrade/lib/model'
import {
  canonical,
  FIXTURES,
  normalizeHome,
  REPO_ROOT,
  sha256,
  walk,
} from '../../../scripts/release-upgrade/lib/io'
import { verifyBinary } from '../../../scripts/release-upgrade/lib/binaries'
import { canonicalRows, logicalValue } from '../../../scripts/release-upgrade/record'
import type { FinalizeFixtureManifest } from '../../../scripts/release-upgrade/record'
import { projectRows, ReleaseClient } from '../../../scripts/release-upgrade/lib/client'
import type { OldDaemon } from '../../../scripts/release-upgrade/lib/daemon'

const registry = JSON.parse(
  readFileSync(join(FIXTURES, 'releases.json'), 'utf8'),
) as ReleaseRegistry
const sqliteRoot = join(REPO_ROOT, 'packages/backend/db/migrations')
const pgRoot = join(REPO_ROOT, 'packages/backend/db/postgresql-migrations')
const historyRoot = join(REPO_ROOT, 'packages/backend/db/schema-history/epoch2')
const frozenJournal = JSON.parse(readFileSync(join(sqliteRoot, 'meta/_journal.json'), 'utf8')) as {
  entries: { tag: string; when: number }[]
}
const frozenMigrations = readMigrationFiles({ migrationsFolder: sqliteRoot })
const digest = /^sha256:[a-f0-9]{64}$/
const hex = /^[a-f0-9]{64}$/

describe('RFC-398 published release registry', () => {
  test('tags are unique, monotonic, and retain the full initial publication inventory', () => {
    expect(registry.formatVersion).toBe(1)
    expect(registry.releases.length).toBeGreaterThanOrEqual(80)
    expect(registry.releases[0]!.tag).toBe('v0.1.0')
    expect(registry.releases.some((release) => release.tag === 'v0.19.3')).toBe(true)
    for (let index = 0; index < registry.releases.length; index += 1) {
      const release = registry.releases[index]!
      if (index) expect(compareTags(registry.releases[index - 1]!.tag, release.tag)).toBeLessThan(0)
      expect(release.commit).toMatch(/^[a-f0-9]{40}$/)
      expect(release.bunVersion).toMatch(/^\d+\.\d+\.\d+$/)
      expect(Number(release.epoch1 !== null) + Number(release.epoch2 !== null)).toBe(1)
    }
  })

  test('SQLite records every journal row and uses Drizzle raw UTF-8 SQL hashes', () => {
    for (const release of registry.releases) {
      if (!release.epoch1) continue
      expect(release.epoch1.sqlite.length).toBeGreaterThan(0)
      for (const [index, receipt] of release.epoch1.sqlite.entries()) {
        const journal = frozenJournal.entries[index]!
        expect(receipt.tag).toBe(journal.tag)
        expect(receipt.created_at).toBe(journal.when)
        const replacement = release.releasedSql.find(
          (sql) => sql.provider === 'sqlite' && sql.migration === receipt.tag,
        )
        const bytes = readFileSync(
          replacement ? join(FIXTURES, replacement.file) : join(sqliteRoot, `${receipt.tag}.sql`),
        )
        expect(receipt.hash).toBe(sha256(bytes.toString('utf8')))
        if (!replacement) {
          expect(receipt.hash).toBe(frozenMigrations[index]!.hash)
          expect(receipt.created_at).toBe(frozenMigrations[index]!.folderMillis)
        } else if (replacement.recognizedAlias) {
          expect(LEGACY_MIGRATION_HASHES[receipt.tag]).toContain(receipt.hash)
        }
      }
    }
  })

  test('all released SQL is content addressed and every changed receipt has its actual bytes', () => {
    const referenced = new Set<string>()
    for (const release of registry.releases)
      for (const sql of release.releasedSql) {
        expect(sql.file).toBe(`released-sql/${sql.sha256}.sql`)
        expect(sql.sha256).toMatch(hex)
        expect(sha256(readFileSync(join(FIXTURES, sql.file)))).toBe(sql.sha256)
        const path = join(sql.provider === 'sqlite' ? sqliteRoot : pgRoot, `${sql.migration}.sql`)
        expect(sql.frozenSha256).toBe(existsSync(path) ? sha256(readFileSync(path)) : null)
        expect(sql.sha256).not.toBe(sql.frozenSha256)
        referenced.add(sql.file)
      }
    const shipped = registry.releases.find((release) => release.tag === 'v0.18.10')!
    expect(
      shipped.releasedSql.find((sql) => sql.migration === '0111_rfc223_agent_refs_to_id')?.sha256,
    ).toBe('8f7584ecb9229bf9bfad82040d9fab68a11ed4885748e7f034eee0b0f8510d97')
    expect(referenced.size).toBeGreaterThanOrEqual(4)
  })

  test('PostgreSQL begins at v0.18.18 and preserves both rewritten baselines and every upgrade receipt', () => {
    for (const release of registry.releases) {
      if (release.epoch2) continue
      const pg = release.epoch1!.postgresql
      if (compareTags(release.tag, 'v0.18.18') < 0) {
        expect(pg).toBeNull()
        continue
      }
      expect(pg?.length).toBeGreaterThan(0)
      const original = release.tag === 'v0.18.18' || release.tag === 'v0.18.19'
      expect(release.epoch1!.postgresqlSource).toBe(original ? 'released-baseline' : 'frozen')
      const baseline = JSON.parse(
        readFileSync(
          original
            ? join(FIXTURES, 'released-postgresql', release.tag, 'meta/_journal.json')
            : join(pgRoot, 'meta/_journal.json'),
          'utf8',
        ),
      ) as { baselineId: string; contractDigest: string; planDigest: string }
      for (const [index, receipt] of pg!.entries()) {
        expect(receipt.contractDigest).toMatch(digest)
        expect(receipt.planDigest).toMatch(digest)
        const replaced = release.releasedSql.find(
          (sql) => sql.provider === 'postgresql' && `${sql.migration}.sql` === receipt.sqlFile,
        )
        expect(receipt.sqlSha256).toBe(
          sha256(
            readFileSync(replaced ? join(FIXTURES, replaced.file) : join(pgRoot, receipt.sqlFile)),
          ),
        )
        if (index === 0) {
          expect(receipt.baselineId).toBe(baseline.baselineId)
          expect(receipt.contractDigest).toBe(baseline.contractDigest)
          expect(receipt.planDigest).toBe(baseline.planDigest)
        } else {
          const step = JSON.parse(
            readFileSync(
              join(pgRoot, 'meta', receipt.sqlFile.replace(/\.sql$/, '.upgrade.json')),
              'utf8',
            ),
          ) as { id: string; digest: string; to: { contractDigest: string; planDigest: string } }
          expect(receipt.baselineId).toBe(`upgrade:${step.id}:${step.digest}`)
          expect(receipt.contractDigest).toBe(step.to.contractDigest)
          expect(receipt.planDigest).toBe(step.to.planDigest)
        }
      }
      expect(release.epoch1!.postgresqlFresh).toEqual([
        {
          baselineId: pg![0]!.baselineId,
          contractDigest: pg!.at(-1)!.contractDigest,
          planDigest: pg!.at(-1)!.planDigest,
        },
      ])
      if (original) {
        expect(release.epoch1!.sqlite).toHaveLength(223)
        expect(release.epoch1!.postgresqlBaselinePath).toEndWith(
          `/released-postgresql/${release.tag}`,
        )
      }
    }
    const bridges = registry.releases.filter(
      (release) => release.epoch1?.postgresqlSource === 'released-baseline',
    )
    expect(
      new Set(bridges.map((release) => release.epoch1!.postgresql![0]!.contractDigest)).size,
    ).toBe(2)
  })

  test('epoch-2 points to real versioned history with matching contract and provider plans', () => {
    for (const release of registry.releases) {
      const epoch = release.epoch2
      if (!epoch) continue
      const contract = JSON.parse(
        readFileSync(join(historyRoot, `${epoch.history}.contract.json`), 'utf8'),
      ) as { version: number; digest: string }
      expect(epoch.version).toBe(contract.version)
      expect(epoch.contractDigest).toBe(contract.digest)
      for (const provider of ['sqlite', 'postgresql'] as const) {
        const plan = JSON.parse(
          readFileSync(join(historyRoot, `${epoch.history}.${provider}-plan.json`), 'utf8'),
        ) as { digest: string }
        expect(epoch[`${provider}PlanDigest`]).toBe(plan.digest)
      }
    }
    expect(registry.releases.find((release) => release.tag === 'v0.19.3')!.epoch2?.history).toBe(
      '0000_rfc395_target_baseline',
    )
  })

  test('buildKey deduplicates only identical receipts, and every release has exactly one L1 mapping', () => {
    for (const release of registry.releases)
      expect(release.buildKey).toBe(`sha256:${sha256(canonical(buildIdentity(release)))}`)
    expect(registry.l1Builds).toEqual(l1Builds(registry.releases))
    expect(new Set(registry.l1Builds.map((build) => build.buildKey)).size).toBe(
      registry.l1Builds.length,
    )
    expect(registry.l1Builds.flatMap((build) => build.tags).sort(compareTags)).toEqual(
      registry.releases.map((release) => release.tag),
    )
    expect(registry.l1Builds.some((build) => build.tags.length > 1)).toBe(true)
    const original = registry.releases[0]!
    const changed = structuredClone(original)
    changed.epoch1!.sqlite[0]!.hash = '0'.repeat(64)
    expect(sha256(canonical(buildIdentity(changed)))).not.toBe(
      sha256(canonical(buildIdentity(original))),
    )
  })

  test('every binary is an asset its own release published, and a release without one says why', () => {
    for (const release of registry.releases) {
      expect(release.fallback).toEqual({
        kind: 'tag-build',
        evidenceLevel: 4,
        bunVersion: release.bunVersion,
      })
      for (const [platform, binary] of Object.entries(release.binaries)) {
        expect(PLATFORMS as readonly string[]).toContain(platform)
        expect(binary.sha256).toMatch(hex)
        expect([binary.kind, binary.evidenceLevel, binary.release]).toEqual([
          'release-asset',
          1,
          release.tag,
        ])
      }
      if (Object.keys(release.binaries).length === 0) expect(release.binaryAbsence).toBeTruthy()
      if (release.l2.unsupported) expect(release.l2.unsupported).toContain('requires user approval')
      expect(release.runtime.sourceSha256).toMatch(hex)
      expect(release.runtime.probeVersion).toMatch(/^\d+\.\d+\.\d+$/)
    }
    const withdrawn = registry.releases.find((release) => release.tag === 'v0.19.3')!
    expect(withdrawn.binaries).toEqual({})
  })

  test('what runs is every release from the floor on and the newest one of each format before it', () => {
    const tags = (releases: readonly ReleaseEntry[]) => releases.map((release) => release.tag)
    const running = releasesToRun(registry.releases)
    expect(tags(running.filter(belowFloor))).toEqual(['v0.19.2', 'v0.19.3'])
    expect(tags(running.filter((release) => !belowFloor(release)))).toEqual(
      tags(registry.releases.filter((release) => compareTags(release.tag, 'v0.20.0') >= 0)),
    )
    // The nightly runs those that have a program for Linux, each in one job.
    const nightly = registry.releases.filter((release) => release.l2.nightly)
    expect(tags(nightly)).toEqual(
      tags(running.filter((release) => release.binaries['linux-x86_64'] !== undefined)),
    )
    expect(registry.nightlyShards.flatMap((shard) => shard.tags).sort(compareTags)).toEqual(
      tags(nightly),
    )
    for (const shard of registry.nightlyShards)
      for (const tag of shard.tags)
        expect(nightly.find((release) => release.tag === tag)!.l2.shard).toBe(shard.id)
    for (const release of registry.releases)
      if (!release.l2.nightly) expect([release.tag, release.l2.shard]).toEqual([release.tag, null])
    // The gate: the oldest and the newest home that must come up, and one that must be refused.
    expect(tags(registry.releases.filter((release) => release.l2.gate))).toEqual([
      'v0.19.2',
      'v0.20.0',
      registry.releases.at(-1)!.tag,
    ])
  })

  test('the committed plan is the one the floor gives, and the next release takes its place in it', () => {
    const planned = structuredClone(registry.releases)
    expect(planRuns(planned)).toEqual(registry.nightlyShards)
    expect(planned).toEqual(registry.releases)

    const next = { ...structuredClone(registry.releases.at(-1)!), tag: 'v99.0.0' }
    const grown = [...structuredClone(registry.releases), next]
    const shards = planRuns(grown)
    expect(grown.filter((release) => release.l2.gate).map((release) => release.tag)).toEqual([
      'v0.19.2',
      'v0.20.0',
      'v99.0.0',
    ])
    expect(shards.flatMap((shard) => shard.tags).sort(compareTags)).toEqual(
      [...registry.nightlyShards.flatMap((shard) => shard.tags), 'v99.0.0'].sort(compareTags),
    )
    const sizes = shards.map((shard) => shard.tags.length)
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1)
  })

  test('runtime gates and resource selectors retain old protocol boundaries', () => {
    const runtime = (tag: string) =>
      registry.releases.find((release) => release.tag === tag)!.runtime
    expect(runtime('v0.10.0').minimum).toBe('1.14.0')
    expect(runtime('v0.10.0').maximumExclusive).toBe('1.17.0')
    expect(runtime('v0.17.0').minimum).toBe('1.18.3')
    expect(runtime('v0.1.0').capabilities.auth).toBe('token')
    expect(runtime('v0.10.0').capabilities.auth).toBe('session')
    expect(runtime('v0.18.2').capabilities.auth).toBe('bootstrap')
    expect(runtime('v0.16.3').capabilities.workgroupId).toBe(false)
    expect(runtime('v0.16.3').capabilities.skillId).toBe(false)
    expect(runtime('v0.18.2').capabilities.workgroupId).toBe(true)
    expect(runtime('v0.18.2').capabilities.skillId).toBe(true)
  })
})

// RFC-398 §7.7 release gate: when `vN` is being released its tag exists and its GitHub
// release is still a draft, so `registry.ts --check --candidate vN` must only consider tags
// strictly below the candidate (published prereleases included, ordered by semver).
describe('RFC-398 registry tag selection for the release gate', () => {
  test('the candidate and anything newer are not evidence yet', () => {
    const tags = ['v0.19.3', 'v0.19.2', 'v0.20.0', 'v0.19.4', 'not-a-release', 'v0.19.10']
    expect(selectRegistryTags(tags, 'v0.19.4')).toEqual(['v0.19.2', 'v0.19.3'])
    expect(selectRegistryTags(tags)).toEqual([
      'v0.19.2',
      'v0.19.3',
      'v0.19.4',
      'v0.19.10',
      'v0.20.0',
    ])
  })
  test('prereleases sort before their release and are kept below the candidate', () => {
    expect(compareTags('v1.0.0-rc.1', 'v1.0.0')).toBeLessThan(0)
    expect(compareTags('v0.19.10', 'v0.19.9')).toBeGreaterThan(0)
    expect(selectRegistryTags(['v1.0.0', 'v1.0.0-rc.1', 'v0.19.3'], 'v1.0.0')).toEqual([
      'v0.19.3',
      'v1.0.0-rc.1',
    ])
  })
  test('malformed candidates are rejected', () => {
    expect(() => selectRegistryTags(['v0.19.3'], 'main')).toThrow('Not a release tag')
  })
})

describe('RFC-398 recorder and acquisition guards', () => {
  test('corrupted cached bytes fail digest verification', () => {
    const root = mkdtempSync(join(tmpdir(), 'rfc398-hash-'))
    try {
      const file = join(root, 'binary')
      writeFileSync(file, 'approved bytes')
      verifyBinary(file, sha256('approved bytes'))
      writeFileSync(file, 'corrupted bytes')
      expect(() => verifyBinary(file, sha256('approved bytes'))).toThrow('SHA-256 mismatch')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  test('row recording is order independent, path-normalized and lossless for bigint/blob', () => {
    const values = [
      {
        id: 2,
        path: '/tmp/record-home/skills/x',
        blob: Buffer.from([0, 255]),
        n: 9007199254740993n,
      },
      { id: 1, value: null },
    ]
    const encoded = canonicalRows(values, '/tmp/record-home')
    expect(encoded).toBe(canonicalRows([...values].reverse(), '/tmp/record-home'))
    expect(encoded).toContain('<AW_HOME>/skills/x')
    expect(encoded).not.toContain('/tmp/record-home')
    expect(encoded).toContain('9007199254740993')
    expect(logicalValue(Buffer.from([0, 255]))).toEqual({ $bytes: 'AP8=' })
    expect(normalizeHome({ nested: ['/tmp/record-home/a'] }, '/tmp/record-home')).toEqual({
      nested: ['<AW_HOME>/a'],
    })
  })
  test('API projections retain business state while excluding restart-sensitive timestamps', () => {
    const before = projectRows(
      'tasks',
      [{ id: 't', status: 'awaiting_review', inputs: { text: 'keep' }, startedAt: 1 }],
      '/home',
    )
    expect(before).toEqual(
      projectRows(
        'tasks',
        [{ id: 't', status: 'awaiting_review', inputs: { text: 'keep' }, startedAt: 999 }],
        '/home',
      ),
    )
    expect(before).not.toEqual(
      projectRows('tasks', [{ id: 't', status: 'done', inputs: { text: 'keep' } }], '/home'),
    )
  })

  // The old state is recorded with the runs it had: one that is still `pending` or `running` when the
  // old program stops is `interrupted` after the next start, and the comparison blamed the upgrade for
  // it (release-upgrade nightlies: v0.16.2 in 49706245359, v0.16.3 in 49867904822, 51362660240 and
  // 51837220055).
  describe('cancelling a task in an old release', () => {
    /** An old program that ends the task at once, and its runs as the list says, look by look. */
    class ScriptedClient extends ReleaseClient {
      readonly asked: string[] = []
      private canceled = false
      private looks = 0
      constructor(private readonly runs: Row[][]) {
        const daemon = { token: 't', exited: new Promise<never>(() => {}), logPath: 'none' }
        super(daemon as unknown as OldDaemon)
      }
      override async request(path: string, method = 'GET'): Promise<Json> {
        this.asked.push(`${method} ${path}`)
        if (path === '/api/tasks/t1/cancel') this.canceled = true
        if (path === '/api/tasks/t1/node-runs')
          return this.runs[Math.min(this.looks++, this.runs.length - 1)]!
        return { id: 't1', status: this.canceled ? 'canceled' : 'running' }
      }
    }
    const worker = (status: string): Row => ({ id: 'r1', nodeId: 'worker', status })

    test('waits for the runs that the task left behind', async () => {
      const client = new ScriptedClient([
        [worker('pending')],
        [worker('running')],
        [worker('running')],
        [worker('canceled'), { id: 'r2', nodeId: 'out', status: 'done' }],
      ])
      await client.cancelRunningTask('t1')
      expect(client.asked).toEqual([
        'GET /api/tasks/t1',
        'POST /api/tasks/t1/cancel',
        'GET /api/tasks/t1',
        ...Array<string>(4).fill('GET /api/tasks/t1/node-runs'),
      ])
    })

    test('names a run that never ends, whether it had started or not', async () => {
      for (const status of ['running', 'pending']) {
        const client = new ScriptedClient([[worker(status)]])
        await expect(client.cancelRunningTask('t1', 1)).rejects.toThrow(
          `Task t1 is canceled and its runs are still open: [{"id":"r1","nodeId":"worker","status":"${status}"}]`,
        )
      }
    })

    test('the old home is made with it, and nothing else of the harness cancels a task', () => {
      const harness = join(REPO_ROOT, 'scripts/release-upgrade')
      const cancelling = readdirSync(harness, { recursive: true, encoding: 'utf8' })
        .filter((name) => name.endsWith('.ts'))
        .flatMap((name) => {
          const text = readFileSync(join(harness, name), 'utf8')
          return (text.match(/\/cancel\b|cancelRunningTask\(/g) ?? []).map(
            (found) => `${name}: ${found}`,
          )
        })
      expect(cancelling.sort()).toEqual([
        'lib/client.ts: /cancel',
        'lib/client.ts: cancelRunningTask(',
        'lib/client.ts: cancelRunningTask(',
      ])
    })
  })
  for (const tag of ['v0.19.2', 'v0.18.19'])
    test(`${tag} finalize captures retain authenticated bytes and fit within 1 MB`, () => {
      const root = join(FIXTURES, 'rfc349-finalize', tag)
      const fixture = JSON.parse(
        readFileSync(join(root, 'capture.json'), 'utf8'),
      ) as FinalizeFixtureManifest
      expect(fixture.binarySha256).toBe(
        registry.releases.find((release) => release.tag === tag)!.binaries['macos-arm64']!.sha256,
      )
      for (const state of ['before', 'after'] as const) {
        const recorded = fixture.states[state]
        for (const file of recorded.files)
          expect(sha256(readFileSync(join(root, state, file.path)))).toBe(file.sha256)
        const compressed = readFileSync(join(root, recorded.postgres.file))
        expect(sha256(compressed)).toBe(recorded.postgres.compressedSha256)
        expect(sha256(gunzipSync(compressed))).toBe(recorded.postgres.sourceSha256)
        expect(recorded.omitted.length).toBeGreaterThan(0)
        for (const file of recorded.omitted) {
          expect(file.path.includes('/chunks/') || file.path.includes('/source-backup/')).toBe(true)
          expect(existsSync(join(root, state, file.path))).toBe(false)
        }
        const migration = join(root, state, 'home/database-migrations', fixture.operationId)
        const manifest = JSON.parse(readFileSync(join(migration, 'manifest.json'), 'utf8')) as {
          payload: Row
        }
        expect(manifest.payload.phase).toBe(state === 'before' ? 'accepting-writes' : 'finalized')
        expect(manifest.payload.firstLiveWriteAt === null).toBe(state === 'before')
        expect(existsSync(join(migration, 'receipt.json'))).toBe(state === 'after')
      }
      expect(
        walk(root).reduce((total, path) => total + statSync(path).size, 0),
      ).toBeLessThanOrEqual(1_000_000)
    })
})
