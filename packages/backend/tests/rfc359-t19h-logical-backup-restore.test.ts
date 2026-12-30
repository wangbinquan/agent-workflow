// BF-D9: native epoch-2 backup/restore preserves business and archived bytes,
// verifies complete contracts before prepare, and releases targets on failure.
//
// RFC-401: the protocol cases build their original artifact at the history root, an older epoch-2
// version than the head (0001 / 0002 add whole tables). Restoring it crosses those additive edges:
// old rows are re-encoded into the head tables and the added tables restore empty, also into a real
// PostgreSQL head. While the history held a single version the root *was* the head, so this file
// never exercised that bridge. The native provider round trips stay on the head.
//
// RFC-715: the two real PostgreSQL restores run through the restore operation (the provider-restore wrapper is gone):
// a cold restore into an emptied database from a new home, which installs a NEW generation id (`dbg_restore_<h>`) and
// leaves the backup's own generation retired lineage — the generation id of the live installation is never reused.
//
// RFC-746: the backup also holds a memory. Its table has grown the reference to the compared memory since the root version;
// a restored memory must be there, whole, with that column empty.
//
// RFC-749: a home without the file that names its PostgreSQL database may be the one that uses the configured database. A
// staging there that finds the target in use is told to copy that file back, no longer only to look for an empty target.
import { persistenceHead, persistenceHistory } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import { createSqliteBaselineFor } from './helpers/persistenceBaseline'
import { bindSqliteClient } from './helpers/sqliteDatabase'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { materializeTableSets } from '@/platform/persistence/schema/nativeTables'
import { registryFromContract } from '@/platform/persistence/schema/contract'
import { bindDatabaseHandle } from '@/platform/persistence/sessionTables'
import { createSqliteCapabilities } from '@/platform/persistence/capabilities'
import type { RuntimeSchemaBinding } from '@/platform/persistence/schema/tables'
import { taskFixture } from './helpers/model/task'
import { nodeRunFixture } from './helpers/model/nodeRun'
import type { EpochMetadataSnapshot } from '@/platform/persistence/schema/history/metadataSnapshot'
import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { databasePointerLost } from '@/modules/system-operations/domain/epochSwitch/upgradeFloor'
import { inspectPortableDatabaseBackup } from '@/modules/system-operations/infrastructure/portableDatabaseRestore'
import { restoreOperationsForTest } from './helpers/restoreOperations'
import { withoutFloor } from './helpers/upgradeFloor'
import {
  readGenerationPointerV2,
  writeGenerationPointerV2,
} from '@/platform/persistence/generationPointerV2'
import {
  createLogicalTableChunk,
  decodeLogicalRow,
  encodeLogicalRow,
  type LogicalTableChunk,
} from '@/platform/persistence/logicalDatabaseArtifact'
import {
  exportLogicalDatabaseArtifact,
  type LogicalDatabaseExportSource,
} from '@/platform/persistence/logicalDatabaseExport'
import {
  openVerifiedLogicalDatabaseArtifactSource,
  restoreLogicalDatabaseBackup,
  type LogicalDatabaseRestoreTarget,
  type LogicalTargetTableVerification,
} from '@/platform/persistence/logicalDatabaseRestore'
import { loadPostgresqlMigrationHistory } from '@/platform/persistence/schema/history/logicalHistory'
import type { PostgresqlMigrationHistory } from '@/platform/persistence/postgresqlMigrationSequence'
import { openPostgresqlLogicalSource } from '@/platform/persistence/postgresqlLogicalSource'
import { openPostgresqlLogicalTarget } from '@/platform/persistence/postgresqlLogicalTarget'
import { createPostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import type { LogicalTableContract } from '@/platform/persistence/schemaContract'
import { openSqliteLogicalSource } from '@/platform/persistence/sqliteLogicalSource'
// RFC-716: archives go through the backup publication (staging, read-back, receipt).
import { createPortableBackupArchive } from './helpers/backups'
// RFC-716: production-dead since RFC-715; moved to the test helpers.
import { restorePortableDatabaseBackup } from './helpers/portableDatabaseRestore'
import { resolvePostgresqlTestUrlEnv, resolveTestProviders } from './helpers/eachProvider'

// 与 rfc359-t19h-postgresql-migration-sequence.test.ts 同形（0b7f0057e 的先例）：协议用例
// 每条都要构建/校验整份 logical artifact（beforeAll 的 loadPostgresqlMigrationHistory() 一次
// ~300ms，每条用例再各自重放校验），成本随已提交迁移历史长度增长；这里没有任何一条用例
// 在等外部资源——慢只意味着 runner 忙。
//
// 2026-09-21 实撞：run 35573422375（d7b10f57c，本文件所属代码路径零改动）macOS shard 4/6
// 上 `verifies both whole contracts ... with close` 5342ms 撞 bun 的 5000ms 隐式默认而红；
// 上一 run 35570602824 同一用例同 shard 2839ms 绿（1.9x 是 runner 负载的签名）。姊妹用例
// `inspects original bytes ...` 同跑 5058ms 已在悬崖边。按先例给整份文件一个显式宽预算：
// 断言一条不动、全部照跑，下次追加迁移不会再换一条用例重新撞线。
setDefaultTimeout(60_000)

const roots: string[] = []
const providers = resolveTestProviders(process.env)
const oldOperation = 'dbm_t19h_restore_original'
const oldGeneration = 'dbg_t19h_restore_original'
const restoreOperation = 'dbm_t19h_restore_current'
const restoreGeneration = 'dbg_t19h_restore_current'
const opaqueInputs = ' { "old" : true, "empty": null } '
let history: PostgresqlMigrationHistory
// RFC-749: the doors of a restore refuse a backup from before the floor. What comes behind them is tested here with a backup
// of the very first version, so it goes through doors that take every one.
const everyVersion = withoutFloor(persistenceSchemaBinding.history)

beforeAll(async () => {
  history = await loadPostgresqlMigrationHistory({
    schemaHistory: persistenceSchemaBinding.history,
    headContract: getLogicalSchemaContract(),
  })
})

afterEach(() => {
  for (const path of roots.splice(0).reverse()) rmSync(path, { recursive: true, force: true })
})

function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function fileTree(root: string): Readonly<Record<string, string>> {
  const files: Record<string, string> = {}
  function walk(prefix: string) {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = join(prefix, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) files[path] = digest(join(root, path))
    }
  }
  walk('')
  return files
}

// RFC-715: `running` leaves the backed-up task and its run mid-flight, for the owners' restore normalization.
async function nativeArtifact(
  version: 'root' | 'head' = 'root',
  taskState: 'done' | 'running' = 'done',
) {
  const contract = version === 'root' ? history.versions[0]!.contract : history.head.contract
  const appHome = mkdtempSync(join(tmpdir(), 'rfc359-old-logical-restore-'))
  roots.push(appHome)
  const sourcePath = join(appHome, 'db.sqlite')
  const sqlite = createSqliteBaselineFor(
    {
      head: version === 'root' ? persistenceHistory()[0]! : persistenceHead(),
      metaTables: EPOCH2_META_TABLES,
    },
    { generationId: 'dbg_t19h_sqlite_original' },
  )
  try {
    // RFC-702: Drizzle generates the INSERT list from its bound schema. The original
    // backup must be written using the 0000 table definition, before tasks grew a purpose.
    const original = () => {
      const root = persistenceHistory()[0]!
      const registry = registryFromContract(root.contract.contract)
      // The generated TS types describe the current binary. Limit this historical
      // handle to the task + run fixture fields shared by the original registry.
      const binding = {
        definitions: registry.tables,
        nativeTables: materializeTableSets(registry),
        rowRuleCodes: new Map(),
        history: { ...persistenceSchemaBinding.history, head: () => root, history: () => [root] },
      } as unknown as RuntimeSchemaBinding
      const tables = binding.nativeTables.sqlite
      return bindDatabaseHandle(
        drizzle(sqlite, { schema: tables }),
        tables,
        createSqliteCapabilities(),
        binding,
      )
    }
    const db = version === 'root' ? original() : bindSqliteClient(sqlite)
    await taskFixture(db, {
      id: 't19h-restored-task',
      name: 'restored task',
      workflowId: 'workflow',
      workflowSnapshot: { nodes: [], edges: [] },
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/task',
      baseBranch: 'main',
      branch: 'task',
      status: taskState,
      inputs: opaqueInputs,
      startedAt: 41,
      finishedAt: taskState === 'done' ? 42 : null,
    })
    await nodeRunFixture(db, {
      id: 't19h-old-run',
      taskId: 't19h-restored-task',
      nodeId: 'n',
      status: taskState,
    })
    // Only columns that both versions have.
    sqlite
      .query(
        "INSERT INTO memories (id,scope_type,scope_id,title,body_md,tags,status,source_kind,approved_at,created_at,version) VALUES ('t19h-old-memory','global',NULL,'Kept memory','body','[]','approved','manual',42,41,1)",
      )
      .run()
    sqlite
      .query(
        "INSERT INTO aw_meta_migration_archives (run_id,archive_ref,unit_id,kind,source_table,format,rows,byte_size,bytes) VALUES ('converted-run','code-artifact','unit','retired-table','code_artifacts','raw-chunk@1',1,3,?)",
      )
      .run(Buffer.from('old'))
    writeFileSync(sourcePath, sqlite.serialize())
  } finally {
    sqlite.close()
  }
  const artifactRoot = join(appHome, 'old-logical')
  const source = openSqliteLogicalSource({
    metaTables: persistenceSchemaBinding.history.metaTables,
    path: sourcePath,
    contract,
  })
  try {
    const snapshot = await source.preflight()
    const exported = await exportLogicalDatabaseArtifact({
      metaTables: persistenceSchemaBinding.history.metaTables,
      operationId: oldOperation,
      sourceProvider: 'sqlite',
      sourceGenerationId: 'dbg_t19h_sqlite_original',
      source: {
        provider: 'sqlite',
        assertUnchanged: () => source.assertUnchanged(snapshot),
        readChunk: (table, afterKey, limit) => source.readChunk(table, afterKey, limit),
        readMetadata: () => source.readMetadata!(),
      },
      expectedTableRows: snapshot.tableRows,
      contract,
      artifactRoot,
      now: () => 47,
    })
    const preservedArchive = openVerifiedLogicalDatabaseArtifactSource({
      artifactRoot,
      expectedManifestDigest: exported.envelope.payload.logicalManifestDigest,
      expectedLegacyArchiveFileDigest: exported.envelope.payload.legacyArchiveFileDigest,
      contract,
    })
    return { appHome, sourcePath, artifactRoot, exported, preservedArchive, snapshot, contract }
  } finally {
    await source.close()
  }
}

async function archiveFromPostgresqlSource(
  fixture: Awaited<ReturnType<typeof nativeArtifact>>,
  source: LogicalDatabaseExportSource,
  tableRows: Readonly<Record<string, number>>,
) {
  return await createPortableBackupArchive({
    appHome: fixture.appHome,
    now: 53,
    application: {
      async exportWorkflows() {
        return 0
      },
      async captureWorktrees() {},
    },
    async exportDatabase({ logicalArtifactRoot, operationId }) {
      const receipt = await exportLogicalDatabaseArtifact({
        metaTables: persistenceSchemaBinding.history.metaTables,
        operationId,
        sourceProvider: 'postgresql',
        sourceGenerationId: oldGeneration,
        source,
        expectedTableRows: tableRows,
        contract: fixture.contract,
        artifactRoot: logicalArtifactRoot,
        preservedArchive: fixture.preservedArchive,
        now: () => 53,
      })
      return {
        migration: { lastHash: null, lastCreatedAt: null },
        database: {
          format: 'agent-workflow-logical-database-v1',
          provider: 'postgresql',
          sourceGenerationId: oldGeneration,
          schemaDigest: fixture.contract.digest,
          logicalPath: 'database/logical',
          envelopeFileDigest: receipt.envelopeFileDigest,
          rawSqlitePath: null,
        },
      }
    },
  })
}

async function protocolBackup(taskState: 'done' | 'running' = 'done') {
  const fixture = await nativeArtifact('root', taskState)
  const source = openSqliteLogicalSource({
    metaTables: persistenceSchemaBinding.history.metaTables,
    path: fixture.sourcePath,
    contract: fixture.contract,
  })
  try {
    const snapshot = await source.preflight()
    const tableRows = Object.fromEntries(
      fixture.contract.tables
        .filter((table) => table.disposition !== 'ARCHIVE_THEN_OMIT')
        .map((table) => [table.id, snapshot.tableRows[table.id]!]),
    )
    // This is a controlled logical-export protocol, never a claimed PG source.
    const backup = await archiveFromPostgresqlSource(
      fixture,
      {
        provider: 'postgresql',
        assertUnchanged: () => source.assertUnchanged(snapshot),
        readChunk: (table, afterKey, limit) => source.readChunk(table, afterKey, limit),
        readMetadata: () => source.readMetadata!(),
      },
      tableRows,
    )
    return { ...fixture, backup }
  } finally {
    await source.close()
  }
}

function protocolTarget(failCopy?: Error) {
  const calls: string[] = []
  const chunks: Array<{ table: LogicalTableContract; chunk: LogicalTableChunk }> = []
  const metadata: EpochMetadataSnapshot[] = []
  const census: LogicalTargetTableVerification[] = []
  const target: LogicalDatabaseRestoreTarget = {
    provider: 'postgresql',
    operationId: restoreOperation,
    async prepare() {
      calls.push('prepare')
    },
    async copyChunk(table, chunk) {
      calls.push(`copy:${table.id}`)
      if (failCopy !== undefined) throw failCopy
      chunks.push({ table, chunk })
    },
    async restoreMetadata(snapshot) {
      metadata.push(snapshot)
    },
    async finalizeSchema(_now, expectedTables) {
      calls.push('finalize')
      census.push(...expectedTables)
    },
  }
  return { target, calls, chunks, metadata, census }
}

describe('RFC-359 T19h epoch-2 logical backup restore protocol', () => {
  test('inspects original bytes and restores current chunks while preserving archived metadata', async () => {
    const fixture = await protocolBackup()
    const oldFiles = fileTree(fixture.artifactRoot)
    const backupDigest = digest(fixture.backup.path)
    const inspection = await inspectPortableDatabaseBackup({
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      tarballPath: fixture.backup.path,
      appHome: fixture.appHome,
      restoreOperationId: restoreOperation,
      contract: history.head.contract,
      admitArchive: async () => {},
    })
    expect(inspection.envelope.payload.schemaDigest).toBe(history.versions[0]!.contract.digest)
    expect(inspection.verification.archiveRows).toBe(0)
    const receiver = protocolTarget()
    const result = await restorePortableDatabaseBackup({
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      tarballPath: fixture.backup.path,
      appHome: fixture.appHome,
      restoreOperationId: restoreOperation,
      contract: history.head.contract,
      async openTarget(input) {
        expect(input.contract).toEqual(history.head.contract)
        return {
          target: receiver.target,
          async close() {
            receiver.calls.push('close')
          },
        }
      },
      filesystem: {
        async apply() {
          receiver.calls.push('assets')
        },
      },
      now: () => 59,
    })
    const run = receiver.chunks.find((item) => item.table.id === 'node_runs')!
    expect(run.table.columns.some((column) => column.name === 'seq')).toBe(true)
    expect(decodeLogicalRow(run.table, run.chunk.payload.rows[0]!).seq).toBe(1)
    expect(decodeLogicalRow(run.table, run.chunk.payload.rows[0]!).id).toBe('t19h-old-run')
    const task = receiver.chunks.find((item) => item.table.id === 'tasks')!
    const oldTask = history.versions[0]!.contract.tables.find((table) => table.id === 'tasks')!
    const original = fixture.preservedArchive.readChunk(oldTask, 0)
    const currentTask = history.head.contract.tables.find((table) => table.id === 'tasks')!
    expect(currentTask.columns.slice(-2).map((c) => c.name)).toEqual([
      'execution_purpose',
      'relaunch_source_task_id',
    ])
    expect(task.table).toEqual({ ...currentTask, columns: oldTask.columns })
    expect(task.chunk.payload.schemaDigest).toBe(history.head.contract.digest)
    expect(task.chunk.payload.operationId).toBe(restoreOperation)
    expect(task.chunk.payload.rows).toEqual(original.payload.rows)
    const memory = receiver.chunks.find((item) => item.table.id === 'memories')!
    const oldMemory = history.versions[0]!.contract.tables.find((table) => table.id === 'memories')!
    const currentMemory = history.head.contract.tables.find((table) => table.id === 'memories')!
    expect(currentMemory.columns.slice(oldMemory.columns.length).map((c) => c.name)).toEqual([
      'reference_memory_id',
    ])
    expect(memory.table).toEqual({ ...currentMemory, columns: oldMemory.columns })
    expect(memory.chunk.payload.rows).toEqual(
      fixture.preservedArchive.readChunk(oldMemory, 0).payload.rows,
    )
    expect(decodeLogicalRow(memory.table, memory.chunk.payload.rows[0]!).id).toBe('t19h-old-memory')
    const definition = receiver.chunks.find((item) => item.table.id === 'task_definitions')!
    expect(decodeLogicalRow(definition.table, definition.chunk.payload.rows[0]!).inputs).toBe(
      opaqueInputs,
    )
    expect(receiver.metadata).toHaveLength(1)
    expect(
      receiver.metadata[0]!.payload.tables.find((table) => table.name === 'migration_archives')!
        .rows[0]!.bytes,
    ).toEqual({ type: 'bytes', base64: Buffer.from('old').toString('base64') })
    expect(task.chunk.digest).not.toBe(original.digest)
    expect(receiver.chunks.some((item) => item.table.disposition === 'ARCHIVE_THEN_OMIT')).toBe(
      false,
    )
    // RFC-401: the tables the later history versions add have no source rows; the target census
    // still lists each of them, empty, and no chunk is copied for them.
    const added = history.head.contract.tables
      .filter((table) => !history.versions[0]!.contract.tables.some((old) => old.id === table.id))
      .map((table) => table.id)
    expect(added.length).toBeGreaterThan(0)
    expect(receiver.chunks.some((item) => added.includes(item.table.id))).toBe(false)
    expect(
      receiver.census.filter((entry) => added.includes(entry.table)).map((entry) => entry.rowCount),
    ).toEqual(added.map(() => 0))
    expect(receiver.census.map((entry) => entry.table)).toEqual(
      history.head.contract.tables.map((table) => table.id),
    )
    expect(receiver.calls.slice(-3)).toEqual(['finalize', 'assets', 'close'])
    expect(result.receipt).toMatchObject({
      schemaDigest: history.head.contract.digest,
      archiveRowsPreserved: 0,
      completedAt: 59,
    })
    expect(result.manifest.database.schemaDigest).toBe(history.versions[0]!.contract.digest)
    expect(fileTree(fixture.artifactRoot)).toEqual(oldFiles)
    expect(digest(fixture.backup.path)).toBe(backupDigest)
  })

  test('verifies both whole contracts before prepare and propagates the original copy failure with close', async () => {
    const fixture = await protocolBackup()
    const receiver = protocolTarget()
    const changedSource = {
      ...history.versions[0]!.contract,
      tables: history.versions[0]!.contract.tables.map((table) =>
        table.id === 'task_definitions'
          ? { ...table, rationale: `${table.rationale} changed` }
          : table,
      ),
    }
    await expect(
      restoreLogicalDatabaseBackup({
        schemaHistory: persistenceSchemaBinding.history,
        headContract: getLogicalSchemaContract(),
        artifactRoot: fixture.artifactRoot,
        expectedEnvelopeFileDigest: fixture.exported.envelopeFileDigest,
        restoreOperationId: restoreOperation,
        contract: changedSource,
        targetContract: history.head.contract,
        target: receiver.target,
      }),
    ).rejects.toMatchObject({ code: 'logical-restore-artifact-corrupt' })
    expect(receiver.calls).toEqual([])
    const changedTarget = {
      ...history.head.contract,
      tables: history.head.contract.tables.map((table) =>
        table.id === 'tasks' ? { ...table, rationale: `${table.rationale} changed` } : table,
      ),
    }
    await expect(
      restoreLogicalDatabaseBackup({
        schemaHistory: persistenceSchemaBinding.history,
        headContract: getLogicalSchemaContract(),
        artifactRoot: fixture.artifactRoot,
        expectedEnvelopeFileDigest: fixture.exported.envelopeFileDigest,
        restoreOperationId: restoreOperation,
        contract: history.versions[0]!.contract,
        targetContract: changedTarget,
        target: receiver.target,
      }),
    ).rejects.toMatchObject({ code: 'logical-restore-artifact-corrupt' })
    expect(receiver.calls).toEqual([])
    const failure = new Error('controlled restore copy failed')
    const failed = protocolTarget(failure)
    await expect(
      restorePortableDatabaseBackup({
        schemaHistory: persistenceSchemaBinding.history,
        headContract: getLogicalSchemaContract(),
        tarballPath: fixture.backup.path,
        appHome: fixture.appHome,
        restoreOperationId: restoreOperation,
        contract: history.head.contract,
        async openTarget() {
          return {
            target: failed.target,
            async close() {
              failed.calls.push('close')
            },
          }
        },
        filesystem: {
          async apply() {
            failed.calls.push('assets')
          },
        },
      }),
    ).rejects.toBe(failure)
    expect(failed.calls[0]).toBe('prepare')
    expect(failed.calls.at(-1)).toBe('close')
    expect(failed.calls).not.toContain('assets')
    expect(failed.calls).not.toContain('finalize')
  })

  test('rejects an unsupported current contract before opening the target', async () => {
    const fixture = await protocolBackup()
    let opened = false
    await expect(
      restorePortableDatabaseBackup({
        schemaHistory: persistenceSchemaBinding.history,
        headContract: getLogicalSchemaContract(),
        tarballPath: fixture.backup.path,
        appHome: fixture.appHome,
        restoreOperationId: restoreOperation,
        contract: { ...history.head.contract, digest: `sha256:${'4'.repeat(64)}` },
        async openTarget() {
          opened = true
          return { target: protocolTarget().target, async close() {} }
        },
        filesystem: { async apply() {} },
      }),
    ).rejects.toMatchObject({ code: 'portable-restore-schema' })
    expect(opened).toBe(false)
  })
})

const postgresqlDatabase = (urlEnv: string) =>
  ({
    provider: 'postgresql',
    urlEnv,
    poolMax: 4,
    connectTimeoutMs: 10_000,
    statementTimeoutMs: 60_000,
    idleTimeoutMs: 30_000,
  }) as const

/** RFC-715: a home whose pointer names `generationId` in the configured PostgreSQL database (or a new home). */
function restoreHome(urlEnv: string, generationId?: string): string {
  const appHome = mkdtempSync(join(tmpdir(), 'rfc715-t19h-restore-home-'))
  roots.push(appHome)
  if (generationId !== undefined) {
    const head = persistenceSchemaBinding.history.head()
    writeGenerationPointerV2({
      pointerPath: join(appHome, 'database-generation.json'),
      payload: {
        version: 2,
        schemaEpoch: 2,
        generationId,
        provider: 'postgresql',
        role: 'installed',
        database: { kind: 'postgresql-target', profileRef: `env:${urlEnv}` },
        contractDigest: head.contract.contract.digest,
        planDigest: head.postgresql.digest,
        operationId: null,
        manifestDigest: null,
        activatedAt: 1,
        previous: null,
      },
    })
  }
  return appHome
}

/** RFC-715: a cold restore of `artifactPath` into the configured (emptied) PostgreSQL database. */
async function restoreThroughOperation(
  urlEnv: string,
  artifactPath: string,
  given: { readonly appHome?: string; readonly schemaHistory?: typeof everyVersion } = {},
) {
  const outcome = await restoreOperationsForTest({
    appHome: given.appHome ?? restoreHome(urlEnv),
    databaseConfig: postgresqlDatabase(urlEnv),
    schemaHistory: given.schemaHistory,
  }).request({
    artifactPath,
    mode: 'cold',
    options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
  })
  expect(outcome.kind).toBe('completed')
  expect(outcome.operation.payload.status).toBe('verified')
  return outcome.operation.payload
}

describe('RFC-359 T19h selected provider restore mechanisms', () => {
  if (providers.includes('sqlite')) {
    test('the native SQLite head supplies unchanged definition bytes and archived evidence', async () => {
      const fixture = await nativeArtifact('head')
      const task = fixture.contract.tables.find((table) => table.id === 'task_definitions')!
      const chunk = fixture.preservedArchive.readChunk(task, 0)
      expect(decodeLogicalRow(task, chunk.payload.rows[0]!).inputs).toBe(opaqueInputs)
      expect(fixture.snapshot.tableRows.tasks).toBe(1)
      const source = openSqliteLogicalSource({
        metaTables: persistenceSchemaBinding.history.metaTables,
        path: fixture.sourcePath,
        contract: fixture.contract,
      })
      try {
        const metadata = await source.readMetadata!()
        expect(
          metadata.payload.tables.find((table) => table.name === 'migration_archives')!.rows[0]!
            .bytes,
        ).toEqual({ type: 'bytes', base64: Buffer.from('old').toString('base64') })
      } finally {
        await source.close()
      }
      expect(encodeLogicalRow(task, decodeLogicalRow(task, chunk.payload.rows[0]!))).toEqual(
        chunk.payload.rows[0]!,
      )
    })
  }

  if (providers.includes('postgresql')) {
    test('a real native PostgreSQL backup restores into the live head and activates its current generation', async () => {
      const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
      if (urlEnv === undefined)
        throw new Error('selected PostgreSQL restore requires the real harness PostgreSQL URL')
      const fixture = await nativeArtifact('head')
      const originalFiles = fileTree(fixture.artifactRoot)
      const runtime = createPostgresqlDatabaseRuntime({
        config: {
          provider: 'postgresql',
          urlEnv,
          poolMax: 4,
          connectTimeoutMs: 10_000,
          statementTimeoutMs: 60_000,
          idleTimeoutMs: 30_000,
        },
        generationId: restoreGeneration,
      })
      const pool = runtime.providerPool()
      try {
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        const originalTarget = await openPostgresqlLogicalTarget({
          schemaHistory: persistenceSchemaBinding.history,
          headContract: getLogicalSchemaContract(),
          runtime,
          operationId: oldOperation,
          sourceGenerationId: oldGeneration,
          contract: history.head.contract,
          plan: history.head.plan,
        })
        try {
          await restoreLogicalDatabaseBackup({
            schemaHistory: persistenceSchemaBinding.history,
            headContract: getLogicalSchemaContract(),
            artifactRoot: fixture.artifactRoot,
            expectedEnvelopeFileDigest: fixture.exported.envelopeFileDigest,
            restoreOperationId: oldOperation,
            contract: history.head.contract,
            target: originalTarget,
          })
          await originalTarget.prepareGeneration({
            generationId: oldGeneration,
            sourceGenerationId: oldGeneration,
          })
          await originalTarget.activateGeneration(oldGeneration, 61)
          await originalTarget.assertReady(oldGeneration)
          await originalTarget.markFinalized(61)
        } finally {
          await originalTarget.close()
        }
        const oldRows = await pool.unsafe('SELECT * FROM agent_workflow.tasks ORDER BY id')
        const source = await openPostgresqlLogicalSource({
          schemaHistory: persistenceSchemaBinding.history,
          runtime,
          generationId: oldGeneration,
          contract: history.head.contract,
        })
        let backup: Awaited<ReturnType<typeof archiveFromPostgresqlSource>>
        try {
          const snapshot = await source.preflight()
          backup = await archiveFromPostgresqlSource(
            fixture,
            {
              provider: 'postgresql',
              assertUnchanged: () => source.assertUnchanged(snapshot),
              readChunk: (table, afterKey, limit) => source.readChunk(table, afterKey, limit),
              readMetadata: () => source.readMetadata!(),
            },
            snapshot.tableRows,
          )
        } finally {
          await source.close()
        }
        const backupDigest = digest(backup.path)
        await pool.unsafe('DROP SCHEMA agent_workflow CASCADE')
        await pool.unsafe('DROP SCHEMA agent_workflow_meta CASCADE')
        // The installation restores its own backup: its pointer names the generation the backup was taken from
        // (research M9 — the restored metadata holds that id as retired; activation must use a new one).
        const home = restoreHome(urlEnv, oldGeneration)
        const restored = await restoreThroughOperation(urlEnv, backup.path, { appHome: home })
        expect(restored.generationId).not.toBe(oldGeneration)
        const pointer = readGenerationPointerV2(join(home, 'database-generation.json'))
        expect(pointer.payload).toMatchObject({
          generationId: restored.generationId,
          provider: 'postgresql',
          role: 'installed',
          operationId: restored.operationId,
          previous: { generationId: oldGeneration },
        })
        expect(await pool.unsafe('SELECT * FROM agent_workflow.tasks ORDER BY id')).toEqual(oldRows)
        // Native PostgreSQL returns BIGINT as text.
        const numericSeq = (rows: readonly Record<string, unknown>[]) =>
          rows.map((row): Record<string, unknown> => ({ ...row, seq: Number(row.seq) }))
        expect(
          numericSeq(await pool.unsafe('SELECT id, seq FROM agent_workflow.node_runs')),
        ).toEqual([{ id: 't19h-old-run', seq: 1 }])
        expect(
          numericSeq(
            await pool.unsafe(
              'SELECT node_run_id, seq FROM agent_workflow.node_run_seq_allocations',
            ),
          ),
        ).toEqual([{ node_run_id: 't19h-old-run', seq: 1 }])
        const archived = await pool.unsafe(
          'SELECT bytes FROM agent_workflow_meta.migration_archives',
        )
        expect(archived).toHaveLength(1)
        expect(Buffer.from(archived[0]!.bytes as Uint8Array)).toEqual(Buffer.from('old'))
        for (const table of [
          'sc_repository_sources',
          'sc_repository_snapshots',
          'sc_preparation_operations',
          'task_workspace_preparations',
        ]) {
          expect(await pool.unsafe(`SELECT * FROM agent_workflow."${table}"`)).toEqual([])
        }
        // The backup's contract is the head: nothing was bridged; its own generation became retired lineage.
        expect(restored.staged).toMatchObject({
          direction: 'same',
          sourceGenerationId: oldGeneration,
        })
        expect(
          await pool.unsafe(
            'SELECT state FROM agent_workflow_meta.generations WHERE generation_id = $1',
            [oldGeneration],
          ),
        ).toEqual([{ state: 'retired' }])
        expect(
          await pool.unsafe('SELECT kind FROM agent_workflow.recovery_events WHERE id = $1', [
            `rst_${restored.operationId.slice('dbm_restore_'.length)}`,
          ]),
        ).toEqual([{ kind: 'restore' }])
        expect(
          await pool.unsafe(
            'SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname IN ($2, $3) ORDER BY indexname',
            [
              'agent_workflow',
              'task_repository_mounts_cached_repo_task',
              'idx_tasks_overview_counts',
            ],
          ),
        ).toEqual([
          { indexname: 'idx_tasks_overview_counts' },
          { indexname: 'task_repository_mounts_cached_repo_task' },
        ])
        expect(
          await pool.unsafe(
            'SELECT state, contract_digest FROM agent_workflow_meta.generations WHERE generation_id = $1',
            [restored.generationId],
          ),
        ).toEqual([
          { state: 'active', contract_digest: persistenceHead().contract.contract.digest },
        ])
        const taskTable = history.head.contract.tables.find((table) => table.id === 'tasks')!
        const oldTaskTable = fixture.contract.tables.find((table) => table.id === 'tasks')!
        const expectedChunk = createLogicalTableChunk({
          operationId: restored.operationId,
          contract: history.head.contract,
          table: taskTable,
          chunkIndex: 0,
          rows: fixture.preservedArchive
            .readChunk(oldTaskTable, 0)
            .payload.rows.map((row) =>
              encodeLogicalRow(taskTable, decodeLogicalRow(oldTaskTable, row)),
            ),
        })
        expect(
          await pool.unsafe(
            "SELECT receipt_digest AS chunk_digest FROM agent_workflow_meta.migration_units WHERE run_id = $1 AND unit_json::jsonb->>'table' = $2 AND rule_id='epoch2/logical-copy'",
            [restored.operationId, 'tasks'],
          ),
        ).toEqual([{ chunk_digest: expectedChunk.digest }])
        expect(fileTree(fixture.artifactRoot)).toEqual(originalFiles)
        expect(digest(backup.path)).toBe(backupDigest)
      } finally {
        try {
          await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
          await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        } finally {
          await runtime.close()
        }
      }
    }, 120_000)

    test('an older epoch-2 backup restores into the real PostgreSQL head with the added tables empty', async () => {
      const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
      if (urlEnv === undefined)
        throw new Error('selected PostgreSQL restore requires the real harness PostgreSQL URL')
      const fixture = await protocolBackup()
      const added = history.head.contract.tables
        .filter((table) => !history.versions[0]!.contract.tables.some((old) => old.id === table.id))
        .map((table) => table.id)
      expect(added.length).toBeGreaterThan(0)
      const runtime = createPostgresqlDatabaseRuntime({
        config: {
          provider: 'postgresql',
          urlEnv,
          poolMax: 4,
          connectTimeoutMs: 10_000,
          statementTimeoutMs: 60_000,
          idleTimeoutMs: 30_000,
        },
        generationId: restoreGeneration,
      })
      const pool = runtime.providerPool()
      try {
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        const restored = await restoreThroughOperation(urlEnv, fixture.backup.path, {
          schemaHistory: everyVersion,
        })
        // The backup's contract is the older root: the restore bridged it forward into the head.
        expect(restored.staged?.direction).toBe('forward')
        expect(
          (await pool.unsafe('SELECT task_id, inputs FROM agent_workflow.task_definitions')).map(
            (row: Record<string, unknown>) => [row.task_id, row.inputs],
          ),
        ).toEqual([['t19h-restored-task', opaqueInputs]])
        expect(
          await pool.unsafe(
            'SELECT id, execution_purpose, relaunch_source_task_id FROM agent_workflow.tasks',
          ),
        ).toEqual([
          {
            id: 't19h-restored-task',
            execution_purpose: 'production',
            relaunch_source_task_id: null,
          },
        ])
        expect(
          await pool.unsafe(
            'SELECT id, title, status, reference_memory_id FROM agent_workflow.memories',
          ),
        ).toEqual([
          {
            id: 't19h-old-memory',
            title: 'Kept memory',
            status: 'approved',
            reference_memory_id: null,
          },
        ])
        for (const table of added)
          expect(
            await pool.unsafe(`SELECT count(*)::int AS n FROM agent_workflow."${table}"`),
          ).toEqual([{ n: 0 }])
        expect(
          await pool.unsafe(
            'SELECT state, contract_digest FROM agent_workflow_meta.generations WHERE generation_id = $1',
            [restored.generationId],
          ),
        ).toEqual([
          { state: 'active', contract_digest: persistenceHead().contract.contract.digest },
        ])
      } finally {
        try {
          await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
          await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        } finally {
          await runtime.close()
        }
      }
    }, 120_000)

    // RFC-715 (research M8, M16): a staged PostgreSQL restore used to be applied after the boot had installed a fresh
    // schema into the empty target, so it was always refused. Now the boot's restore step applies it before the
    // database is prepared; a target that is not empty (another operation's copy) refuses the staging itself.
    test('RFC-715 a staged restore into the emptied database is applied by the boot step; a non-empty target refuses staging', async () => {
      const urlEnv = resolvePostgresqlTestUrlEnv(process.env)
      if (urlEnv === undefined)
        throw new Error('selected PostgreSQL restore requires the real harness PostgreSQL URL')
      // The backed-up task was running: the owners' normalization runs for a PostgreSQL restore too (design §0.7).
      const fixture = await protocolBackup('running')
      const runtime = createPostgresqlDatabaseRuntime({
        config: postgresqlDatabase(urlEnv),
        generationId: restoreGeneration,
      })
      const pool = runtime.providerPool()
      try {
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
        await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        const home = restoreHome(urlEnv)
        const operations = restoreOperationsForTest({
          appHome: home,
          databaseConfig: postgresqlDatabase(urlEnv),
          schemaHistory: everyVersion,
        })
        const staged = await operations.request({
          artifactPath: fixture.backup.path,
          mode: 'staged',
          options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
        })
        expect(staged.kind).toBe('accepted')
        // Accepted only: nothing was written to the target yet.
        expect(
          await pool.unsafe(
            "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema IN ('agent_workflow','agent_workflow_meta')",
          ),
        ).toEqual([{ n: 0 }])

        expect(await operations.applyDue()).toBe('applied')
        const applied = (await operations.status()).operation!.payload
        expect(applied).toMatchObject({
          operationId: staged.operation.payload.operationId,
          mode: 'staged',
          status: 'verified',
          result: { cleaned: true },
        })
        expect(
          await pool.unsafe(
            "SELECT generation_id FROM agent_workflow_meta.generations WHERE state = 'active'",
          ),
        ).toEqual([{ generation_id: applied.generationId }])
        expect(
          (await pool.unsafe('SELECT id FROM agent_workflow.tasks')).map(
            (row: Record<string, unknown>) => row.id,
          ),
        ).toEqual(['t19h-restored-task'])
        expect(
          await pool.unsafe(
            'SELECT status, auto_recovery_suspended AS suspended FROM agent_workflow.tasks',
          ),
        ).toEqual([{ status: 'interrupted', suspended: true }])
        expect(await pool.unsafe('SELECT status FROM agent_workflow.node_runs')).toEqual([
          { status: 'interrupted' },
        ])
        expect(
          readGenerationPointerV2(join(home, 'database-generation.json')).payload,
        ).toMatchObject({
          generationId: applied.generationId,
          operationId: applied.operationId,
          previous: null,
        })
        // The next boot has nothing due (the verified restore is never applied again — research M18).
        expect(await operations.applyDue()).toBe('none')

        // Another home staging another backup into the now non-empty target is refused at the door.
        const other = await nativeArtifact('head')
        const otherBackup = await (async () => {
          const source = openSqliteLogicalSource({
            metaTables: persistenceSchemaBinding.history.metaTables,
            path: other.sourcePath,
            contract: other.contract,
          })
          try {
            const snapshot = await source.preflight()
            return await archiveFromPostgresqlSource(
              other,
              {
                provider: 'postgresql',
                assertUnchanged: () => source.assertUnchanged(snapshot),
                readChunk: (table, afterKey, limit) => source.readChunk(table, afterKey, limit),
                readMetadata: () => source.readMetadata!(),
              },
              snapshot.tableRows,
            )
          } finally {
            await source.close()
          }
        })()
        const refusedIn = async (appHome: string): Promise<unknown> => {
          const others = restoreOperationsForTest({
            appHome,
            databaseConfig: postgresqlDatabase(urlEnv),
          })
          const refusal = await others
            .request({
              artifactPath: otherBackup.path,
              mode: 'staged',
              options: { noSafetyBackup: false, noMigrate: false, skipIntegrityCheck: false },
            })
            .catch((error: unknown) => error)
          expect((await others.status()).operation).toBeNull()
          return refusal
        }
        expect(await refusedIn(restoreHome(urlEnv, 'dbg_t19h_other_home'))).toMatchObject({
          code: 'postgresql-restore-target-not-empty',
          category: 'conflict',
          message: expect.stringContaining('switch the profile to an empty target'),
        })
        const unnamed = restoreHome(urlEnv)
        expect(await refusedIn(unnamed)).toMatchObject({
          code: 'source-version-unsupported',
          message: databasePointerLost(unnamed, 'postgresql'),
        })
      } finally {
        try {
          await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow CASCADE')
          await pool.unsafe('DROP SCHEMA IF EXISTS agent_workflow_meta CASCADE')
        } finally {
          await runtime.close()
        }
      }
    }, 120_000)
  }
})
