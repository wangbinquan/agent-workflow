// RFC-395 CIP-A / RFC-691 T3b: file sharding/consolidation must keep every matrix dimension
// exactly once with zero duplicates and zero missing phases.
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { EPOCH_SWITCH_PHASES } from '@/modules/system-operations/domain/epochSwitch/model'

function extractPartitionValuesFromSource(
  name: string,
  content: string,
  singleHelper: string,
  arrayHelper?: string,
): string[] {
  const source = ts.createSourceFile(name, content, ts.ScriptTarget.Latest, true)
  const registrations: string[][] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text
      if (callee === singleHelper) {
        if (node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0]!)) {
          throw new Error(`${name}: ${singleHelper} must take one string literal argument`)
        }
        registrations.push([node.arguments[0]!.text])
      } else if (arrayHelper !== undefined && callee === arrayHelper) {
        if (
          node.arguments.length < 1 ||
          node.arguments.length > 2 ||
          !ts.isArrayLiteralExpression(node.arguments[0]!)
        ) {
          throw new Error(`${name}: ${arrayHelper} must take an array literal first argument`)
        }
        const values: string[] = []
        for (const element of node.arguments[0]!.elements) {
          if (!ts.isStringLiteral(element)) {
            throw new Error(`${name}: ${arrayHelper} elements must be string literals`)
          }
          values.push(element.text)
        }
        if (values.length === 0) {
          throw new Error(`${name}: ${arrayHelper} array must not be empty`)
        }
        registrations.push(values)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (registrations.length !== 1) {
    throw new Error(
      `${name}: expected exactly 1 partition registration, got ${registrations.length}`,
    )
  }
  return registrations[0]!
}

function collectPartitions(
  files: ReadonlyArray<{ readonly name: string; readonly content: string }>,
  singleHelper: string,
  arrayHelper?: string,
): string[] {
  const selected: string[] = []
  const seen = new Set<string>()
  for (const { name, content } of files) {
    for (const value of extractPartitionValuesFromSource(
      name,
      content,
      singleHelper,
      arrayHelper,
    )) {
      if (seen.has(value)) throw new Error(`duplicate partition value ${value} in ${name}`)
      seen.add(value)
      selected.push(value)
    }
  }
  return selected.sort()
}

function partitions(pattern: RegExp, singleHelper: string, arrayHelper?: string): string[] {
  const files = readdirSync(import.meta.dir)
    .filter((name) => pattern.test(name))
    .sort()
    .map((name) => ({ name, content: readFileSync(join(import.meta.dir, name), 'utf8') }))
  return collectPartitions(files, singleHelper, arrayHelper)
}

const Q3_SINGLE_HELPER = 'describeQ3Phase' + 'Boundary'
const Q3_ARRAY_HELPER = 'describeQ3Phase' + 'Boundaries'
const Q3_SQLITE_ARRAY_HELPER = 'describeQ3SqlitePhase' + 'Boundaries'

test('Q-3 file partitions cover every durable phase exactly once on both PostgreSQL and pure-SQLite legs', () => {
  const q3Files = readdirSync(import.meta.dir)
    .filter((name) => /^rfc395-q3-phase-.*\.test\.ts$/.test(name))
    .sort()
  expect(q3Files).toEqual([
    'rfc395-q3-phase-activation-sqlite.test.ts',
    'rfc395-q3-phase-activation.test.ts',
    'rfc395-q3-phase-conversion-sqlite.test.ts',
    'rfc395-q3-phase-conversion.test.ts',
    'rfc395-q3-phase-early-sqlite.test.ts',
    'rfc395-q3-phase-early.test.ts',
  ])
  expect(
    partitions(/^rfc395-q3-phase-(?!.*-sqlite).*\.test\.ts$/, Q3_SINGLE_HELPER, Q3_ARRAY_HELPER),
  ).toEqual([...EPOCH_SWITCH_PHASES].sort())
  expect(
    partitions(/^rfc395-q3-phase-.*-sqlite\.test\.ts$/, Q3_SINGLE_HELPER, Q3_SQLITE_ARRAY_HELPER),
  ).toEqual([...EPOCH_SWITCH_PHASES].sort())
})

test('Q-3 partition guard rejects duplicates, empty arrays, and non-literal calls (negative controls)', () => {
  expect(() =>
    collectPartitions(
      [
        {
          name: 'a.test.ts',
          content: `${Q3_ARRAY_HELPER}(['discovered', 'planned'])`,
        },
        {
          name: 'b.test.ts',
          content: `${Q3_ARRAY_HELPER}(['planned', 'frozen'])`,
        },
      ],
      Q3_SINGLE_HELPER,
      Q3_ARRAY_HELPER,
    ),
  ).toThrow('duplicate partition value planned')

  expect(() =>
    collectPartitions(
      [{ name: 'empty.test.ts', content: `${Q3_ARRAY_HELPER}([])` }],
      Q3_SINGLE_HELPER,
      Q3_ARRAY_HELPER,
    ),
  ).toThrow('must not be empty')

  expect(() =>
    collectPartitions(
      [{ name: 'dyn.test.ts', content: `${Q3_ARRAY_HELPER}(phases)` }],
      Q3_SINGLE_HELPER,
      Q3_ARRAY_HELPER,
    ),
  ).toThrow('must take an array literal first argument')
})

test('native and cross-provider switch scenario partitions keep every original journey', () => {
  expect(
    partitions(/^rfc395-v3-switch-(?:.*-)?providers\.test\.ts$/, 'describeV3SwitchJourney'),
  ).toEqual(['activate', 'missing-at-freeze', 'missing-at-plan', 'rollback-before-activation-meta'])
})
