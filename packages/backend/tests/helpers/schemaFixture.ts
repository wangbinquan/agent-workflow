// RFC-395 I-b / RFC-696 T2c (B6): schema reflection uses an immutable, read-only native handle
// (`PRAGMA query_only = ON`) with the matching table set; it never mutates or closes across files.
import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import { nativeTableSets, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import {
  afterCommitEventPumpSlotOf,
  bindDatabaseHandle,
} from '@/platform/persistence/sessionTables'
import { createSqliteCapabilities } from '@/platform/persistence/capabilities'

function createImmutableSchemaFixtureHandle(): DbClient {
  const raw = new Database(':memory:')
  raw.exec('PRAGMA query_only = ON')
  const bound = bindDatabaseHandle(
    drizzle(raw, { schema: nativeTableSets.sqlite }),
    nativeTableSets.sqlite,
    createSqliteCapabilities(),
    persistenceSchemaBinding,
  )
  const pumpSlot = afterCommitEventPumpSlotOf(bound)
  if (pumpSlot !== undefined) Object.freeze(pumpSlot)
  Object.freeze(bound)
  return bound
}

const READONLY_SCHEMA_FIXTURE_HANDLE: DbClient = createImmutableSchemaFixtureHandle()

export function schemaFixtureDb(): DbClient {
  return READONLY_SCHEMA_FIXTURE_HANDLE
}
