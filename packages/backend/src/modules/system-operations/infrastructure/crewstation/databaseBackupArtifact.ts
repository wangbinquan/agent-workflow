// RFC-370 v3 V5 — build one hosted backup archive with the standalone
// provider-neutral backup format: the portable payload assembly writes the
// manifest v2 envelope and the workflow export, and the PostgreSQL logical
// artifact is exported from one repeatable-read snapshot exactly as the
// standalone PostgreSQL backup does. Hosted adds only its installation sidecar.
// Workspaces are never captured: they live on platform volumes (C10).
// RFC-717: the workflow export is Resource Catalog's archive member (bound by bootstrap); the hosted archive has no
// skills tree or worktrees member (skills and configuration live in the database).
import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportLogicalDatabaseArtifact } from '@/platform/persistence/logicalDatabaseExport'
import type { PostgresqlLogicalSource } from '@/platform/persistence/postgresqlLogicalSource'
import {
  canonicalSchemaJson,
  type LogicalSchemaContract,
} from '@/platform/persistence/schemaContract'
import type { MetaTableDeclaration } from '@/platform/persistence/schema/history/meta'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { WorkflowArchiveExport } from '../../application/ports/backupArchiveMembers'
import { assemblePortableBackupPayload } from '../local/portableBackupPayload'
import { createLocalBackupStore } from '../local/backupCatalog'
import { portablePayloadSummary } from '../local/sqliteBackupSnapshot'
import type { HostedObjectContent } from '@/platform/content/hostedObjectPublications'
import {
  HOSTED_BACKUP_SIDECAR,
  HostedBackupSidecar,
  type HostedBackupContents,
} from './databaseBackupFormat'
import { createSha256DigestBuilder } from '@/platform/contracts/hash'
import { ulid } from 'ulid'

export interface HostedBackupArchive {
  readonly path: string
  readonly sidecar: HostedBackupSidecar
  /** Removes the disposable working directory; the CS object is the backup. */
  dispose(): void
}

export async function hostedBackupFileContent(path: string): Promise<HostedObjectContent> {
  const hash = createSha256DigestBuilder()
  let size = 0
  for await (const part of createReadStream(path, { highWaterMark: 64 * 1024 })) {
    const bytes = part as Buffer
    size += bytes.byteLength
    hash.update(bytes)
  }
  return { sha256: hash.digestHex(), size, open: () => Bun.file(path).stream() }
}

export async function createHostedDatabaseBackupArchive(input: {
  readonly backupId: string
  readonly kind: 'manual' | 'scheduled'
  readonly createdAt: number
  readonly installation: string
  readonly objectSpaceId: string
  readonly keyFingerprint: string
  readonly contract: LogicalSchemaContract
  /** RFC-549: the binary's epoch-2 meta tables (the exported metadata is checked against them). */
  readonly metaTables: readonly MetaTableDeclaration[]
  readonly source: PostgresqlLogicalSource
  readonly workflows: WorkflowArchiveExport
  /** The hosted database client the workflow export reads. */
  readonly db: PersistenceDb
  readonly assertBornHosted: () => Promise<void>
  /** Checked before the snapshot and on every source consistency probe. */
  readonly assertAuthority: () => Promise<void>
  readonly workDirectory?: string
  readonly now?: () => number
}): Promise<HostedBackupArchive> {
  const now = input.now ?? Date.now
  const home = mkdtempSync(join(input.workDirectory ?? tmpdir(), 'aw-hosted-backup-'))
  let sidecar: HostedBackupSidecar | undefined
  try {
    // RFC-716: the shared writer — staged, read back and published (no-clobber) in the disposable home; the receipt
    // stays there (the catalog row is the hosted record). Object-store read-back before `ready` is the next batch's.
    const result = await createLocalBackupStore({
      appHome: home,
      checkpoint: async () => undefined,
      now,
    }).publish({
      backupId: `bkp_${ulid()}`,
      kind: input.kind,
      fileStem: input.kind === 'manual' ? 'agent-workflow' : input.kind,
      stamp: 'iso',
      createdAt: input.createdAt,
      provider: 'postgresql',
      request: { origin: 'internal', requestId: input.backupId },
      source: { generationId: input.source.generationId, pointerDigest: null },
      restoreOperationId: null,
      assemble: async (root) =>
        portablePayloadSummary(
          await assemblePortableBackupPayload({
            root,
            appHome: home,
            kind: input.kind,
            includeWorktrees: false,
            createdAt: input.createdAt,
            now,
            db: input.db,
            members: { workflows: input.workflows, skills: null, worktrees: null },
            async exportDatabase({ stagingDirectory, logicalArtifactRoot, operationId }) {
              await input.assertAuthority()
              const snapshot = await input.source.preflight()
              // The horizon window closes only once the snapshot is established.
              const snapshotAt = now()
              const receipt = await exportLogicalDatabaseArtifact({
                operationId,
                sourceProvider: 'postgresql',
                sourceGenerationId: input.source.generationId,
                contract: input.contract,
                metaTables: input.metaTables,
                artifactRoot: logicalArtifactRoot,
                expectedTableRows: snapshot.tableRows,
                emptyArchive: { kind: 'born-hosted', assertProvenance: input.assertBornHosted },
                source: {
                  provider: 'postgresql',
                  async assertUnchanged() {
                    await input.assertAuthority()
                    await input.source.assertUnchanged(snapshot)
                  },
                  readMetadata: () => input.source.readMetadata!(),
                  readChunk: (table, key, limit) => input.source.readChunk(table, key, limit),
                },
                now,
              })
              const contents: HostedBackupContents = {
                workflows: snapshot.tableRows.workflows ?? 0,
                skills: snapshot.tableRows.skills ?? 0,
              }
              sidecar = HostedBackupSidecar.parse({
                format: 'aw-hosted-database-backup-v2',
                backupId: input.backupId,
                kind: input.kind,
                installation: input.installation,
                objectSpaceId: input.objectSpaceId,
                keyFingerprint: input.keyFingerprint,
                createdAt: input.createdAt,
                snapshotAt,
                schemaDigest: input.contract.digest,
                sourceGenerationId: input.source.generationId,
                contents,
              })
              writeFileSync(
                join(stagingDirectory, HOSTED_BACKUP_SIDECAR),
                canonicalSchemaJson(sidecar),
              )
              return {
                // PostgreSQL restore is gated by the logical schema digest rather than
                // the SQLite Drizzle migration axis.
                migration: { lastHash: null, lastCreatedAt: null },
                database: {
                  format: 'agent-workflow-logical-database-v1',
                  provider: 'postgresql',
                  sourceGenerationId: input.source.generationId,
                  schemaDigest: input.contract.digest,
                  logicalPath: 'database/logical',
                  envelopeFileDigest: receipt.envelopeFileDigest,
                  rawSqlitePath: null,
                },
              }
            },
          }),
        ),
    })
    if (sidecar === undefined) throw new Error('hosted-backup-sidecar-missing')
    await input.assertAuthority()
    return {
      path: result.path,
      sidecar,
      dispose: () => rmSync(home, { recursive: true, force: true }),
    }
  } catch (error) {
    rmSync(home, { recursive: true, force: true })
    throw error
  } finally {
    await input.source.close()
  }
}
