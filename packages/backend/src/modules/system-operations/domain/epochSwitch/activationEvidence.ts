// RFC-637 §2.5: what an activation receipt carries over from a run's migration records, and how
// the receipt's copy is compared with the records when the target prepares the activation.
import { valueDigest } from '@/platform/persistence/migration/conversion/digest'
import type { JsonValue, MigrationRecord } from '@/platform/persistence/migration/conversion/types'

export interface ActivationEvidence {
  readonly writerDrain: readonly JsonValue[]
  readonly familyCutoverSource: readonly JsonValue[]
  readonly lineage: readonly Extract<
    MigrationRecord,
    { readonly kind: 'source-generation' | 'source-journal' }
  >[]
}

/**
 * The three kinds of record an activation receipt carries, in the order the records are read.
 * The records are consumed one by one; only these three kinds are kept.
 */
export async function collectActivationEvidence(
  records: AsyncIterable<MigrationRecord>,
): Promise<ActivationEvidence> {
  const writerDrain: JsonValue[] = []
  const familyCutoverSource: JsonValue[] = []
  const lineage: ActivationEvidence['lineage'][number][] = []
  for await (const record of records)
    if (record.kind === 'writer-drain') writerDrain.push(record.payload)
    else if (record.kind === 'family-cutover-source') familyCutoverSource.push(record.payload)
    else if (record.kind === 'source-generation' || record.kind === 'source-journal')
      lineage.push(record)
  return { writerDrain, familyCutoverSource, lineage }
}

/**
 * Whether two lists hold the same items, counted with multiplicity. Their order is only the order
 * the records were read in: v0.20.0 read them in the order of each row's canonical JSON, this
 * release reads them in key order, and a receipt written by either must verify.
 */
export function sameActivationEvidence(
  receipt: readonly unknown[],
  records: readonly unknown[],
): boolean {
  if (receipt.length !== records.length) return false
  const left = receipt.map((item) => valueDigest(item)).sort()
  const right = records.map((item) => valueDigest(item)).sort()
  return left.every((digest, index) => digest === right[index])
}
