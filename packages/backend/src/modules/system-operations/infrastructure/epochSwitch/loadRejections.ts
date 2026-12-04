import {
  RESOLUTION_CODES,
  type LoadRejectionDecision,
} from '@/platform/persistence/migration/conversion/types'
import type { MigrationMetaStore } from './metaStore'

/**
 * RFC-626 §3.3: the refusals each committed unit of a run set rows aside for, by unit, exactly
 * as they were persisted with the unit. A unit converted again — on resume, or in a trace
 * replay — reaches its committed digest only when these decisions are applied verbatim: which
 * target was refused, by which constraint and with what message cannot be recomputed.
 *
 * RFC-637: the dispositions are read page by page in key order. The order of a unit's list does
 * not matter: each decision sets its own source row aside, the archive it writes is addressed by
 * content, and the unit output is sorted before its digest is taken.
 */
export async function readLoadRejections(
  meta: Pick<MigrationMetaStore, 'scan'>,
  runId: string,
): Promise<ReadonlyMap<string, readonly LoadRejectionDecision[]>> {
  const found = new Map<string, LoadRejectionDecision[]>()
  for await (const row of meta.scan('migration_row_dispositions', { runId, kind: 'archived' })) {
    const decision = row.decisionJson as { code?: unknown; detail?: unknown } | null
    if (decision?.code !== RESOLUTION_CODES.loadRejected) continue
    const unitId = String(row.unitId)
    const list = found.get(unitId)
    if (list) list.push(decision.detail as LoadRejectionDecision)
    else found.set(unitId, [decision.detail as LoadRejectionDecision])
  }
  return found
}
