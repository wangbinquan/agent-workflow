// RFC-474: the `migration-report` command's analysis over the database it is given (RFC-739: system-operations opens the
// installed database as it is; bootstrap closes it before the command prints).
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { readLegacyAssets, type LegacyAssetReading } from '../application/legacyAssetReading'
import { collectLegacyAssets } from '../infrastructure/migrationAssets'

export function createLegacyAssetReading(db: PersistenceDb): Promise<LegacyAssetReading> {
  return readLegacyAssets(() => collectLegacyAssets(db), Date.now)
}
