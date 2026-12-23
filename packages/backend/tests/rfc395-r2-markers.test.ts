// RFC-395 II-b R2: real epoch-1 refusal seams and equal first-committed-write markers on both engines.
import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import {
  assertMigrationHistory,
  readExpectedMigrationChain,
} from './helpers/epoch1Protocol/schemaAdmission'
import { openDb } from './helpers/epoch1Protocol/sqliteClient'
import { migratePostgresqlSchema } from '@/platform/persistence/migration/legacy/postgresqlMigrator'
import type { LogicalSchemaContract } from '@/platform/persistence/schema/contractTypes'
import { digestSchemaContract } from '@/platform/persistence/schema/canonical'
import { buildPostgresqlSchemaPlan } from '@/platform/persistence/migration/legacy/postgresqlSchema'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import {
  firstLiveWriteAt,
  initializeFirstWriteMarker,
  installTargetSentinel,
} from '@/platform/persistence/schema/history/markers'
import { sql } from 'drizzle-orm'
import { persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/infrastructure/persistence/migrationMetaTables'
import {
  createPostgresqlDatabaseSession,
  createSqliteDatabaseSession,
  type DatabaseSession,
} from '@/platform/persistence/databaseTransaction'
import { createPostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { rawExec, rawRows } from '@/platform/persistence/queryHelpers'
import { guardSqliteGenerationWrites } from '@/platform/persistence/sqliteGenerationFence'
import { describeR2Providers, type R2TargetHarness } from './helpers/rfc395R2Harness'
import { r2Registry } from './helpers/rfc395R2Schema'
import { bindSqliteClient } from './helpers/sqliteDatabase'

/** The sessions of a live daemon on the installed generation: this process, and the next one, which knows no marker. */
function liveSessions(
  h: R2TargetHarness,
  generationId: string,
): { readonly current: DatabaseSession; restarted(): DatabaseSession } {
  if (h.provider === 'sqlite') {
    const forgetMarker = guardSqliteGenerationWrites(h.sqlite, generationId)
    const current = createSqliteDatabaseSession(bindSqliteClient(h.sqlite))
    return {
      current,
      restarted() {
        forgetMarker()
        return current
      },
    }
  }
  const open = () =>
    createPostgresqlDatabaseSession(
      createPostgresqlDatabaseClient({ ...h.runtime }, { liveSchema: persistenceSchemaBinding }),
    )
  return { current: open(), restarted: open }
}

describeR2Providers('RFC-395 R2 target markers', (h) => {
  test('the real epoch-1 migration/admission path refuses a target database', async () => {
    await h.apply(createHistoryVersion({ registry: r2Registry(), slug: 'baseline' }))
    if (h.provider === 'sqlite') {
      const migrationsFolder = resolve(import.meta.dir, '../db/migrations')
      expect(() =>
        assertMigrationHistory(h.sqlite, {
          dbPath: h.sqlitePath,
          expected: readExpectedMigrationChain(migrationsFolder),
          stage: 'migration-history-preflight',
          allowPrefix: true,
        }),
      ).toThrow('migration-history-preflight')
      expect(() => openDb({ path: h.sqlitePath, migrationsFolder })).toThrow(
        'migration-history-preflight',
      )
    } else {
      const contract = {
        contractVersion: 2,
        sourceProjection: 'sqlite' as const,
        sourceTableCount: 0,
        activeTableCount: 0,
        archiveOnlyTableCount: 0,
        tables: [],
      }
      const headContract: LogicalSchemaContract = {
        ...contract,
        digest: digestSchemaContract(contract),
      }
      await expect(
        migratePostgresqlSchema({
          runtime: h.runtime,
          headContract,
          plan: buildPostgresqlSchemaPlan(headContract),
        }),
      ).rejects.toMatchObject({ code: 'postgresql-schema-partial' })
      await h.pool.unsafe('DROP SCHEMA agent_workflow CASCADE')
      await h.pool.unsafe('DROP SCHEMA agent_workflow_meta CASCADE')
      await installTargetSentinel(h.native)
      const migrate = () =>
        migratePostgresqlSchema({
          runtime: h.runtime,
          headContract,
          plan: buildPostgresqlSchemaPlan(headContract),
        })
      await expect(migrate()).rejects.toMatchObject({ code: 'postgresql-schema-partial' })
      await h.pool.unsafe('DROP TABLE agent_workflow_meta.schema_migrations')
      // Without the sentinel the same otherwise-empty engine is accepted.
      expect(await migrate()).toBeDefined()
      await h.pool.unsafe('DROP SCHEMA agent_workflow CASCADE')
      await h.pool.unsafe('DROP SCHEMA agent_workflow_meta CASCADE')
      await h.apply(createHistoryVersion({ registry: r2Registry(), slug: 'baseline' }))
    }
    expect(await h.native.execute(`SELECT id FROM ${h.table('r2_items')}`)).toEqual([])
  })
  test('read-only work and rollback do not mark; the first committed business write is permanent', async () => {
    const generation = h.provider === 'sqlite' ? 'dbg_rfc395_firstwrite' : h.runtime.generationId
    await h.installHead(createHistoryVersion({ registry: r2Registry(), slug: 'baseline' }), {
      generationId: generation,
      metaTables: EPOCH2_META_TABLES,
    })
    const live = liveSessions(h, generation)
    const insert = async (session: DatabaseSession, id: string) =>
      session.transaction(async (tx) => {
        await rawExec(tx, sql.raw(`INSERT INTO ${h.table('r2_items')} (id) VALUES ('${id}')`))
        if (id === 'rolled-back') throw new Error('rollback')
      })
    expect(await firstLiveWriteAt(h.native, generation)).toBeNull()
    await live.current.transaction(async (tx) => {
      expect(await rawRows(tx, sql.raw(`SELECT id FROM ${h.table('r2_items')}`))).toEqual([])
    })
    expect(await firstLiveWriteAt(h.native, generation)).toBeNull()
    await expect(insert(live.current, 'rolled-back')).rejects.toThrow('rollback')
    expect(await firstLiveWriteAt(h.native, generation)).toBeNull()
    expect(await h.native.execute(`SELECT id FROM ${h.table('r2_items')}`)).toEqual([])
    await insert(live.current, 'committed')
    const first = await firstLiveWriteAt(h.native, generation)
    expect(first).not.toBeNull()
    // The marker holds the clock's milliseconds: let it move on, so that a second marking would show.
    await Bun.sleep(5)
    await insert(live.current, 'later')
    await insert(live.restarted(), 'after-restart')
    await initializeFirstWriteMarker(h.native, generation)
    expect(await firstLiveWriteAt(h.native, generation)).toBe(first)
    await expect(firstLiveWriteAt(h.native, 'missing')).rejects.toThrow('marker-missing')
  })
})
