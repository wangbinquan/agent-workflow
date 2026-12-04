// RFC-637 §2.5: an activation receipt carries three kinds of migration record (the source lineage,
// the writer drain, the event-family cutover). The target compares the receipt's copy with the
// records when it prepares the activation. v0.20.0 read the records in the order of each row's
// canonical JSON; this release reads them page by page in key order, so a receipt written by
// v0.20.0 lists them in another order. The comparison is therefore by multiset: the same items,
// each as often, in any order. Locks both the collection and the comparison.
import { describe, expect, test } from 'bun:test'
import {
  collectActivationEvidence,
  sameActivationEvidence,
} from '@/modules/system-operations/domain/epochSwitch/activationEvidence'
import type { MigrationRecord } from '@/platform/persistence/migration/conversion/types'

async function* stream(records: readonly MigrationRecord[]): AsyncGenerator<MigrationRecord> {
  yield* records
}
const records: readonly MigrationRecord[] = [
  { kind: 'source-journal', entries: [1] },
  { kind: 'decision', code: 'fixture', payload: null },
  { kind: 'writer-drain', payload: { writer: 1 } },
  { kind: 'source-generation', generationId: 'old', evidence: { pointer: 'v1' } },
  { kind: 'family-cutover-source', payload: { family: 'a' } },
  { kind: 'identity-high-water', table: 't', column: 'id', value: '7', basis: 'sequence' },
  { kind: 'source-metadata', table: 't', payload: {} },
  { kind: 'writer-drain', payload: { writer: 2 } },
  { kind: 'source-journal', entries: [2] },
]

describe('RFC-637 —— 激活回执的证据', () => {
  test('keeps the three kinds an activation receipt carries, in the order they were read', async () => {
    const evidence = await collectActivationEvidence(stream(records))
    expect(evidence.writerDrain).toEqual([{ writer: 1 }, { writer: 2 }])
    expect(evidence.familyCutoverSource).toEqual([{ family: 'a' }])
    expect(evidence.lineage as readonly unknown[]).toEqual([records[0], records[3], records[8]])
  })

  test('compares as multisets: any order, the same items, each as often', () => {
    const lineage = [records[0], records[3], records[8]]
    expect(sameActivationEvidence([...lineage].reverse(), lineage)).toBe(true)
    expect(sameActivationEvidence([], [])).toBe(true)
    expect(sameActivationEvidence(lineage.slice(1), lineage)).toBe(false)
    expect(sameActivationEvidence([...lineage, lineage[0]], [...lineage, lineage[1]])).toBe(false)
    expect(
      sameActivationEvidence([{ writer: 1 }, { writer: 2 }], [{ writer: 1 }, { writer: 3 }]),
    ).toBe(false)
  })
})
