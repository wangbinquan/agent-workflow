// RFC-349 T6 — V2 logical backups restore across providers only after the
// outer manifest, trusted envelope, table chunks, archive and schema all agree.
// RFC-715: the PostgreSQL provider-restore wrapper (`postgresqlProviderRestore.ts`) is gone; its open / close and
// asset-failure cases now run against `restorePortableDatabaseBackup`'s target factory directly, and the restore
// operation's own path — replay an archive it already extracted, leaving activation, config and skills to later
// journaled steps — is locked through `replayExtractedPortableDatabaseBackup`.

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readExtractedPortableDatabaseBackup,
  replayExtractedPortableDatabaseBackup,
  type PortableDatabaseRestoreError,
} from '@/modules/system-operations/infrastructure/portableDatabaseRestore'
import {
  createLegacyArchiveManifest,
  createLogicalArtifactManifest,
  createLogicalTableChunk,
  createLogicalTableChunkSummary,
  encodeLogicalRow,
  type CanonicalLogicalRow,
} from '@/platform/persistence/logicalDatabaseArtifact'
import {
  writeDurableLogicalArtifact,
  writeLogicalArtifactManifest,
  writeLogicalTableChunk,
} from '@/platform/persistence/logicalArtifactFiles'
import { exportLogicalDatabaseArtifact } from '@/platform/persistence/logicalDatabaseExport'
import {
  openVerifiedLogicalDatabaseArtifactSource,
  type LogicalDatabaseRestoreTarget,
} from '@/platform/persistence/logicalDatabaseRestore'
import type { PostgresqlLogicalTarget } from '@/platform/persistence/postgresqlLogicalTarget'
import type {
  LogicalColumnContract,
  LogicalSchemaContract,
  LogicalTableContract,
} from '@/platform/persistence/schemaContract'
import { writeManifest } from '@/platform/persistence/sqlite/systemBackupManifest'
// RFC-716: archives go through the backup publication (staging, read-back, receipt).
import { createPortableBackupArchive } from './helpers/backups'
// RFC-716: production-dead since RFC-715; moved to the test helpers.
import { restorePortableDatabaseBackup } from './helpers/portableDatabaseRestore'
import { extractTarGz, tarGz } from '@/platform/persistence/archive'
import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { createSqliteBaseline } from './helpers/persistenceBaseline'
import { captureEpochMetadata } from '@/platform/persistence/schema/history/metadataSnapshot'
import { sqliteHistoryConnection } from '@/platform/persistence/schema/history/connection'

const roots: string[] = []
const SCHEMA_DIGEST = `sha256:${'c'.repeat(64)}`

function column(name: string): LogicalColumnContract {
  return {
    name,
    logicalCodec: 'text-identity',
    nullable: false,
    primary: name === 'id',
    hasDefault: false,
    defaultKind: 'none',
    defaultValue: null,
    providerDefault: { sqlite: null, postgresql: null },
    identity: false,
    uniqueName: null,
    enumValues: [],
    providerType: { sqlite: 'text', postgresql: 'text' },
  }
}

function table(id: string, disposition: LogicalTableContract['disposition']): LogicalTableContract {
  return {
    id,
    schemaSymbol: id,
    ownerContext: 'system-operations',
    disposition,
    sourceTable: id,
    providerTables:
      disposition === 'ARCHIVE_THEN_OMIT' ? { sqlite: id } : { sqlite: id, postgresql: id },
    migrationKey: ['id'],
    columns: [column('id'), column('value')],
    primaryKey: ['id'],
    unique: [],
    foreignKeys: [],
    checks: [],
    indexes: [],
    retention: { class: 'owner-managed-business', owner: 'system-operations', rule: 'fixture' },
    consumers: {
      productionReader: 'owner-required',
      productionWriter: 'owner-required-or-immutable',
      backgroundRecoveryDiagnostic: 'owner-reviewed',
      evidence: 'fixture',
    },
    rationale: 'fixture',
  }
}

const ACTIVE = table('active_rows', 'KEEP')
const ARCHIVE = table('code_artifacts', 'ARCHIVE_THEN_OMIT')
const CONTRACT: LogicalSchemaContract & { schemaEpoch: 2 } = {
  schemaEpoch: 2,
  contractVersion: 2,
  sourceProjection: 'sqlite',
  sourceTableCount: 2,
  activeTableCount: 1,
  archiveOnlyTableCount: 1,
  tables: [ACTIVE, ARCHIVE],
  digest: SCHEMA_DIGEST,
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(prefix: string): string {
  const value = mkdtempSync(join(tmpdir(), prefix))
  roots.push(value)
  return value
}

function preservedArchive() {
  const artifactRoot = tempRoot('rfc349-restore-preserved-')
  const operationId = 'dbm_preserved_restore_01'
  const archiveChunk = createLogicalTableChunk({
    operationId,
    contract: CONTRACT,
    table: ARCHIVE,
    chunkIndex: 0,
    rows: [encodeLogicalRow(ARCHIVE, { id: 'legacy-1', value: 'history' })],
  })
  writeLogicalTableChunk(artifactRoot, archiveChunk)
  const activeEntry = createLogicalTableChunkSummary(ACTIVE).finish()
  const archive = createLogicalTableChunkSummary(ARCHIVE)
  archive.add(archiveChunk)
  const archiveEntry = archive.finish()
  const manifest = createLogicalArtifactManifest({
    operationId,
    sourceProvider: 'sqlite',
    sourceGenerationId: 'dbg_original_sqlite_01',
    contract: CONTRACT,
    createdAt: 1,
    tables: [activeEntry, archiveEntry],
  })
  writeLogicalArtifactManifest(artifactRoot, manifest)
  const archiveDigest = writeDurableLogicalArtifact(
    join(artifactRoot, 'legacy-archive', 'manifest.json'),
    createLegacyArchiveManifest({
      operationId,
      schemaDigest: CONTRACT.digest,
      tables: [archiveEntry],
    }),
  )
  return openVerifiedLogicalDatabaseArtifactSource({
    artifactRoot,
    expectedManifestDigest: manifest.digest,
    expectedLegacyArchiveFileDigest: archiveDigest,
    contract: CONTRACT,
  })
}

async function postgresqlBackup(): Promise<{ readonly appHome: string; readonly path: string }> {
  const appHome = tempRoot('rfc349-restore-backup-')
  writeFileSync(join(appHome, 'config.json'), '{"from":"backup"}')
  const activeRows = [encodeLogicalRow(ACTIVE, { id: 'active-1', value: 'portable' })]
  const metadataDb = createSqliteBaseline()
  let metadata
  try {
    metadataDb
      .query(
        "INSERT INTO aw_meta_migration_archives (run_id,archive_ref,unit_id,kind,source_table,format,rows,byte_size,bytes) VALUES ('old-run','history','unit','retired-table','code_artifacts','raw-chunk@1',1,3,?)",
      )
      .run(Buffer.from('old'))
    metadata = await captureEpochMetadata(
      sqliteHistoryConnection(metadataDb),
      persistenceSchemaBinding.history.metaTables,
    )
  } finally {
    metadataDb.close()
  }
  const result = await createPortableBackupArchive({
    appHome,
    now: 7,
    application: {
      async exportWorkflows(destination) {
        writeFileSync(join(destination, 'workflow.yaml'), 'name: restored')
        return 1
      },
      async captureWorktrees() {},
    },
    async exportDatabase({ logicalArtifactRoot, operationId }) {
      const receipt = await exportLogicalDatabaseArtifact({
        metaTables: persistenceSchemaBinding.history.metaTables,
        operationId,
        sourceProvider: 'postgresql',
        sourceGenerationId: 'dbg_postgresql_source_01',
        source: {
          provider: 'postgresql',
          async assertUnchanged() {},
          async readMetadata() {
            return metadata
          },
          async readChunk(table, afterKey) {
            expect(table.id).toBe(ACTIVE.id)
            return afterKey === null ? activeRows : []
          },
        },
        expectedTableRows: { [ACTIVE.id]: 1 },
        contract: CONTRACT,
        artifactRoot: logicalArtifactRoot,
        preservedArchive: preservedArchive(),
        now: () => 7,
      })
      return {
        migration: { lastHash: null, lastCreatedAt: null },
        database: {
          format: 'agent-workflow-logical-database-v1',
          provider: 'postgresql',
          sourceGenerationId: 'dbg_postgresql_source_01',
          schemaDigest: CONTRACT.digest,
          logicalPath: 'database/logical',
          envelopeFileDigest: receipt.envelopeFileDigest,
          rawSqlitePath: null,
        },
      }
    },
  })
  return { appHome, path: result.path }
}

function target(
  provider: 'sqlite' | 'postgresql',
  operationId: string,
  calls: string[],
  rows: CanonicalLogicalRow[],
): LogicalDatabaseRestoreTarget {
  return {
    provider,
    operationId,
    async prepare() {
      calls.push('prepare')
    },
    async copyChunk(table, chunk) {
      calls.push(`copy:${table.id}:${chunk.payload.chunkIndex}`)
      rows.push(...chunk.payload.rows)
    },
    async restoreMetadata(snapshot) {
      calls.push('metadata')
      expect(
        snapshot.payload.tables.find((table) => table.name === 'migration_archives')!.rows[0]!
          .bytes,
      ).toEqual({ type: 'bytes', base64: Buffer.from('old').toString('base64') })
    },
    async finalizeSchema() {
      calls.push('finalize')
    },
  }
}

function postgresqlTarget(
  operationId: string,
  calls: string[],
  restoredRows: CanonicalLogicalRow[],
): PostgresqlLogicalTarget {
  return {
    ...target('postgresql', operationId, calls, restoredRows),
    provider: 'postgresql',
    async prepareGeneration() {},
    async activateGeneration() {},
    async assertReady() {},
    async firstLiveWriteAt() {
      return null
    },
    async retireGenerationIfUnwritten() {
      return true
    },
    async markFinalized() {},
    async close() {
      calls.push('close')
    },
  }
}

describe('RFC-349 portable database restore', () => {
  test('restores a PostgreSQL backup into an inactive SQLite target and then applies assets', async () => {
    const backup = await postgresqlBackup()
    const calls: string[] = []
    const rows: CanonicalLogicalRow[] = []
    const operationId = 'dbm_restore_sqlite_01'
    const result = await restorePortableDatabaseBackup({
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      tarballPath: backup.path,
      appHome: backup.appHome,
      restoreOperationId: operationId,
      contract: CONTRACT,
      target: target('sqlite', operationId, calls, rows),
      filesystem: {
        async apply({ stagingDirectory, manifest }) {
          calls.push('assets')
          expect(manifest.database.provider).toBe('postgresql')
          expect(readFileSync(join(stagingDirectory, 'config.json'), 'utf8')).toContain('backup')
          expect(existsSync(join(stagingDirectory, 'workflows', 'workflow.yaml'))).toBe(true)
        },
      },
      now: () => 9,
    })

    expect(calls).toEqual(['prepare', 'copy:active_rows:0', 'metadata', 'finalize', 'assets'])
    expect(rows).toEqual([encodeLogicalRow(ACTIVE, { id: 'active-1', value: 'portable' })])
    expect(result.receipt).toMatchObject({
      sourceProvider: 'postgresql',
      targetProvider: 'sqlite',
      rowsRestored: 1,
      archiveRowsPreserved: 1,
    })
    expect(existsSync(join(backup.appHome, 'backups', `.logical-restore-${operationId}`))).toBe(
      false,
    )
  })

  test('rejects an outer-provider/envelope mismatch before target prepare', async () => {
    const backup = await postgresqlBackup()
    const extracted = tempRoot('rfc349-restore-forged-')
    await extractTarGz(backup.path, extracted)
    writeManifest(extracted, {
      manifestVersion: 2,
      kind: 'manual',
      createdAt: 7,
      appVersion: 'test',
      includesWorktrees: false,
      migration: { lastHash: null, lastCreatedAt: null },
      database: {
        format: 'agent-workflow-logical-database-v1',
        provider: 'sqlite',
        sourceGenerationId: 'dbg_postgresql_source_01',
        schemaDigest: CONTRACT.digest,
        logicalPath: 'database/logical',
        envelopeFileDigest: JSON.parse(readFileSync(join(extracted, 'manifest.json'), 'utf8'))
          .database.envelopeFileDigest as string,
        rawSqlitePath: null,
      },
    })
    const forged = join(backup.appHome, 'forged-provider.tar.gz')
    await tarGz(extracted, forged)
    const calls: string[] = []
    const operationId = 'dbm_restore_reject_01'
    let opened = false

    await expect(
      restorePortableDatabaseBackup({
        schemaHistory: persistenceSchemaBinding.history,
        headContract: getLogicalSchemaContract(),
        tarballPath: forged,
        appHome: backup.appHome,
        restoreOperationId: operationId,
        contract: CONTRACT,
        async openTarget() {
          opened = true
          return {
            target: target('postgresql', operationId, calls, []),
            async close() {},
          }
        },
        filesystem: { async apply() {} },
      }),
    ).rejects.toMatchObject({
      name: 'PortableDatabaseRestoreError',
      code: 'portable-restore-envelope',
    } satisfies Partial<PortableDatabaseRestoreError>)
    expect(opened).toBe(false)
    expect(calls).toEqual([])
  })

  test('opens and closes a PostgreSQL target around verified logical restore', async () => {
    const backup = await postgresqlBackup()
    const calls: string[] = []
    const restoredRows: CanonicalLogicalRow[] = []
    const operationId = 'dbm_restore_postgresql_01'

    const result = await restorePortableDatabaseBackup({
      schemaHistory: persistenceSchemaBinding.history,
      headContract: getLogicalSchemaContract(),
      tarballPath: backup.path,
      appHome: backup.appHome,
      restoreOperationId: operationId,
      contract: CONTRACT,
      filesystem: {
        async apply() {
          calls.push('assets')
        },
      },
      now: () => 11,
      async openTarget(input) {
        calls.push('open')
        expect(input.restoreOperationId).toBe(operationId)
        expect(input.contract).toBe(CONTRACT)
        expect(input.envelope.payload.sourceGenerationId).toBe('dbg_postgresql_source_01')
        const opened = postgresqlTarget(operationId, calls, restoredRows)
        return { target: opened, close: () => opened.close() }
      },
    })

    expect(result.receipt).toMatchObject({
      sourceProvider: 'postgresql',
      targetProvider: 'postgresql',
      rowsRestored: 1,
    })
    expect(restoredRows).toEqual([encodeLogicalRow(ACTIVE, { id: 'active-1', value: 'portable' })])
    expect(calls).toEqual([
      'open',
      'prepare',
      'copy:active_rows:0',
      'metadata',
      'finalize',
      'assets',
      'close',
    ])
  })

  test('releases the PostgreSQL target when filesystem application fails', async () => {
    const backup = await postgresqlBackup()
    const calls: string[] = []
    const operationId = 'dbm_restore_postgresql_failure_01'

    await expect(
      restorePortableDatabaseBackup({
        schemaHistory: persistenceSchemaBinding.history,
        headContract: getLogicalSchemaContract(),
        tarballPath: backup.path,
        appHome: backup.appHome,
        restoreOperationId: operationId,
        contract: CONTRACT,
        filesystem: {
          async apply() {
            calls.push('assets')
            throw new Error('filesystem application failed')
          },
        },
        async openTarget() {
          const opened = postgresqlTarget(operationId, calls, [])
          return { target: opened, close: () => opened.close() }
        },
      }),
    ).rejects.toThrow('filesystem application failed')

    expect(calls).toEqual([
      'prepare',
      'copy:active_rows:0',
      'metadata',
      'finalize',
      'assets',
      'close',
    ])
  })

  // RFC-715: the restore operation extracts the archive once into its own work directory and keeps it (config, skills
  // and captured worktrees are swapped in by later journaled steps, after activation).
  test('RFC-715 replays an already extracted archive into the target without touching any asset', async () => {
    const backup = await postgresqlBackup()
    const extracted = tempRoot('rfc715-extracted-')
    await extractTarGz(backup.path, extracted)
    const calls: string[] = []
    const rows: CanonicalLogicalRow[] = []
    const operationId = 'dbm_restore_extracted_01'

    const read = await readExtractedPortableDatabaseBackup({
      stagingDirectory: extracted,
      headContract: getLogicalSchemaContract(),
      schemaHistory: persistenceSchemaBinding.history,
      contract: CONTRACT,
    })
    expect(read.manifest.database.provider).toBe('postgresql')
    expect(read.envelope.payload.sourceGenerationId).toBe('dbg_postgresql_source_01')
    expect(read.sourceContract.digest).toBe(CONTRACT.digest)

    const receipt = await replayExtractedPortableDatabaseBackup({
      stagingDirectory: extracted,
      headContract: getLogicalSchemaContract(),
      schemaHistory: persistenceSchemaBinding.history,
      contract: CONTRACT,
      restoreOperationId: operationId,
      target: postgresqlTarget(operationId, calls, rows),
      now: () => 13,
    })

    expect(calls).toEqual(['prepare', 'copy:active_rows:0', 'metadata', 'finalize'])
    expect(rows).toEqual([encodeLogicalRow(ACTIVE, { id: 'active-1', value: 'portable' })])
    expect(receipt).toMatchObject({
      operationId,
      sourceProvider: 'postgresql',
      targetProvider: 'postgresql',
      rowsRestored: 1,
      archiveRowsPreserved: 1,
    })
    // The extraction belongs to the operation: replay neither removes it nor writes beside it.
    expect(readFileSync(join(extracted, 'config.json'), 'utf8')).toContain('backup')
    expect(existsSync(join(extracted, 'workflows', 'workflow.yaml'))).toBe(true)
  })

  test('RFC-715 an extracted archive without a V2 manifest is refused before the target is touched', async () => {
    const extracted = tempRoot('rfc715-extracted-invalid-')
    writeFileSync(join(extracted, 'config.json'), '{}')
    const calls: string[] = []
    await expect(
      replayExtractedPortableDatabaseBackup({
        stagingDirectory: extracted,
        headContract: getLogicalSchemaContract(),
        schemaHistory: persistenceSchemaBinding.history,
        contract: CONTRACT,
        restoreOperationId: 'dbm_restore_extracted_02',
        target: postgresqlTarget('dbm_restore_extracted_02', calls, []),
      }),
    ).rejects.toMatchObject({
      name: 'PortableDatabaseRestoreError',
      code: 'portable-restore-manifest',
    } satisfies Partial<PortableDatabaseRestoreError>)
    expect(calls).toEqual([])
  })
})
