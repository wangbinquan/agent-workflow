// The SQLite client bound to this binary's live schema, for tests and development scripts. Production passes the schema
// explicitly (`bootstrap/` → `platform/persistence/sqlite/databaseClient.ts`, RFC-733); nothing in `src/` opens an
// in-memory database.
import type { Database } from 'bun:sqlite'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import {
  bindSqliteClient as bindClient,
  openDb as openClient,
  type DbClient,
  type OpenDbOptions,
} from '@/platform/persistence/sqlite/databaseClient'
import { guardSqliteGenerationWrites } from '@/platform/persistence/sqliteGenerationFence'
import { createSqliteBaseline } from './persistenceBaseline'

export interface CreateInMemoryDbOptions {
  /**
   * RFC-221: historical tests model an already-administered installation ('ready', the default: the first
   * administrator is marked complete); bootstrap-specific tests opt into the fresh-install state ('required').
   */
  bootstrap?: 'ready' | 'required'
}

export function openDb(options: OpenDbOptions): DbClient {
  return openClient(persistenceSchemaBinding, options)
}

/** Bind an already installed SQLite image with the same native semantics as openDb. */
export function bindSqliteClient(sqlite: Database): DbClient {
  return bindClient(persistenceSchemaBinding, sqlite)
}

/** Hydrate an independent epoch-2 baseline with install-only seeds and one active generation. */
export function createInMemoryDb(options: CreateInMemoryDbOptions = {}): DbClient {
  const sqlite = createSqliteBaseline(options)
  guardSqliteGenerationWrites(sqlite)
  return bindSqliteClient(sqlite)
}
