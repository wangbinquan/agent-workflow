// RFC-398 T9 / §7.5: every release that has something to prove is actually registered with every provider, and so is every
// history seed; approvals are exact and machine-readable.
// RFC-749: these are the releases from the floor on, which come up, and the newest one of each format before it, which is
// refused. The registry still lists the older ones, and the seeds still build them.
import { expect, test, setDefaultTimeout } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { persistenceHistory } from '@/bootstrap/persistenceHead'
import { UPGRADE_FLOOR } from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { FIXTURES, readRegistry, readL2Approvals } from '../../../scripts/release-upgrade/lib/io'
import { belowFloor, buildsToRun } from '../../../scripts/release-upgrade/lib/model'
import {
  readApprovedExemptions,
  readSeed,
  SEEDS,
} from '../../../scripts/release-upgrade/lib/seed-ledger'
import type { CoverageLedger } from '../../../scripts/release-upgrade/lib/seed-model'
import { matrixCases } from './helpers/releaseUpgrade/cases'
import { equal, invariant } from './helpers/releaseUpgrade/data'
import { readOracle } from './helpers/releaseUpgrade/oracle'

function matrixInvocationsInSource(text: string): string[] {
  return [...text.matchAll(/^registerMatrixCase\('([^']+)'\)/gm)].map((match) => match[1]!)
}

function assertMatrixInvocations(invocations: readonly string[], expected: readonly string[]) {
  equal(
    [...invocations].sort(),
    [...expected].sort(),
    'every declared case has exactly one shard invocation',
  )
}

setDefaultTimeout(60_000)
test('registry -> real shard -> exact build/provider mapping, for every build that runs', () => {
  const registry = readRegistry()
  const builds = buildsToRun(registry)
  const shardFiles = readdirSync(import.meta.dir).filter((f) =>
    /^release-upgrade-matrix-.*\.test\.ts$/.test(f),
  )
  // Two builds that are refused and one that comes up, with two providers each; every later release adds its own.
  expect(shardFiles.length).toBeGreaterThanOrEqual(6)
  const invocations = shardFiles.flatMap((file) =>
    matrixInvocationsInSource(readFileSync(join(import.meta.dir, file), 'utf8')),
  )
  assertMatrixInvocations(
    invocations,
    matrixCases.map((c) => c.id),
  )
  equal(
    [...new Set(matrixCases.map((c) => c.buildKey))].sort(),
    builds.map((build) => build.buildKey).sort(),
    'every build that runs, and no other',
  )
  for (const build of builds) {
    const release = registry.releases.find((r) => r.tag === build.representative)!
    const cases = matrixCases.filter((c) => c.buildKey === build.buildKey)
    equal(
      cases.map((c) => c.provider).sort(),
      release.epoch2 || release.epoch1?.postgresql ? ['postgresql', 'sqlite'] : ['sqlite'],
      'provider completeness',
    )
    for (const item of cases) {
      equal(item.tags, build.tags, 'tag aliases')
      equal(item.representative, build.representative, 'representative')
    }
  }
  // A refusal alone proves nothing about upgrading, and a matrix without one nothing about refusing.
  equal(
    [...new Set(builds.map((build) => belowFloor({ tag: build.representative })))].sort(),
    [false, true],
    'both a home that is refused and one that comes up',
  )
  const coverage = JSON.parse(
    readFileSync(join(FIXTURES, 'coverage.json'), 'utf8'),
  ) as CoverageLedger
  const exemptions = readApprovedExemptions(),
    oracle = readOracle()
  equal(
    coverage.builds.map((b) => b.buildKey).sort(),
    registry.l1Builds.map((b) => b.buildKey).sort(),
    'coverage build roster',
  )
  for (const build of coverage.builds) {
    equal(build.failures, [], 'seed reconstruction failures')
    for (const table of build.tables) {
      invariant(
        table.rows > 0 ||
          exemptions.some((e) => e.build === build.buildKey && e.table === table.table),
        `uncovered ${build.buildKey}/${table.table}`,
      )
      if (build.epoch === 1)
        invariant(
          oracle.some((e) => e.table === table.table && (!e.provider || e.provider === 'sqlite')),
          `oracle omits ${table.table}`,
        )
    }
  }
})
test('every native history version has a seed, and every one above the floor is applied to an older home', () => {
  const registry = readRegistry(),
    history = persistenceHistory()
  const from = matrixCases
    .filter((c) => c.provider === 'sqlite')
    .flatMap((c) => {
      const release = registry.releases.find((r) => r.tag === c.representative)!
      return release.epoch2 && !belowFloor(release) ? [release.epoch2.version] : []
    })
  equal(Math.min(...from), UPGRADE_FLOOR.schemaVersion, 'the oldest home that comes up')
  for (const version of history) {
    readSeed(
      join(SEEDS, 'epoch2', `${String(version.contract.version).padStart(4, '0')}.json`),
      2,
      `${String(version.contract.version).padStart(4, '0')}_${version.contract.slug}`,
    )
  }
})
test('only approved exemptions and approved L2 exclusions are authority', () => {
  const exemptions = readApprovedExemptions(),
    approvals = readL2Approvals(),
    registry = readRegistry()
  // The user approves the 18 empty migration-metadata tables per exact native build: v0.19.3 on
  // 2026-10-31, v0.20.0 on 2026-12-04 (registering it for the v0.20.1 release gate).
  const approvedOn: Record<string, string> = {
    'sha256:2b14ddbad88413869775142c9a0d8eefd48c4d0c19639086e2badaf5dae8ac28': '2026-10-31',
    'sha256:dbdbde6fdd6d69bb829f32f1794bb32e82cfc6b5e290f334a296eb3cb164fc02': '2026-12-04',
  }
  equal(
    exemptions.length,
    18 * Object.keys(approvedOn).length,
    'approved native metadata exemptions',
  )
  for (const build of Object.keys(approvedOn)) {
    const tables = exemptions.filter((e) => e.build === build).map((e) => e.table)
    equal(tables.length, 18, `approved native metadata exemptions of ${build}`)
    equal(new Set(tables).size, 18, `distinct exempt tables of ${build}`)
  }
  for (const e of exemptions)
    equal(
      [e.status, e.approvedBy, e.approvedAt, e.buildKeys],
      ['approved', 'user', approvedOn[String(e.build)], [e.build]],
      'exemption approval',
    )
  equal(approvals.length, 14, 'approved official runtime exclusions')
  const excluded = registry.releases.filter((r) => r.l2.unsupported)
  equal(
    excluded.map((r) => r.tag).sort(),
    approvals.map((a) => a.tag).sort(),
    'exact L2 approval membership',
  )
  for (const release of excluded) {
    const approval = approvals.find((a) => a.tag === release.tag)!
    equal(
      release.l2.approval,
      { approvedBy: approval.approvedBy, approvedAt: approval.approvedAt },
      'registry retains approval',
    )
    equal(release.l2.unsupported, approval.reason, 'approval binds exact reason')
  }
})

// RFC-398 design §7.5: the same roster oracle must reject a dropped or duplicated shard.
test('negative fixture: missing and duplicate matrix invocations are rejected', () => {
  const complete = "registerMatrixCase('fixture-a')\nregisterMatrixCase('fixture-b')"
  const missing = "registerMatrixCase('fixture-a')"
  const duplicate = complete + "\nregisterMatrixCase('fixture-a')"
  const expected = ['fixture-a', 'fixture-b']
  expect(() => assertMatrixInvocations(matrixInvocationsInSource(complete), expected)).not.toThrow()
  expect(() => assertMatrixInvocations(matrixInvocationsInSource(missing), expected)).toThrow(
    'every declared case has exactly one shard invocation',
  )
  expect(() => assertMatrixInvocations(matrixInvocationsInSource(duplicate), expected)).toThrow(
    'every declared case has exactly one shard invocation',
  )
})
