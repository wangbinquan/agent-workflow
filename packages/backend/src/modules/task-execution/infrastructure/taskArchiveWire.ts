import {
  TASK_ARCHIVE_V3_TABLES,
  type TaskArchiveV3Manifest,
} from '@/platform/contracts/taskArchive'
import { sha256Hex } from '@/platform/contracts/hash'

/** One row as a JSONL line carries it: bytes and large integers keep their value, JSON-text columns stay strings. */
export function encodeTaskArchiveValue(value: unknown): unknown {
  if (value instanceof Uint8Array)
    return { codec: 'bytes@1', base64: Buffer.from(value).toString('base64') }
  if (typeof value === 'bigint') return { codec: 'bigint@1', decimal: String(value) }
  if (Array.isArray(value)) return value.map(encodeTaskArchiveValue)
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, encodeTaskArchiveValue(item)]),
    )
  return value
}

/** The key order is part of the digest: do not reorder. */
export function taskArchiveManifestDigest(manifest: Omit<TaskArchiveV3Manifest, 'digest'>): string {
  return sha256Hex(
    JSON.stringify({
      schemaVersion: 3,
      rootTaskId: manifest.rootTaskId,
      taskIds: manifest.taskIds,
      rows: manifest.rows,
      maintenanceClaimId: manifest.terminalMaintenance.claim.id,
      memberSetDigest: manifest.terminalMaintenance.claim.memberSetDigest,
      exportedAt: manifest.exportedAt,
      sections: manifest.sections,
      tableDigests: manifest.tableDigests,
      terminalMaintenance: manifest.terminalMaintenance,
    }),
  )
}

export const taskArchiveV3Sections = () => ({
  task: { owner: 'T' as const, tables: Object.keys(TASK_ARCHIVE_V3_TABLES.task) },
  nodeRuns: { owner: 'N' as const, tables: Object.keys(TASK_ARCHIVE_V3_TABLES.nodeRuns) },
  collaboration: {
    owner: 'C' as const,
    tables: [...Object.keys(TASK_ARCHIVE_V3_TABLES.collaboration), 'clarify_disposition_evidence'],
  },
})
