import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import { frozenEpoch1Contract } from '@/platform/persistence/migration/epoch1/contract'
import { migratePostgresqlSchema } from '@/platform/persistence/migration/legacy/postgresqlMigrator'
import { installFrozenSqlite } from './helpers/rfc395V1Harness'
// AF-D21: live epoch-2 backup/restore, plus a released epoch-1 artifact as converter input.
// RFC-715: the live restore runs through the restore operation on both providers (a new SQLite generation directory;
// a new PostgreSQL generation id in the emptied target, the pointer switched once).
import { expect, test } from 'bun:test'
import { ensureMinDefaultTimeout } from './helpers/minDefaultTimeout'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeEachProvider } from './helpers/eachProvider'
import { describeV3Providers } from './helpers/rfc395V3Harness'
import { seedFrozenPostgresqlSource } from './helpers/rfc395V3/sourceSeeds'
import { integrationInput } from './helpers/rfc395V2/integration'
import { V2MemorySink } from './helpers/rfc395V2MemorySink'
import { runConversion } from '@/platform/persistence/migration/conversion/engine'
import { openFrozenSource } from '@/platform/persistence/migration/freeze/sourceAccess'
import { unpackOldEpochBackup } from '@/platform/persistence/migration/freeze/oldEpochBackup'
import { createBackup } from '@/platform/persistence/sqlite/systemProviderBackup'
import { createPostgresqlProviderBackup } from '@/modules/system-operations/infrastructure/postgresqlProviderBackup'
import { createPortableBackupApplicationAssets } from '@/platform/persistence/portableApplicationAssets'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import {
  readGenerationPointerV2,
  writeGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import { coldRestoreForTest } from './helpers/restoreOperations'
import { liveSqlitePath } from './helpers/restoreLiveHome'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { openDb } from '@/db/client'

// Frozen backup conversion and reopen take about 18 s per CI-scaled case; allow 60 s.
ensureMinDefaultTimeout(60_000)

const permission = 'users:presence'
describeEachProvider(
  'AF-D21 native permission-text backup and restore',
  (h) => {
    test('roundtrips a non-JSON permission through the live provider archive', async () => {
      const home = mkdtempSync(join(tmpdir(), 'native-permission-'))
      try {
        const { users, userPermissionGrants } = tablesOf(h.db)
        await insertOne(h.db, users, {
          id: 'permission-user',
          username: 'permission-user',
          displayName: 'Permission user',
          role: 'user',
          createdAt: 1,
          updatedAt: 1,
        })
        await insertOne(h.db, userPermissionGrants, {
          userId: 'permission-user',
          permission,
          grantedAt: 1,
        })
        const source = h.applicationBinding
        if (source.provider === 'sqlite') {
          const backup = await createBackup({
            contract: getLogicalSchemaContract(),
            db: source.db,
            appHome: home,
          })
          const appHome = join(home, 'restored')
          await coldRestoreForTest(backup.path, {
            schemaHistory: persistenceSchemaBinding.history,
            appHome,
            noSafetyBackup: true,
          })
          const restored = openDb({ path: liveSqlitePath(appHome) })
          try {
            expect(
              restored.$client.query('SELECT permission FROM user_permission_grants').all(),
            ).toEqual([{ permission }])
          } finally {
            restored.$client.close()
          }
        } else {
          const head = persistenceHead()
          writeGenerationPointerV2({
            pointerPath: join(home, 'database-generation.json'),
            payload: {
              version: 2,
              schemaEpoch: 2,
              generationId: source.runtime.generationId,
              provider: 'postgresql',
              role: 'installed',
              database: {
                kind: 'postgresql-target',
                profileRef: `env:${source.databaseConfig.urlEnv}`,
              },
              contractDigest: head.contract.contract.digest,
              planDigest: head.postgresql.digest,
              operationId: null,
              manifestDigest: null,
              activatedAt: 1,
              previous: null,
            },
          })
          const backup = await createPostgresqlProviderBackup({
            schemaHistory: persistenceSchemaBinding.history,
            headContract: getLogicalSchemaContract(),
            contract: getLogicalSchemaContract(),
            runtime: source.runtime,
            application: createPortableBackupApplicationAssets({ db: h.db }),
            appHome: home,
          })
          const target = h.database(1).applicationBinding
          if (target.provider !== 'postgresql') throw new Error('target provider mismatch')
          await h.database(1).executeFixtureDdl('DROP SCHEMA agent_workflow CASCADE')
          await h.database(1).executeFixtureDdl('DROP SCHEMA agent_workflow_meta CASCADE')
          // The restore targets the configured (emptied) database through its profile: the second harness database
          // is named in the environment the restore reads.
          const [{ name }] = (await target.runtime
            .providerPool()
            .unsafe('SELECT current_database() AS name')) as [{ name: string }]
          const url = new URL(process.env[target.databaseConfig.urlEnv] ?? '')
          url.pathname = `/${name}`
          const appHome = join(home, 'restored')
          const restored = await coldRestoreForTest(backup.path, {
            schemaHistory: persistenceSchemaBinding.history,
            appHome,
            databaseConfig: target.databaseConfig,
            env: { ...process.env, [target.databaseConfig.urlEnv]: url.toString() },
            noSafetyBackup: true,
          })
          expect(
            await target.runtime
              .providerPool()
              .unsafe('SELECT permission FROM agent_workflow.user_permission_grants'),
          ).toEqual([{ permission }])
          // RFC-715: the restored target serves a NEW generation id, and the new home's pointer names it.
          const pointer = readGenerationPointerV2(join(appHome, 'database-generation.json'))
          expect(pointer.payload.generationId).toBe(restored.operation.payload.generationId)
          expect(
            await target.runtime
              .providerPool()
              .unsafe(
                "SELECT generation_id FROM agent_workflow_meta.generations WHERE state = 'active'",
              ),
          ).toEqual([{ generation_id: restored.operation.payload.generationId }])
        }
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })
  },
  { databaseCount: 2 },
)

describeV3Providers('AF-D21 permission-text epoch-1 artifact conversion', (v3) => {
  const h = v3.source
  async function timed<T>(format: string, stage: string, body: () => Promise<T>): Promise<T> {
    const started = performance.now()
    try {
      return await body()
    } finally {
      console.info(
        'permission-backup-timing',
        JSON.stringify({
          provider: h.sourceHarness.provider,
          format,
          stage,
          milliseconds: Math.round(performance.now() - started),
        }),
      )
    }
  }
  for (const format of ['text', 'v8-json'] as const)
    test(`BF-D20 converts a real released ${format} permission backup with its stored text unchanged`, async () => {
      // The physical PG reference must still be empty. The v8 fixture installs
      // its version directly, so random order must not rely on the text case
      // having warmed the manifest through h.install() first.
      await h.sourceHarness.manifest()
      const history = await loadFrozenEpoch1History()
      const version =
        format === 'text'
          ? await timed(format, 'install', () => h.install())
          : history.postgresql.versions.at(-2)!
      if (format === 'v8-json') {
        if (h.sourceHarness.provider === 'sqlite')
          await installFrozenSqlite(h.sourceHarness.sqlite, version.sqliteMigrations.length)
        else
          await migratePostgresqlSchema({
            runtime: h.sourceHarness.runtime,
            headContract: frozenEpoch1Contract,
            plan: version.plan,
          })
        if (h.sourceHarness.provider === 'postgresql') await seedFrozenPostgresqlSource(h, version)
        expect(
          version.contract.tables
            .find((table) => table.id === 'user_permission_grants')!
            .columns.find((column) => column.name === 'permission')!.logicalCodec,
        ).toBe('json-text')
      }
      const storedPermission = format === 'v8-json' ? JSON.stringify(permission) : permission
      await h.write('users', [
        {
          id: 'permission-user',
          username: 'permission-user',
          display_name: 'Permission user',
          role: 'user',
          created_at: 1,
          updated_at: 1,
        },
      ])
      await h.write('user_permission_grants', [
        { user_id: 'permission-user', permission: storedPermission, granted_at: 1 },
      ])
      const backup = await timed(format, 'export', () => h.sourceHarness.backup(version))
      try {
        // The shared reader fixture also supplies a hosted header; this case is a portable SQLite archive.
        if (h.sourceHarness.provider === 'sqlite') rmSync(join(backup.root, 'hosted-backup.json'))
        const unpacked = await unpackOldEpochBackup({
          artifact: backup.root,
          destination: join(h.sourceHarness.operationRoot, 'permission-unpacked'),
        })
        const scratch = async () => ({ runtime: v3.runtime, async close() {} })
        const request = {
          location: { kind: 'backup' as const, ...unpacked, artifact: backup.root },
          manifest: await h.sourceHarness.manifest(),
          emptyTables: [],
          operationRoot: join(h.sourceHarness.operationRoot, 'permission-convert'),
          ...(h.sourceHarness.provider === 'postgresql'
            ? {
                createScratchPostgresql: scratch,
                reopenScratchPostgresql: scratch,
              }
            : {}),
        }
        let source = await timed(format, 'preflight', () => openFrozenSource(request))
        if (source.preUpgrade) {
          const expected = {
            watermark: source.watermark,
            preUpgradeWatermark: source.preUpgrade.preflight.watermark,
            sourceGenerationId: source.preflight.sourceGenerationId,
          }
          await source.close()
          source = await timed(format, 'reopen', () => openFrozenSource({ ...request, expected }))
          expect(source.preUpgrade).not.toBeNull()
        }
        try {
          const input = await timed(format, 'conversion-input', () =>
            integrationInput(h, {
              source: source.reader,
              ...(source.preUpgrade
                ? {
                    preUpgradeSource: source.preUpgrade.reader,
                    preUpgradePreflight: source.preUpgrade.preflight,
                  }
                : {}),
            }),
          )
          const sink = new V2MemorySink()
          const result = await timed(format, 'conversion', () => runConversion(input, sink))
          expect(result.plan.blocks).toEqual([])
          expect(sink.rows('user_permission_grants')).toContainEqual(
            expect.objectContaining({ user_id: 'permission-user', permission: storedPermission }),
          )
        } finally {
          await source.close()
        }
      } finally {
        backup.close()
        if (h.sourceHarness.provider === 'postgresql')
          await v3.runtime
            .providerPool()
            .unsafe('DROP TABLE IF EXISTS public.aw_epoch1_upgrade_scratch')
      }
    })
})
