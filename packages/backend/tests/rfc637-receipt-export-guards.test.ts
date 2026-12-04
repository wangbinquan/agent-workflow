// RFC-637 source-level locks. v0.20.0's receipt export read every per-row receipt of a run into
// memory and nested the files in one JSON string; the automatic upgrade then failed at that step
// with `RangeError: Out of memory` once the string passed 2^31−1 characters. The behaviour is
// covered by `rfc395-v3-receipt-export` and `rfc637-meta-store-scan`; these checks keep the
// whole-table reads from coming back in the files that were changed.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const epochSwitch = 'modules/system-operations/infrastructure/epochSwitch'

describe('RFC-637 —— 逐行回执表不再整表读进内存', () => {
  test('the receipt export never collects a table and never nests files in one string', () => {
    const text = source(`${epochSwitch}/receiptExport.ts`)
    expect(text).not.toContain('collectMigrationRows')
    expect(text).not.toContain('canonicalSchemaJson(document)')
    expect(text).not.toContain("'migration-receipt-export@1'")
  })

  test('the per-row readers of the meta store page through scan', () => {
    const text = source(`${epochSwitch}/metaStore.ts`)
    for (const reader of [
      'async *units(',
      'async *records(',
      'async *dispositions(',
      'async *artifacts(',
      'async *restrictionRows(',
    ]) {
      const start = text.indexOf(reader)
      expect(start).toBeGreaterThan(-1)
      const body = text.slice(start, text.indexOf('\n    },', start))
      expect(body).toContain('scan(')
      expect(body).not.toContain('select(')
    }
  })

  test('validation, finalize, opening a run and activation do not collect records or dispositions', () => {
    for (const path of [
      `${epochSwitch}/validation.ts`,
      `${epochSwitch}/targetGeneration.ts`,
      `${epochSwitch}/conversionSink.ts`,
      `${epochSwitch}/loadRejections.ts`,
      'modules/system-operations/application/epochSwitch/runner.ts',
    ]) {
      const text = source(path)
      expect(text).not.toMatch(/collectMigrationRows\([^)]*\.(records|dispositions)\(/)
      // A whole run's rows, possibly narrowed by kind; a lookup of one unit's rows is fine.
      expect(text).not.toMatch(
        /select\('migration_(records|row_dispositions)', \{ runId(, kind: '[a-z-]+')? \}\)/,
      )
    }
  })

  // The shape before RFC-637 read every record through `target.trace()` with a loop that pushed
  // them all; both sides of the activation now keep only the three kinds the receipt carries.
  test('the activation receipt and its check collect only the evidence kinds', () => {
    const runner = source('modules/system-operations/application/epochSwitch/runner.ts')
    const target = source(`${epochSwitch}/targetGeneration.ts`)
    expect(runner).toContain('collectActivationEvidence(target.trace().records(run.runId))')
    expect(target).toContain('collectActivationEvidence(store.records(p.runId))')
    for (const text of [runner, target]) {
      expect(text).not.toMatch(/for await \(const record of .*\.records\(.*\)\) records\.push/)
      expect(text).not.toMatch(/collectMigrationRows\([a-z.()]*records\(/)
    }
  })

  test('a hosted deployment keeps the receipt files in its artifact store', () => {
    expect(source('bootstrap/epochMigrationHosted.ts')).toContain("receiptStorage: 'artifact-port'")
  })
})
