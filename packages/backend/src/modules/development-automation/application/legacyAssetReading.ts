// RFC-739: the `migration-report` command's one reading of the legacy assets. Read-only: the rows are collected and
// analyzed on every call; nothing is persisted and no candidate is created.
import {
  analyzeLegacyAssets,
  printMigrationReport,
  type AnalyzeLegacyInput,
  type MigrationReport,
} from './migrationAnalyzer'

export interface LegacyAssetReading {
  readonly report: MigrationReport
  /** The report as a table for people. */
  readonly render: () => string
}

/** `now` is read once the legacy rows are collected: the report's `generatedAt`. */
export async function readLegacyAssets(
  collect: () => Promise<AnalyzeLegacyInput>,
  now: () => number,
): Promise<LegacyAssetReading> {
  const report = analyzeLegacyAssets(await collect(), now())
  return Object.freeze({ report, render: () => printMigrationReport(report) })
}
