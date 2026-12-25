// RFC-349 T6 — the normal Settings/CLI backup is a provider-neutral archive:
// PostgreSQL contributes logical rows and carries frozen evidence in epoch-2 metadata,
// and never fabricates a db.sqlite or depends on pg_dump.

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// RFC-716: `postgresqlProviderBackup.ts` merged into the coordinator file; the backup goes through the backup use case's
// publication (staging, read-back, receipt) — `createPostgresqlBackup` is that path for a test.
import type { PostgresqlProviderBackupError } from '@/modules/system-operations/infrastructure/postgresqlAdminBackupCoordinator'
import { createPostgresqlBackup as createPostgresqlProviderBackup } from './helpers/backups'
import { writeGenerationPointerV2 } from '@/platform/persistence/generationPointerV2'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { openDb } from './helpers/sqliteDatabase'
import { openSqliteLogicalSource } from '@/platform/persistence/sqliteLogicalSource'
import { readLogicalDatabaseBackupEnvelope } from '@/platform/persistence/logicalDatabaseExport'
import { verifyEpochMetadataSnapshot } from '@/platform/persistence/schema/history/metadataSnapshot'
import type { PostgresqlLogicalSource } from '@/platform/persistence/postgresqlLogicalSource'
import type {
  PostgresqlDatabaseRuntime,
  PostgresqlPool,
} from '@/platform/persistence/postgresqlRuntime'
import { readManifest } from '@/platform/persistence/sqlite/systemBackupManifest'
// RFC-717: the archive members are their owners' participants; this envelope test binds stand-ins for the workflow and
// worktree members (the real worktree archive mechanism, Task Execution's) and the real skills member.
import type { BackupArchiveMembers } from '@/modules/system-operations/composition/required-ports'
import { captureWorktreeRows } from '@/modules/task-execution/infrastructure/local/worktreeArchive'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { extractTarGz } from '@/platform/persistence/archive'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { workflowFixture } from './helpers/model'

const roots: string[] = []
const CONTRACT = getLogicalSchemaContract()
const archivedBytes = Buffer.from('{"id":"legacy-1","value":"preserved"}')

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const value = mkdtempSync(join(tmpdir(), 'rfc349-postgresql-backup-'))
  roots.push(value)
  return value
}

async function livePostgresqlFixture() {
  const appHome = tempRoot()
  const dbPath = join(appHome, 'native-fixture.sqlite')
  const db = openDb({ path: dbPath })
  let generationId: string
  try {
    await workflowFixture(db, { id: 'active-1', name: 'live', definition: '{}' })
    generationId = (
      db.$client
        .query("SELECT generation_id FROM aw_meta_generations WHERE state='active'")
        .get() as { generation_id: string }
    ).generation_id
    db.$client
      .query(
        "INSERT INTO aw_meta_migration_archives (run_id,archive_ref,unit_id,kind,source_table,format,rows,byte_size,bytes) VALUES ('frozen-run','legacy-1','unit-1','retired-table','code_artifacts','raw-chunk@1',1,?,?)",
      )
      .run(archivedBytes.byteLength, archivedBytes)
    db.$client.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    db.$client.close()
  }
  writeGenerationPointerV2({
    pointerPath: join(appHome, 'database-generation.json'),
    payload: {
      version: 2,
      schemaEpoch: 2,
      generationId,
      provider: 'postgresql',
      role: 'installed',
      database: { kind: 'postgresql-target', profileRef: 'RFC349_TEST_DATABASE_URL' },
      contractDigest: persistenceHead().contract.contract.digest,
      planDigest: persistenceHead().postgresql.digest,
      operationId: null,
      manifestDigest: null,
      activatedAt: 1,
      previous: null,
    },
  })
  const worktreePath = join(appHome, 'active-worktree')
  const repoPath = join(appHome, 'cached-repo')
  mkdirSync(worktreePath, { recursive: true })
  mkdirSync(repoPath, { recursive: true })
  writeFileSync(join(worktreePath, 'tracked.txt'), 'live PostgreSQL worktree\n')
  // RFC-359 W9：workflow / worktree 的行选择已经合成中立实现并由组合根注入，
  // 这条适配器不再自己拿裸连接池去查业务表——池上任何一条查询都是回归。
  const pool: PostgresqlPool = {
    async reserve() {
      throw new Error('provider backup assets must not reserve a connection')
    },
    unsafe(sql: string) {
      throw new Error(`PostgreSQL provider backup must not query the pool: ${sql}`)
    },
    async close() {},
  }
  const runtime = {
    provider: 'postgresql',
    generationId,
    providerPool: () => pool,
  } as PostgresqlDatabaseRuntime
  return { appHome, runtime, worktreePath, repoPath, generationId, dbPath }
}

/** The stand-in members read no database: any access through this handle is a test bug. */
const NO_DATABASE = new Proxy({} as PersistenceDb, {
  get(_target, property) {
    throw new Error(`the stand-in members read no database (accessed ${String(property)})`)
  },
})

/**
 * 归档信封用例只关心「一份 workflow YAML + 一份 worktree tar 进了包」，
 * 行选择本身的双引擎判据在
 * `rfc359-w9-system-operations-application-assets-conformance.test.ts` 里对真库跑。
 * worktree 那半仍走**真的**归档机制，tar 断言才有意义。
 */
function fixtureMembers(fixture: {
  readonly worktreePath: string
  readonly repoPath: string
}): BackupArchiveMembers {
  const real = composeBackupArchiveMembers()
  return {
    ...real,
    workflows: {
      async exportWorkflows(destination: string) {
        writeFileSync(
          join(destination, '01ARZ3NDEKTSV4RRFFQ69G5FAV.yaml'),
          'id: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nname: PostgreSQL backup workflow\n',
          'utf-8',
        )
        return 1
      },
    },
    worktrees: {
      ...real.worktrees,
      async capture(stagingDirectory: string) {
        const result = await captureWorktreeRows(
          [
            {
              id: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
              worktreePath: fixture.worktreePath,
              branch: 'agent-workflow/postgresql-backup',
              repoPath: fixture.repoPath,
              baseCommit: null,
            },
          ],
          stagingDirectory,
        )
        return { captured: result.captured.length, skipped: result.skipped }
      },
    },
  }
}

// Portable adapter unit: canonical rows and metadata come from a real native
// SQLite fixture. The PostgreSQL snapshot mechanism is covered on the real
// provider by rfc359-w8-logical-source-conformance.test.ts.
async function logicalSource(
  fixture: Awaited<ReturnType<typeof livePostgresqlFixture>>,
  onClose: () => void,
): Promise<PostgresqlLogicalSource> {
  const source = openSqliteLogicalSource({
    metaTables: persistenceSchemaBinding.history.metaTables,
    path: fixture.dbPath,
    contract: CONTRACT,
  })
  const sqliteSnapshot = await source.preflight()
  const snapshot = Object.freeze({
    databaseFingerprint: sqliteSnapshot.databaseFingerprint,
    generationId: fixture.generationId,
    schemaDigest: CONTRACT.digest,
    totalRows: sqliteSnapshot.totalRows,
    tableRows: sqliteSnapshot.tableRows,
  })
  return {
    provider: 'postgresql',
    generationId: fixture.generationId,
    async preflight() {
      return snapshot
    },
    async assertUnchanged(expected) {
      expect(expected).toBe(snapshot)
      await source.assertUnchanged(sqliteSnapshot)
    },
    readChunk: (table, afterKey, limit) => source.readChunk(table, afterKey, limit),
    readMetadata: () => source.readMetadata!(),
    async close() {
      await source.close()
      onClose()
    },
  }
}

describe('RFC-349 PostgreSQL provider backup', () => {
  test('packages live PostgreSQL rows and preserved legacy rows without db.sqlite', async () => {
    const fixture = await livePostgresqlFixture()
    writeFileSync(join(fixture.appHome, 'config.json'), '{"database":{"provider":"postgresql"}}')
    mkdirSync(join(fixture.appHome, 'skills', 'demo'), { recursive: true })
    writeFileSync(join(fixture.appHome, 'skills', 'demo', 'SKILL.md'), 'demo')
    let closed = 0

    const backup = await createPostgresqlProviderBackup({
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      appHome: fixture.appHome,
      runtime: fixture.runtime,
      contract: CONTRACT,
      now: 5,
      includeWorktrees: true,
      db: NO_DATABASE,
      members: fixtureMembers(fixture),
      openLogicalSource: async () => logicalSource(fixture, () => (closed += 1)),
    })

    const extracted = tempRoot()
    await extractTarGz(backup.path, extracted)
    expect(backup.contents).toEqual({ workflows: 1, skills: 1, config: true, db: true })
    expect(closed).toBe(1)
    expect(existsSync(join(extracted, 'db.sqlite'))).toBe(false)
    expect(existsSync(join(extracted, 'workflows', '01ARZ3NDEKTSV4RRFFQ69G5FAV.yaml'))).toBe(true)
    expect(existsSync(join(extracted, 'worktrees', '01ARZ3NDEKTSV4RRFFQ69G5FAW.tar.gz'))).toBe(true)
    const manifest = readManifest(extracted)
    expect(manifest).toMatchObject({
      manifestVersion: 2,
      includesWorktrees: true,
      migration: { lastHash: null, lastCreatedAt: null },
      database: {
        provider: 'postgresql',
        sourceGenerationId: fixture.generationId,
        schemaDigest: CONTRACT.digest,
        rawSqlitePath: null,
      },
    })
    if (manifest?.manifestVersion !== 2) throw new Error('expected backup manifest v2')
    const envelope = readLogicalDatabaseBackupEnvelope({
      artifactRoot: join(extracted, manifest.database.logicalPath),
      expectedFileDigest: manifest.database.envelopeFileDigest,
    })
    expect(envelope.payload).toMatchObject({
      sourceProvider: 'postgresql',
      sourceGenerationId: fixture.generationId,
      archiveRows: 0,
      // RFC-602 adds 10 derived history index tables to the previous 234;
      // RFC-616 adds the two process-metrics tables of run observation;
      // RFC-633 adds the six tables of its statistics projection;
      // RFC-731 adds the change narrative record.
      activeTableCount: 256,
      archiveOnlyTableCount: 0,
    })
    const nativeSource = openSqliteLogicalSource({
      metaTables: persistenceSchemaBinding.history.metaTables,
      path: fixture.dbPath,
      contract: CONTRACT,
    })
    try {
      const snapshot = await nativeSource.preflight()
      expect(envelope.payload.activeRows).toBe(snapshot.totalRows)
      expect(snapshot.tableRows.workflows).toBe(1)
      const metadata = verifyEpochMetadataSnapshot(
        JSON.parse(
          readFileSync(
            join(extracted, manifest.database.logicalPath, 'epoch2-metadata.json'),
            'utf8',
          ),
        ),
        persistenceSchemaBinding.history.metaTables,
      )
      expect(metadata).toEqual(await nativeSource.readMetadata!())
      expect(
        metadata.payload.tables.find((table) => table.name === 'migration_archives')!.rows,
      ).toHaveLength(1)
    } finally {
      await nativeSource.close()
    }
  })

  // RFC-426: the scheduled request every deployment's scheduled backup now sends lands in the rotatable `scheduled`
  // family without worktrees (`docs/disaster-recovery.md` §1.2 / §6) — before RFC-426 the standalone PostgreSQL path
  // never passed the kind, so its scheduled backups were written as manual `agent-workflow-*` archives.
  test('a scheduled request writes a scheduled-* archive without worktrees', async () => {
    const fixture = await livePostgresqlFixture()
    writeFileSync(join(fixture.appHome, 'config.json'), '{"database":{"provider":"postgresql"}}')

    const backup = await createPostgresqlProviderBackup({
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      appHome: fixture.appHome,
      runtime: fixture.runtime,
      contract: CONTRACT,
      now: 7,
      kind: 'scheduled',
      includeWorktrees: false,
      db: NO_DATABASE,
      members: fixtureMembers(fixture),
      openLogicalSource: async () => logicalSource(fixture, () => {}),
    })

    expect(backup.path.startsWith(join(fixture.appHome, 'backups', 'scheduled-'))).toBe(true)
    const extracted = tempRoot()
    await extractTarGz(backup.path, extracted)
    expect(existsSync(join(extracted, 'worktrees'))).toBe(false)
    expect(readManifest(extracted)).toMatchObject({ kind: 'scheduled', includesWorktrees: false })
  })

  test('refuses a PostgreSQL adapter when the durable live pointer is SQLite', async () => {
    const appHome = tempRoot()
    let opened = false
    const runtime = {
      provider: 'postgresql',
      generationId: 'dbg_wrong_provider',
    } as PostgresqlDatabaseRuntime
    await expect(
      createPostgresqlProviderBackup({
        schemaHistory: persistenceSchemaBinding.history,
        headContract: getLogicalSchemaContract(),
        appHome,
        runtime,
        contract: CONTRACT,
        db: NO_DATABASE,
        members: {
          ...composeBackupArchiveMembers(),
          workflows: {
            async exportWorkflows() {
              return 0
            },
          },
        },
        openLogicalSource: async () => {
          opened = true
          throw new Error('wrong provider must not open a source')
        },
      }),
    ).rejects.toMatchObject({
      name: 'PostgresqlProviderBackupError',
      code: 'postgresql-backup-generation',
    } satisfies Partial<PostgresqlProviderBackupError>)
    expect(opened).toBe(false)
  })
})
