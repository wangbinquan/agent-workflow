// Pure release seed/coverage helpers without PostgreSQL runtime or Database constructor imports.
import { join } from 'node:path'
import type { ReleaseEntry } from '../../../../../scripts/release-upgrade/lib/model'
import {
  readApprovedExemptions,
  readSeed,
  SEEDS,
} from '../../../../../scripts/release-upgrade/lib/seed-ledger'
import { epoch2HistoryNames } from '../../../../../scripts/release-upgrade/lib/seed-epoch2'
import type { SeedFile } from '../../../../../scripts/release-upgrade/lib/seed-model'
import { invariant, type Snapshot } from './data'

export function releaseSeeds(release: ReleaseEntry, seeds = SEEDS): SeedFile[] {
  if (release.epoch1)
    return release.epoch1.sqlite.map((r) =>
      readSeed(join(seeds, 'epoch1', `${r.tag}.json`), 1, r.tag),
    )
  invariant(release.epoch2, 'release has no epoch')
  // A release at history point N holds the rows of every point up to N: each point's seed covers
  // only the tables that point introduced (2026-12-04, registering v0.20.0 at point 20).
  return epoch2HistoryNames(release.epoch2.version).map((name) =>
    readSeed(join(seeds, 'epoch2', `${name.slice(0, 4)}.json`), 2, name),
  )
}

export function assertBuildCoverage(release: ReleaseEntry, snapshot: Snapshot): void {
  const exemptions = readApprovedExemptions()
  for (const [table, rows] of snapshot)
    invariant(
      rows.length > 0 || exemptions.some((e) => e.build === release.buildKey && e.table === table),
      `${release.tag}: uncovered table ${table}`,
    )
}
