// RFC-637 source-level locks. v0.20.0's receipt export read every per-row receipt of a run into
// memory and nested the files in one JSON string; the automatic upgrade then failed at that step
// with `RangeError: Out of memory` once the string passed 2^31−1 characters. The behaviour is
// covered by `rfc395-v3-receipt-export` and `rfc637-meta-store-scan`; these checks keep the
// whole-table reads from coming back in the files that were changed.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const epochSwitch = 'modules/system-operations/infrastructure/epochSwitch'
const runner = 'modules/system-operations/application/epochSwitch/runner.ts'

/** One per-row reader of the meta store: it pages through `scan`. */
const reader = (from: string): PlacedLock => ({
  at: `${epochSwitch}/metaStore.ts`,
  within: [from, '\n    },'],
  says: ['scan('],
  never: ['select('],
})
/** Reads of a whole run's records or dispositions; a lookup of one unit's rows is fine. */
const wholeRun: PlacedLock['never'] = [
  [
    /collectMigrationRows\([^)]*\.(records|dispositions)\(/,
    'await collectMigrationRows(store.records(runId))',
  ],
  [
    /select\('migration_(records|row_dispositions)', \{ runId(, kind: '[a-z-]+')? \}\)/,
    "store.select('migration_records', { runId, kind: 'evidence' })",
  ],
]
// The shape before RFC-637 read every record through `target.trace()` with a loop that pushed them all; both sides of the
// activation now keep only the three kinds the receipt carries.
const wholeTrace: PlacedLock['never'] = [
  [
    /for await \(const record of .*\.records\(.*\)\) records\.push/,
    'for await (const record of target.trace().records(run.runId)) records.push(record)',
  ],
  [/collectMigrationRows\([a-z.()]*records\(/, 'collectMigrationRows(target.trace().records('],
]

const LOCKS = {
  receiptExport: {
    at: `${epochSwitch}/receiptExport.ts`,
    never: [
      'collectMigrationRows',
      'canonicalSchemaJson(document)',
      "'migration-receipt-export@1'",
    ],
  },
  units: reader('async *units('),
  records: reader('async *records('),
  dispositions: reader('async *dispositions('),
  artifacts: reader('async *artifacts('),
  restrictionRows: reader('async *restrictionRows('),
  validation: { at: `${epochSwitch}/validation.ts`, never: wholeRun },
  target: {
    at: `${epochSwitch}/targetGeneration.ts`,
    says: ['collectActivationEvidence(store.records(p.runId))'],
    never: [...wholeRun, ...wholeTrace],
  },
  conversionSink: { at: `${epochSwitch}/conversionSink.ts`, never: wholeRun },
  loadRejections: { at: `${epochSwitch}/loadRejections.ts`, never: wholeRun },
  runner: {
    at: runner,
    says: ['collectActivationEvidence(target.trace().records(run.runId))'],
    never: [...wholeRun, ...wholeTrace],
  },
  // A hosted deployment keeps the receipt files in its artifact store.
  hosted: {
    at: 'modules/system-operations/composition/hostedEpochSwitch.ts',
    says: ["receiptStorage: 'artifact-port'"],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-637 —— 逐行回执表不再整表读进内存', () => {
  test('the export, the per-row readers and both sides of the activation page through their rows', () => {
    expect(brokenPlaces(source, LOCKS)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
