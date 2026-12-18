// RFC-718 — a small, real hosted backup archive for infrastructure tests. A hosted backup's object is downloaded and read
// back before it becomes ready, and the catalog's verify reads it back too, so the builder seam must produce an intact
// `.tar.gz` with `manifest.json` and the canonical hosted sidecar (the logical database tree is not read back).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tarGz } from '@/platform/persistence/archive'
import { canonicalSchemaJson } from '@/platform/persistence/schemaContract'
import type { HostedBackupSidecar } from '@/modules/system-operations/infrastructure/crewstation/databaseBackupFormat'

/** The manifest v2 a hosted backup writes, for `sidecar`. */
export function hostedArchiveManifest(sidecar: HostedBackupSidecar) {
  return {
    manifestVersion: 2,
    kind: sidecar.kind,
    createdAt: sidecar.createdAt,
    appVersion: '0.0.0-dev',
    includesWorktrees: false,
    migration: { lastHash: null, lastCreatedAt: null },
    database: {
      format: 'agent-workflow-logical-database-v1',
      provider: 'postgresql',
      sourceGenerationId: sidecar.sourceGenerationId,
      schemaDigest: sidecar.schemaDigest,
      logicalPath: 'database/logical',
      envelopeFileDigest: `sha256:${'0'.repeat(64)}`,
      rawSqlitePath: null,
    },
  }
}

/** Writes `<directory>/backup.tar.gz`; `manifest` / `sidecarText` replace the archived members and `omitSidecar` leaves
 * the sidecar out (damaged archives). */
export async function writeHostedBackupArchive(
  directory: string,
  sidecar: HostedBackupSidecar,
  options: {
    readonly manifest?: unknown
    readonly sidecarText?: string
    readonly omitSidecar?: boolean
  } = {},
): Promise<string> {
  const root = join(directory, 'root')
  mkdirSync(join(root, 'workflows'), { recursive: true })
  writeFileSync(join(root, 'workflows', 'wf.yaml'), 'name: wf\n')
  writeFileSync(
    join(root, 'manifest.json'),
    JSON.stringify(options.manifest ?? hostedArchiveManifest(sidecar), null, 2),
  )
  if (options.omitSidecar !== true)
    writeFileSync(
      join(root, 'hosted-backup.json'),
      options.sidecarText ?? canonicalSchemaJson(sidecar),
    )
  const path = join(directory, 'backup.tar.gz')
  await tarGz(root, path)
  return path
}
