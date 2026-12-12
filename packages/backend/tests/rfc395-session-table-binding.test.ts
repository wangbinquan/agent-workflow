import {
  databaseSessionFor,
  databaseTransactionIsActive,
} from '@/platform/persistence/databaseTransaction'
import { sql } from 'drizzle-orm'
import { rawExec } from '@/platform/persistence/queryHelpers'
// RFC-395 T18 X1: frozen provider clients and inherited transaction handles retain their bindings.
import { expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import { schemaFixtureDb } from './helpers/schemaFixture'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import {
  bindDatabaseHandle,
  inheritDatabaseHandle,
  tablesOf,
  engineForHandle,
} from '@/platform/persistence/sessionTables'

test('frozen native handles and clients resolve tables through their bound provider identity', () => {
  const db = schemaFixtureDb()
  const tables = tablesOf(db)
  const engine = engineForHandle(db)
  const client = Object.freeze({})
  const handle = Object.freeze({ session: { client } })
  expect(bindDatabaseHandle(handle, tables, engine, persistenceSchemaBinding)).toBe(handle)
  expect(tablesOf(handle)).toBe(tables)
  const transaction = Object.freeze({ session: { client } })
  expect(tablesOf(transaction)).toBe(tables)
  expect(engineForHandle(transaction)).toBe(engine)
  const inherited = Object.freeze({})
  expect(inheritDatabaseHandle(inherited, transaction)).toBe(inherited)
  expect(tablesOf(inherited)).toBe(tables)
  expect(engineForHandle(inherited)).toBe(engine)
})

test('a re-bound frozen client uses its explicit context without changing its properties', () => {
  const db = schemaFixtureDb()
  const client = {}
  const handle = { session: { client } }
  const tables = tablesOf(db)
  const engine = engineForHandle(db)
  bindDatabaseHandle(handle, tables, engine, persistenceSchemaBinding)
  Object.freeze(handle)
  Object.freeze(client)
  expect(() => bindDatabaseHandle(handle, tables, engine, persistenceSchemaBinding)).not.toThrow()
  expect(tablesOf({ session: { client } })).toBe(tables)
})

// RFC-696 T2c (B6): keep DDL/DML transaction probing on an isolated per-test SQLite DB instead of
// mutating the shared read-only `schemaFixtureDb()` reflection handle.
describeEachProvider(
  'proxy and original SQLite handles share one transaction and roll back together',
  (harness) => {
    test('rolls back nested writes through a proxy handle', async () => {
      const db = harness.db
      await rawExec(db, sql.raw('CREATE TABLE x1_transaction_probe (value INTEGER NOT NULL)'))
      const proxy = new Proxy(db, {})
      try {
        await expect(
          databaseSessionFor(proxy).transaction(async () => {
            expect(databaseTransactionIsActive(db)).toBe(true)
            await databaseSessionFor(db).transaction(async (tx) => {
              await rawExec(tx, sql.raw('INSERT INTO x1_transaction_probe VALUES (1)'))
            })
            throw new Error('rollback-proxy')
          }),
        ).rejects.toThrow('rollback-proxy')
        const rows = (db as unknown as { all(q: ReturnType<typeof sql.raw>): unknown[] }).all(
          sql.raw('SELECT value FROM x1_transaction_probe'),
        )
        expect(rows).toEqual([])
      } finally {
        await rawExec(db, sql.raw('DROP TABLE IF EXISTS x1_transaction_probe'))
      }
    })
  },
  { providers: ['sqlite'] },
)
