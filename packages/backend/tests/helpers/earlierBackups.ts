// RFC-749: backups that earlier releases made, for the tests of what this release says to them and of what it restores, one that
// this release makes, and one of a later release.
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { persistenceHead } from '@/bootstrap/persistenceHead'
import { getLogicalSchemaContract } from '@/bootstrap/persistenceSchema'
import { EPOCH2_META_TABLES } from '@/modules/system-operations/composition/schema'
import { readLogicalEnvelope } from '@/modules/system-operations/infrastructure/local/olderBackup'
import { assemblePortableBackupPayload } from '@/modules/system-operations/infrastructure/local/portableBackupPayload'
import { tarGz } from '@/platform/persistence/archive'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { logicalArtifactFileDigest } from '@/platform/persistence/logicalArtifactFiles'
import {
  exportLogicalDatabaseArtifact,
  LOGICAL_DATABASE_BACKUP_ENVELOPE,
  verifyLogicalDatabaseBackupEnvelope,
} from '@/platform/persistence/logicalDatabaseExport'
import { loadFrozenEpoch1History } from '@/platform/persistence/migration/epoch1/bundle'
import * as previousManifest from '@/platform/persistence/migration/legacy/backupManifest'
import { encodeLogicalRow } from '@/platform/persistence/migration/legacy/logicalDatabaseArtifact'
import { exportLogicalDatabaseArtifact as exportPreviousFormat } from '@/platform/persistence/migration/legacy/logicalDatabaseExport'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { canonicalSchemaJson, digestSchemaContract } from '@/platform/persistence/schema/canonical'
import { registryFromContract } from '@/platform/persistence/schema/contract'
import { projectLogicalSchemaContract } from '@/platform/persistence/schema/logicalContract'
import type { LogicalTableContract } from '@/platform/persistence/schemaContract'
import { readManifest, writeManifest } from '@/platform/persistence/sqlite/systemBackupManifest'
import { vacuumSqliteInto } from '@/platform/persistence/sqlite/systemBackupVacuum'
import { openSqliteLogicalSource } from '@/platform/persistence/sqliteLogicalSource'
import { sqliteSourceHome } from './archiveMemberFixtures'
import { createBackup } from './backups'
import {
  databaseFileAtVersion,
  GENERATION,
  previousFormatFile,
  recordedVersion,
} from './earlierInstallations'
import { workflowFixture } from './model'
import { frozenValues } from './rfc395V2/frozenValues'

export interface EarlierBackup {
  readonly archive: string
  /** The same, unpacked. */
  readonly folder: string
}

async function packed(
  root: string,
  fill: (folder: string) => Promise<unknown>,
): Promise<EarlierBackup> {
  const folder = join(root, 'unpacked')
  mkdirSync(folder, { recursive: true })
  await fill(folder)
  const archive = join(root, 'backup.tar.gz')
  await tarGz(folder, archive)
  return { archive, folder }
}

/** A database file of the first release and nothing that says so: v0.15.1 and older wrote no manifest. */
export const backupOfTheFirstRelease = (root: string) =>
  packed(root, async (folder) =>
    copyFileSync(
      resolve(import.meta.dir, '../fixtures/rfc395-v1/prefix-0000.sqlite'),
      join(folder, 'db.sqlite'),
    ),
  )

/** A copy as v0.19.2 made one of its database file, before a restore for instance; the file is `previousFormatFile`. */
export const copyByThePreviousFormat = (root: string) =>
  packed(root, async (folder) => {
    const file = join(folder, 'db.sqlite')
    await previousFormatFile(file)
    previousManifest.writeManifest(folder, {
      manifestVersion: 1,
      kind: 'pre-restore',
      createdAt: 1,
      appVersion: 'v0.19.2',
      includesWorktrees: false,
      migration: previousManifest.readDbMigrationIdentity(file)!,
    })
  })

/** What v0.19.2 put into a backup of its database on PostgreSQL: the rows and nothing else. One workflow is in it. */
export const backupByThePreviousFormatOnPostgresql = (root: string) =>
  packed(root, async (folder) => {
    const { contract } = (await loadFrozenEpoch1History()).postgresql.head
    const rowsOf = (table: LogicalTableContract) =>
      table.id === 'workflows'
        ? [
            encodeLogicalRow(
              table,
              frozenValues('workflows', {
                id: 'kept-workflow',
                name: 'kept',
                definition: '{"$schema_version":3,"inputs":[],"nodes":[],"edges":[]}',
              }),
            ),
          ]
        : []
    const artifactRoot = join(folder, 'database/logical')
    mkdirSync(artifactRoot, { recursive: true })
    const { envelopeFileDigest } = await exportPreviousFormat({
      operationId: 'dbm_backup_by_v0192',
      sourceProvider: 'postgresql',
      sourceGenerationId: GENERATION,
      contract,
      artifactRoot,
      expectedTableRows: Object.fromEntries(
        contract.tables
          .filter((table) => table.providerTables.postgresql !== undefined)
          .map((table) => [table.id, rowsOf(table).length]),
      ),
      source: {
        provider: 'postgresql',
        async assertUnchanged() {},
        async readChunk(table, after) {
          return after === null ? rowsOf(table) : []
        },
      },
      emptyArchive: { kind: 'born-hosted', async assertProvenance() {} },
    })
    previousManifest.writeManifest(folder, {
      manifestVersion: 2,
      kind: 'manual',
      createdAt: 1,
      appVersion: 'v0.19.2',
      includesWorktrees: false,
      migration: { lastHash: null, lastCreatedAt: null },
      database: {
        format: 'agent-workflow-logical-database-v1',
        provider: 'postgresql',
        sourceGenerationId: GENERATION,
        schemaDigest: contract.digest,
        logicalPath: 'database/logical',
        envelopeFileDigest,
        rawSqlitePath: null,
      },
    })
  })

/**
 * A backup of this format at a version of the schema, one repository group in it: with the database file as on SQLite, or with
 * the rows alone as on PostgreSQL.
 */
export const backupAtVersion = (root: string, version: number, provider: DatabaseProvider) =>
  packed(root, async (folder) => {
    const contract = projectLogicalSchemaContract(
      registryFromContract(recordedVersion(version).contract.contract),
    )
    const live = join(root, 'live.sqlite')
    await databaseFileAtVersion(live, version)
    await assemblePortableBackupPayload({
      root: folder,
      appHome: root,
      kind: 'manual',
      includeWorktrees: false,
      createdAt: 1,
      db: {} as PersistenceDb,
      members: { workflows: { exportWorkflows: async () => 0 }, skills: null, worktrees: null },
      async exportDatabase({ stagingDirectory, logicalArtifactRoot, operationId }) {
        const file = join(provider === 'sqlite' ? stagingDirectory : root, 'db.sqlite')
        vacuumSqliteInto({ dbPath: live, dest: file })
        const source = openSqliteLogicalSource({
          path: file,
          contract,
          metaTables: EPOCH2_META_TABLES,
        })
        try {
          const snapshot = await source.preflight()
          const { envelopeFileDigest } = await exportLogicalDatabaseArtifact({
            operationId,
            sourceProvider: provider,
            sourceGenerationId: GENERATION,
            source: {
              provider,
              assertUnchanged: () => source.assertUnchanged(snapshot),
              readChunk: (table, after, limit) => source.readChunk(table, after, limit),
              readMetadata: () => source.readMetadata!(),
            },
            expectedTableRows: snapshot.tableRows,
            contract,
            metaTables: EPOCH2_META_TABLES,
            artifactRoot: logicalArtifactRoot,
          })
          return {
            migration: { lastHash: null, lastCreatedAt: null },
            database: {
              format: 'agent-workflow-logical-database-v1',
              provider,
              sourceGenerationId: GENERATION,
              schemaDigest: contract.digest,
              logicalPath: 'database/logical',
              envelopeFileDigest,
              rawSqlitePath: provider === 'sqlite' ? 'db.sqlite' : null,
            },
          }
        } finally {
          await source.close()
        }
      },
    })
  })

/** A backup a later release made on a server: rows of a schema this release does not know. */
export const backupOfALaterRelease = (root: string) =>
  packed(root, async (folder) => {
    const { version } = persistenceHead().contract
    const ours = await backupAtVersion(join(root, 'ours'), version, 'postgresql')
    cpSync(ours.folder, folder, { recursive: true })
    const schemaDigest = `sha256:${'f'.repeat(64)}`
    const payload = {
      ...verifyLogicalDatabaseBackupEnvelope(readLogicalEnvelope(folder)).payload,
      schemaDigest,
    }
    const envelope = join(folder, 'database/logical', LOGICAL_DATABASE_BACKUP_ENVELOPE)
    writeFileSync(envelope, canonicalSchemaJson({ payload, digest: digestSchemaContract(payload) }))
    const manifest = readManifest(folder)
    if (manifest?.manifestVersion !== 2)
      throw new Error('the backup has no manifest of this format')
    writeManifest(folder, {
      ...manifest,
      database: {
        ...manifest.database,
        schemaDigest,
        envelopeFileDigest: logicalArtifactFileDigest(envelope),
      },
    })
  })

/** A backup this release made of another installation. One workflow with this name is in it. */
export async function backupOfThisRelease(home: string, name: string): Promise<string> {
  const contract = getLogicalSchemaContract()
  const content = sqliteSourceHome(home)
  try {
    await workflowFixture(content, {
      id: `workflow-${name}`,
      name,
      definition: JSON.stringify({ $schema_version: 7, inputs: [], nodes: [], edges: [] }),
    })
    return (await createBackup({ contract, db: content, appHome: home })).path
  } finally {
    content.$client.close()
  }
}
