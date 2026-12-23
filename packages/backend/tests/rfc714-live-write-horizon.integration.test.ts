// RFC-714 (design §0 第 3.1 条, §3 "B"; AC-3) — the live-write horizon on a real PostgreSQL generation: the daemon's
// business client stamps the first-live-write marker only for a counted write (serving, outside the uncounted scope), the
// first counted commit closes the window once, and a moved-in runtime primes its window from the retained source pointer,
// the marker and the finalized stage. The horizon's own semantics are `rfc714-live-write-horizon.test.ts`. A pure
// PostgreSQL suite: the migration tier runs it (`scripts/ci/backend-shards.ts`).
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { createLiveWriteHorizon, runUncountedWrites } from '@/platform/persistence/liveWriteHorizon'
import {
  createPostgresqlDatabaseClient,
  resetPostgresqlGenerationWriteCacheForTests,
} from '@/platform/persistence/postgresqlDatabaseClient'
import {
  requireDatabaseProviderRuntime,
  resolveDatabaseProviderRuntime,
} from '@/platform/persistence/databaseProviderRuntime'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider, resolveTestProviders } from './helpers/eachProvider'

describeEachProvider(
  'the PostgreSQL client counts through the horizon',
  (h) => {
    const pgTest = test

    const marker = async (): Promise<number | null> => {
      const binding = h.applicationBinding
      if (binding.provider !== 'postgresql') return null
      const rows = await binding.runtime
        .providerPool()
        .unsafe(
          'SELECT first_live_write_at FROM "agent_workflow_meta"."first_write" WHERE generation_id = $1',
          [binding.runtime.generationId],
        )
      const value = (rows[0] as { first_live_write_at: unknown } | undefined)?.first_live_write_at
      return value === null || value === undefined ? null : Number(value)
    }

    pgTest(
      'boot and uncounted writes leave the marker empty; the first counted commit stamps it and closes the window once',
      async () => {
        const binding = h.applicationBinding
        if (binding.provider !== 'postgresql') throw new Error('PostgreSQL only')
        resetPostgresqlGenerationWriteCacheForTests(binding.runtime)
        expect(await marker()).toBeNull()
        const horizon = createLiveWriteHorizon({ rollbackWindow: true })
        // A daemon session's composition holds it until its `resume` serves.
        horizon.holdUntilServing()
        const closed: string[] = []
        horizon.onWindowClosed((reason) => closed.push(reason))
        const db = createPostgresqlDatabaseClient(binding.runtime, {
          liveSchema: persistenceSchemaBinding,
          countsAsLiveWrite: horizon.countsAsLiveWrite,
          onFirstLiveWriteCommitted: horizon.firstLiveWriteCommitted,
        })
        const { maintenanceRuns } = tablesOf(db)
        // A 0-row write before serving (the candidate's `transport-projections` shape).
        await db.delete(maintenanceRuns).where(sql`1 = 0`)
        horizon.startServing()
        // Serving, but uncounted (a derived writer): also through an awaited timer.
        await runUncountedWrites(async () => {
          await db.delete(maintenanceRuns).where(sql`1 = 0`)
          await new Promise<void>((resolve) =>
            setTimeout(
              () =>
                void db
                  .delete(maintenanceRuns)
                  .where(sql`1 = 0`)
                  .then(() => resolve()),
              1,
            ),
          )
        })
        expect(await marker()).toBeNull()
        expect(closed).toEqual([])
        // A counted transaction that rolls back leaves no marker and no callback.
        await expect(
          db.transaction(async (tx) => {
            await tx.delete(tablesOf(tx).maintenanceRuns).where(sql`1 = 0`)
            throw new Error('rolled back')
          }),
        ).rejects.toThrow('rolled back')
        expect(await marker()).toBeNull()
        expect(closed).toEqual([])
        // The first counted write commits with its marker and closes the window, once.
        await db.delete(maintenanceRuns).where(sql`1 = 0`)
        expect(await marker()).not.toBeNull()
        expect(closed).toEqual(['first-live-write'])
        await db.delete(maintenanceRuns).where(sql`1 = 0`)
        expect(closed).toEqual(['first-live-write'])
        expect(horizon.rollbackWindowOpen()).toBe(false)
      },
    )

    pgTest(
      'a runtime no daemon session holds (a CLI command) stamps the marker on its first write',
      async () => {
        // Implementation gate: before the fix a CLI `user create` on a moved-in generation left the marker empty and the
        // offline rollback then restored SQLite without that user.
        const binding = h.applicationBinding
        if (binding.provider !== 'postgresql') throw new Error('PostgreSQL only')
        const pool = binding.runtime.providerPool()
        const resetMarker = () =>
          pool.unsafe(
            'UPDATE "agent_workflow_meta"."first_write" SET first_live_write_at = NULL WHERE generation_id = $1',
            [binding.runtime.generationId],
          )
        const root = mkdtempSync(join(tmpdir(), 'rfc714-cli-'))
        try {
          await resetMarker()
          resetPostgresqlGenerationWriteCacheForTests(binding.runtime)
          const head = persistenceHead()
          const pointerPath = join(root, 'database-generation.json')
          writeGenerationPointerV2({
            pointerPath,
            payload: {
              version: 2,
              schemaEpoch: 2,
              generationId: binding.runtime.generationId,
              provider: 'postgresql',
              role: 'installed',
              database: {
                kind: 'postgresql-target',
                profileRef: `env:${binding.databaseConfig.urlEnv}`,
              },
              contractDigest: head.contract.contract.digest,
              planDigest: head.postgresql.digest,
              operationId: null,
              manifestDigest: null,
              activatedAt: 1,
              previous: null,
            },
          })
          // What a CLI command resolves from the pointer, on this harness's own pool.
          const runtime = requireDatabaseProviderRuntime(
            resolveDatabaseProviderRuntime({
              config: binding.databaseConfig,
              sqlitePath: join(root, 'db.sqlite'),
              generationPointerPath: pointerPath,
              operationsRoot: join(root, 'ops'),
              contract: getLogicalSchemaContract(),
              liveSchema: persistenceSchemaBinding,
              env: { [binding.databaseConfig.urlEnv]: 'postgresql://fixture.invalid/unused' },
              postgresqlPoolFactory: () => ({ ...pool, async close() {} }),
            }),
            'postgresql',
          )
          const db = runtime.openClient()
          await db.delete(tablesOf(db).maintenanceRuns).where(sql`1 = 0`)
          expect(await marker()).not.toBeNull()
        } finally {
          await resetMarker()
          resetPostgresqlGenerationWriteCacheForTests(binding.runtime)
          rmSync(root, { recursive: true, force: true })
        }
      },
    )

    pgTest(
      'a moved-in runtime primes its window from the retained pointer, the marker and the finalized stage',
      async () => {
        const binding = h.applicationBinding
        if (binding.provider !== 'postgresql') throw new Error('PostgreSQL only')
        const root = mkdtempSync(join(tmpdir(), 'rfc714-prime-'))
        try {
          const operationId = 'dbm_rfc714prime01'
          const generationId = `dbg_pg_${operationId.slice(4)}`
          const pool = binding.runtime.providerPool()
          await pool.unsafe(
            'INSERT INTO "agent_workflow_meta"."first_write" (generation_id, first_live_write_at) VALUES ($1, NULL) ON CONFLICT (generation_id) DO UPDATE SET first_live_write_at = NULL',
            [generationId],
          )
          const head = persistenceHead()
          const pointerPath = join(root, 'database-generation.json')
          writeGenerationPointerV2({
            pointerPath,
            payload: {
              version: 2,
              schemaEpoch: 2,
              generationId,
              provider: 'postgresql',
              role: 'installed',
              database: { kind: 'postgresql-target', profileRef: 'env:AW_RFC714_PRIME_URL' },
              contractDigest: head.contract.contract.digest,
              planDigest: head.postgresql.digest,
              operationId,
              manifestDigest: null,
              activatedAt: 1,
              previous: null,
            },
          })
          const options = {
            config: binding.databaseConfig,
            sqlitePath: join(root, 'db.sqlite'),
            generationPointerPath: pointerPath,
            operationsRoot: join(root, 'ops'),
            contract: getLogicalSchemaContract(),
            liveSchema: persistenceSchemaBinding,
            // The pointer names the URL variable and the generation; the pool is this harness's own.
            env: { AW_RFC714_PRIME_URL: 'postgresql://fixture.invalid/unused' },
            postgresqlPoolFactory: () => ({ ...pool, async close() {} }),
          }
          const runtimeFor = () =>
            requireDatabaseProviderRuntime(resolveDatabaseProviderRuntime(options), 'postgresql')
          // No retained source pointer: not a rollback target.
          expect(runtimeFor().liveWriteHorizon.rollbackWindowOpen()).toBe(false)
          writeFileSync(join(root, `.${operationId}-previous-pointer.json`), '{}')
          const open = runtimeFor()
          await open.primeRollbackWindow()
          expect(open.liveWriteHorizon.rollbackWindowOpen()).toBe(true)
          // Unheld (a CLI command) it counts every write; a daemon session's composition holds it until `resume` serves.
          expect(open.liveWriteHorizon.countsAsLiveWrite()).toBe(true)
          open.liveWriteHorizon.holdUntilServing()
          expect(open.liveWriteHorizon.isServing()).toBe(false)
          expect(open.liveWriteHorizon.countsAsLiveWrite()).toBe(false)
          await pool.unsafe(
            'UPDATE "agent_workflow_meta"."first_write" SET first_live_write_at = 1 WHERE generation_id = $1',
            [generationId],
          )
          const written = runtimeFor()
          await written.primeRollbackWindow()
          expect(written.liveWriteHorizon.rollbackWindowOpen()).toBe(false)
          // Unwritten but finalized (a restart after finalize): closed too (implementation gate).
          await pool.unsafe(
            'UPDATE "agent_workflow_meta"."first_write" SET first_live_write_at = NULL WHERE generation_id = $1',
            [generationId],
          )
          await pool.unsafe(
            `INSERT INTO "agent_workflow_meta"."migration_records" (run_id,unit_id,ordinal,kind,table_name,record_json,record_digest) VALUES ($1,'epoch2-copy',0,'source-metadata',NULL,$2,'rfc714') ON CONFLICT (run_id,unit_id,ordinal) DO UPDATE SET record_json=EXCLUDED.record_json`,
            [operationId, JSON.stringify({ stage: 'finalized' })],
          )
          const finalized = runtimeFor()
          await finalized.primeRollbackWindow()
          expect(finalized.liveWriteHorizon.rollbackWindowOpen()).toBe(false)
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      },
    )
  },
  // PostgreSQL only: SQLite has no rollback window (the horizon is closed there; its fence is the C half).
  { providers: resolveTestProviders(process.env).includes('postgresql') ? ['postgresql'] : [] },
)
