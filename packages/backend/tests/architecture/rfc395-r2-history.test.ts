// RFC-395 II-b R2: head-digest CI guard and activated shared-compiler boundary, with mutation negative controls.
//
// RFC-749: the pending versions are applied from the oldest supported one on. A place that applies them without asking which
// version it starts from would bring an installation up that every other entrance refuses.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import { verifySchemaHistory } from '@/platform/persistence/schema/history/artifacts'
import { r2Registry, parentTable } from '../helpers/rfc395R2Schema'
import { backendUnits, sourceUnit, type SourceUnit } from './census'
import { walk } from './rfc294Gates'

const root = resolve(import.meta.dir, '../../../..')

/** Both throw for a version below the line (`schema/history/floor.ts`); the second reads it from a backup. */
const ASKS = ['upgradableFrom', 'recordedEpoch2Version']

const APPLY = 'applyHistoryVersions'
/** How often a file applies versions, and how often it asks which one it may start from. */
function versionCalls(unit: SourceUnit): { file: string; applies: number; asks: number } {
  const calls = { file: unit.path, applies: 0, asks: 0 }
  if (!unit.text.includes(APPLY)) return calls
  walk(unit.source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return
    if (node.expression.text === APPLY) calls.applies++
    else if (ASKS.includes(node.expression.text)) calls.asks++
  })
  return calls
}

const appliesWithoutAsking = (units: readonly SourceUnit[]): string[] =>
  units
    .map(versionCalls)
    .filter(({ applies, asks }) => asks < applies)
    .map(({ file }) => file)

describe('RFC-395 R2 contract-history guard', () => {
  test('the check-mode guard ties the last artifact to the compiled registry, with a negative control', () => {
    const registry = r2Registry()
    const baseline = createHistoryVersion({ registry, slug: 'baseline' })
    expect(() => verifySchemaHistory([baseline], registry)).not.toThrow()
    expect(() => verifySchemaHistory([baseline], r2Registry([parentTable]))).toThrow(
      'registry-head-mismatch',
    )
    expect(() =>
      verifySchemaHistory(
        [{ ...baseline, postgresql: { ...baseline.postgresql, head: [] } }],
        registry,
      ),
    ).toThrow('digest-mismatch')
  })
  test('activation loads artifacts and delegates provider DDL to the shared compilers', () => {
    // RFC-739: bootstrap states where the artifacts are, platform's head source reads them.
    const head = readFileSync(
      resolve(root, 'packages/backend/src/bootstrap/persistenceHead.ts'),
      'utf8',
    )
    const source = readFileSync(
      resolve(root, 'packages/backend/src/platform/persistence/schema/schemaHeadSource.ts'),
      'utf8',
    )
    expect(head).toContain('createSchemaHeadSource({')
    expect(source).toContain('readSchemaHistoryFiles(files()')
    for (const text of [head, source]) expect(text).not.toContain('createHistoryVersion')
    expect(head).not.toContain("from './persistenceSchema'")
    const compiler = readFileSync(
      resolve(root, 'packages/backend/src/platform/persistence/schema/history/compiler.ts'),
      'utf8',
    )
    expect(compiler).toContain('compileSqliteHistoryRebuild')
    expect(compiler).toContain('compilePostgresqlHistoryAlter')
    expect(compiler).not.toContain('function renderHistoryColumn')
    expect(compiler).not.toContain('function sqliteRebuild')
    expect(compiler).not.toContain('function pgAlter')
  })
  test('whoever applies versions asks first which one it may start from', () => {
    const program = backendUnits(root)
    expect(program.length).toBeGreaterThanOrEqual(2000)
    expect(program.filter((unit) => versionCalls(unit).applies > 0).length).toBeGreaterThan(0)
    expect(appliesWithoutAsking(program)).toEqual([])

    const made = (text: string) => [sourceUnit('packages/backend/src/made-up.ts', text)]
    const apply = `await ${APPLY}(session, { versions, metaTables })`
    expect(appliesWithoutAsking(made(apply))).toEqual(['packages/backend/src/made-up.ts'])
    expect(appliesWithoutAsking(made(`upgradableFrom(history, found)\n${apply}`))).toEqual([])
    expect(
      appliesWithoutAsking(made(`upgradableFrom(history, found)\n${apply}\n${apply}`)),
    ).toHaveLength(1)
  })
})
