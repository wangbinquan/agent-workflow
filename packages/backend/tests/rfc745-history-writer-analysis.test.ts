// RFC-745: the analyzer that sorts test files into shared processes has to see a test that writes a schema history through
// the new files. A red case means such a test could share a process with others while it writes files.
import { describe, expect, test } from 'bun:test'
import { takesHistoryWriter } from './helpers/backendBatchPurityAnalyzer'

describe('RFC-745 the shared-pool analyzer knows the new writers', () => {
  const FILES = 'packages/backend/src/platform/persistence/schema/history/artifactFiles.ts'
  const ARTIFACTS = 'packages/backend/src/platform/persistence/schema/history/artifacts.ts'
  const BATCH = 'scripts/lib/schemaHistoryBatch.ts'
  const probe = 'packages/backend/tests/probe.test.ts'

  test('taking a writer counts, planning or reading does not', () => {
    for (const [file, writer] of [
      [FILES, 'writeHistoryFiles'],
      [BATCH, 'appendSchemaHistoryBatch'],
      [ARTIFACTS, 'appendSchemaHistory'],
    ] as const) {
      expect(takesHistoryWriter(probe, file, true, [writer])).toBe(true)
      // `import * as history` can reach every export.
      expect(takesHistoryWriter(probe, file, false, [])).toBe(true)
    }
    expect(takesHistoryWriter(probe, BATCH, true, ['planSchemaHistoryBatch'])).toBe(false)
    expect(takesHistoryWriter(probe, ARTIFACTS, true, ['readSchemaHistory'])).toBe(false)
    expect(takesHistoryWriter(probe, null, true, ['writeHistoryFiles'])).toBe(false)
  })
  test('the writer files use each other without marking every test that reads a history', () => {
    expect(takesHistoryWriter(ARTIFACTS, FILES, true, ['writeHistoryFiles'])).toBe(false)
    expect(takesHistoryWriter(BATCH, FILES, true, ['writeHistoryFiles'])).toBe(false)
  })
})
