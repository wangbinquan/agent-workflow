// RFC-746 D — a move to PostgreSQL over a folder that holds a database on SQLite, with no program running around it.
import { join } from 'node:path'

import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { gateOperationDigests } from '@/modules/collaboration/composition/gateOperationDigests'
import {
  createDatabaseMigrationCoordinator,
  type DatabaseMigrationCoordinatorOptions,
} from '@/modules/system-operations/infrastructure/databaseMigrationCoordinator'
import { createFileSnapshotTracker } from '@/platform/persistence/fileSnapshots'

export function databaseFileOf(appHome: string): string {
  return join(appHome, 'db.sqlite')
}

/** Each move keeps a folder of its own in here. */
export function movesOf(appHome: string): string {
  return join(appHome, 'database-migrations')
}

export function moveCoordinator(
  appHome: string,
  {
    freezeAndDrain = async () => {},
    ...options
  }: Partial<Pick<DatabaseMigrationCoordinatorOptions, 'env' | 'now'>> & {
    /** What still happens in the program before the database is read. */
    readonly freezeAndDrain?: () => Promise<void>
  } = {},
) {
  const contract = getLogicalSchemaContract()
  return createDatabaseMigrationCoordinator({
    schemaHistory: persistenceSchemaBinding.history,
    fileSnapshots: createFileSnapshotTracker(),
    headContract: contract,
    contract,
    gateOperationDigests,
    sqlitePath: databaseFileOf(appHome),
    operationsRoot: movesOf(appHome),
    generationPointerPath: join(appHome, 'database-generation.json'),
    env: {},
    admission: {
      freezeAndDrain,
      async reopenSqlite() {},
      async activatePostgresql() {},
      async openPostgresqlAdmission() {},
    },
    activateTargetConfig() {},
    activateSourceConfig() {},
    ...options,
  })
}
