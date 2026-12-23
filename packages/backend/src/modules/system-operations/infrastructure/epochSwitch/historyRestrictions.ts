import { valueDigest } from '@/platform/persistence/migration/conversion/digest'
import type { PersistedHistoryRestriction } from '@/platform/persistence/migration/run/types'
import { compareMigrationBytes } from './metaStore'

export function historyRestrictionsDigest(
  restrictions: readonly PersistedHistoryRestriction[],
): string {
  return valueDigest(
    [...restrictions].sort((a, b) =>
      compareMigrationBytes(
        JSON.stringify([a.runId, a.sourceTable, a.sourcePhase, a.sourceKey, a.ordinal]),
        JSON.stringify([b.runId, b.sourceTable, b.sourcePhase, b.sourceKey, b.ordinal]),
      ),
    ),
  )
}
