// RFC-745 group 1: one declaration with several changes splits into the versions an author would append one by one.
//
// Two oracles, neither made by the splitting code: the published history (the last declaration of a run and the recorded
// edges give back every version of the run, byte for byte) and declarations written by hand, one per version.
// What a red case means: `--append-batch` would write a version that differs from the one `--append` writes, or put a
// change where its version is not a valid schema.
import { beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import { compileContract } from '@/platform/persistence/schema/contract'
import type {
  SchemaContribution,
  TableDefinition,
} from '@/platform/persistence/schema/contribution'
import {
  column,
  defineContribution,
  foreignKey,
  index,
  retention,
} from '@/platform/persistence/schema/dsl'
import {
  historyArtifactStem,
  readSchemaHistory,
} from '@/platform/persistence/schema/history/artifacts'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import { isExpandOnlyEdge } from '@/platform/persistence/schema/history/edgeDiff'
import type { HistoryVersion } from '@/platform/persistence/schema/history/types'
import type { SchemaRegistry } from '@/platform/persistence/schema/registry'
import {
  deriveSchemaBatch,
  splitSchemaBatch,
  type BatchChange,
} from '../../../scripts/lib/schemaHistoryBatch'
import {
  LIVE_BATCH,
  liveSteps,
  schemaOf,
  versionsByHand,
  type HandStep,
} from './helpers/rfc745Batch'

const HISTORY_DIR = resolve(import.meta.dir, '..', 'db', 'schema-history', 'epoch2')
/** Longer runs of versions make longer cases; one case stays far from the five-second default on a slow runner. */
const RUN_LENGTH = 5
const CASE_TIMEOUT_MS = 30_000

const history = readSchemaHistory(HISTORY_DIR)

/** Consecutive extend-only versions, at most `RUN_LENGTH` together. Another kind of version is in no run and ends one. */
function extendOnlyRuns(
  versions: readonly HistoryVersion[],
): readonly (readonly HistoryVersion[])[] {
  const runs: HistoryVersion[][] = []
  let open = false
  for (const version of versions) {
    const { edge, contract } = version.contract
    if (!edge || !isExpandOnlyEdge(edge, contract)) {
      open = false
      continue
    }
    const run = runs.at(-1)
    if (open && run && run.length < RUN_LENGTH) run.push(version)
    else runs.push([version])
    open = true
  }
  return runs
}

/**
 * The declaration a recorded contract was compiled from. The NULL rules a contribution states stay with the contribution:
 * the contract also has them resolved on the column, where a declaration must not repeat them.
 */
function declarationOf(version: HistoryVersion): SchemaRegistry {
  const contract = version.contract.contract
  const ruled = new Set(
    contract.contributions.flatMap((entry) =>
      (entry.columnUniqueNulls ?? []).map((rule) => `${rule.table}.${rule.column}`),
    ),
  )
  const tables = (contract.tables as readonly (TableDefinition & { columnOrder: string[] })[]).map(
    ({ columnOrder, ...table }): TableDefinition => ({
      ...table,
      columns: Object.fromEntries(
        columnOrder.map((name) => {
          const [property, recorded] = Object.entries(table.columns).find(
            ([, entry]) => entry.name === name,
          )!
          const { uniqueNulls: _uniqueNulls, ...declared } = recorded
          return [property, ruled.has(`${table.id}.${name}`) ? declared : recorded]
        }),
      ),
    }),
  )
  return schemaOf(
    contract.contributions.map(
      (entry): SchemaContribution => ({
        ...entry,
        tables: tables.filter((table) => table.owner === entry.owner),
      }),
    ),
  )
}
const changesOf = (versions: readonly HistoryVersion[]): readonly BatchChange[] =>
  versions.map((version) => ({ slug: version.contract.slug, edge: version.contract.edge! }))

const published = (version: HistoryVersion, suffix: string): string =>
  readFileSync(join(HISTORY_DIR, `${historyArtifactStem(version)}.${suffix}.json`), 'utf8')
function expectPublishedFiles(version: HistoryVersion): void {
  expect(canonicalSchemaJson(version.sqlite)).toBe(published(version, 'sqlite-plan'))
  expect(canonicalSchemaJson(version.postgresql)).toBe(published(version, 'postgresql-plan'))
  // The committed contracts went through prettier: the same document, laid out as the command writes it.
  expect(canonicalSchemaJson(version.contract)).toBe(
    `${JSON.stringify(JSON.parse(published(version, 'contract')), null, 2)}\n`,
  )
}

describe('RFC-745 the published history splits into its own versions', () => {
  const runs = extendOnlyRuns(history)

  test('the runs cover every extend-only version after the baseline', () => {
    const extendOnly = history.filter(
      ({ contract }) => contract.edge && isExpandOnlyEdge(contract.edge, contract.contract),
    )
    expect(extendOnly.length).toBeGreaterThanOrEqual(30)
    expect(runs.flat()).toEqual(extendOnly)
  })

  for (const run of runs) {
    const first = run[0]!.contract.version
    const last = run.at(-1)!
    test(
      `versions ${first} to ${last.contract.version} come back from the last declaration, byte for byte`,
      () => {
        const registry = declarationOf(last)
        expect(compileContract(registry).digest).toBe(last.contract.contract.digest)
        const versions = splitSchemaBatch(registry, history[first - 1]!, changesOf(run))
        expect(versions.length).toBe(run.length)
        for (const version of versions) expectPublishedFiles(version)
      },
      CASE_TIMEOUT_MS,
    )
  }

  test(
    'the last run comes back from the live declaration as well',
    () => {
      const run = runs.at(-1)!
      // A later version of another kind ends the runs before the head; the live declaration is then not their end.
      if (run.at(-1) !== history.at(-1)) return
      const previous = history[run[0]!.contract.version - 1]!
      for (const version of splitSchemaBatch(persistenceSchema, previous, changesOf(run)))
        expectPublishedFiles(version)
    },
    CASE_TIMEOUT_MS,
  )
})

/** Derives and splits the last step's declaration, and compares every version with the one written by hand. */
function expectSplitsLikeByHand(
  previous: HistoryVersion,
  steps: readonly HandStep[],
  slugPrefix: string,
): void {
  const registry = steps.at(-1)!.registry
  const changes = deriveSchemaBatch(registry, previous, slugPrefix)
  expect(changes).toEqual(steps.map(({ slug, edge }) => ({ slug, edge })))
  const versions = splitSchemaBatch(registry, previous, changes)
  const expected = versionsByHand(previous, steps)
  expect(versions.length).toBe(expected.length)
  for (const [at, version] of versions.entries())
    for (const artifact of ['contract', 'sqlite', 'postgresql'] as const)
      expect(canonicalSchemaJson(version[artifact])).toBe(
        canonicalSchemaJson(expected[at]![artifact]),
      )
}

describe('RFC-745 eight changes on the live declaration', () => {
  let previous: HistoryVersion
  let steps: readonly HandStep[]
  beforeAll(() => {
    previous = createHistoryVersion({ registry: persistenceSchema, slug: 'head' })
    steps = liveSteps(LIVE_BATCH)
  }, CASE_TIMEOUT_MS)
  test(
    'three tables, two columns, two indexes and an owner become the eight versions written by hand',
    () => expectSplitsLikeByHand(previous, steps, 'rfc745'),
    CASE_TIMEOUT_MS,
  )
})

const plain = (
  owner: string,
  id: string,
  {
    columns = {},
    indexes = [],
    foreignKeys = [],
  }: Partial<Pick<TableDefinition, 'columns' | 'indexes' | 'foreignKeys'>> = {},
): TableDefinition =>
  defineContribution(owner).table({
    id,
    schemaSymbol: `symbol_${id}`,
    retention: retention.business,
    columns: { id: column.id('id', { primary: true }), ...columns },
    indexes,
    foreignKeys,
  })
const moduleOf = (
  owner: string,
  tables: readonly TableDefinition[],
  rest: Partial<SchemaContribution> = {},
): SchemaContribution => ({ owner, version: 1, tables, ...rest })
const baselineOf = (contributions: readonly SchemaContribution[]) =>
  createHistoryVersion({ registry: schemaOf(contributions), slug: 'baseline' })
/** A table whose module has to state a NULL rule for its column and one for its index. */
const unique = (owner: string, id: string): TableDefinition =>
  plain(owner, id, {
    columns: {
      code: column.text('code', { nullable: true, unique: `${id}_code_unique` }),
      note: column.text('note', { nullable: true }),
    },
    indexes: [index(`${id}_note_unique`, ['note'], { unique: true })],
  })
const rules = (ids: readonly string[]) => ({
  columnUniqueNulls: ids.map((table) => ({ table, column: 'code', nulls: 'distinct' as const })),
  indexUniqueNulls: ids.map((table) => ({
    table,
    index: `${table}_note_unique`,
    nulls: 'not-distinct' as const,
  })),
})
const home = plain('beta', 'b_first')
const movedStep = (tableId: string, contributions: readonly SchemaContribution[]): HandStep => ({
  slug: `p_${tableId}_owner`,
  edge: { kind: 'owner-metadata', tableId },
  registry: schemaOf(contributions),
})

describe('RFC-745 what a table takes along when its owner changes', () => {
  const added = plain('beta', 'b_new')
  const addedStep = (contributions: readonly SchemaContribution[]): HandStep => ({
    slug: 'p_b_new',
    edge: { kind: 'add-table', tableId: 'b_new' },
    registry: schemaOf(contributions),
  })

  test('its NULL rules stay with the old module, in their old place, until the table moves', () => {
    const names = ['a_first', 'moving', 'a_last']
    const before = moduleOf(
      'alpha',
      names.map((id) => unique('alpha', id)),
      rules(names),
    )
    const stay = ['a_first', 'a_last']
    const after = moduleOf(
      'alpha',
      stay.map((id) => unique('alpha', id)),
      rules(stay),
    )
    expectSplitsLikeByHand(
      baselineOf([before, moduleOf('beta', [home])]),
      [
        addedStep([before, moduleOf('beta', [home, added])]),
        movedStep('moving', [
          after,
          moduleOf('beta', [home, unique('beta', 'moving'), added], rules(['moving'])),
        ]),
      ],
      'p',
    )
  })

  test('its install rows stay with the old module, in their old place, until the table moves', () => {
    const rows = (ids: readonly string[]) => ({
      seeds: ids.map((table) => ({
        table,
        mode: 'install-only' as const,
        rows: [{ id: `${table}-seed` }],
      })),
    })
    const names = ['a_first', 'moving', 'a_last']
    const before = moduleOf(
      'alpha',
      names.map((id) => plain('alpha', id)),
      rows(names),
    )
    const stay = ['a_first', 'a_last']
    const after = moduleOf(
      'alpha',
      stay.map((id) => plain('alpha', id)),
      rows(stay),
    )
    expectSplitsLikeByHand(
      baselineOf([before, moduleOf('beta', [home])]),
      [
        addedStep([before, moduleOf('beta', [home, added])]),
        movedStep('moving', [
          after,
          moduleOf('beta', [home, plain('beta', 'moving'), added], rows(['moving'])),
        ]),
      ],
      'p',
    )
  })

  test('a table that gains a column and changes its owner takes the column first, still under the old owner', () => {
    const note = { note: column.text('note', { nullable: true }) }
    const others = [plain('alpha', 'a_first'), plain('alpha', 'a_last')] as const
    expectSplitsLikeByHand(
      baselineOf([
        moduleOf('alpha', [others[0], plain('alpha', 'moving'), others[1]]),
        moduleOf('beta', [home]),
      ]),
      [
        {
          slug: 'p_moving_note',
          edge: { kind: 'add-column', tableId: 'moving', column: 'note' },
          registry: schemaOf([
            moduleOf('alpha', [others[0], plain('alpha', 'moving', { columns: note }), others[1]]),
            moduleOf('beta', [home]),
          ]),
        },
        movedStep('moving', [
          moduleOf('alpha', others),
          moduleOf('beta', [home, plain('beta', 'moving', { columns: note })]),
        ]),
      ],
      'p',
    )
  })

  test('a module that loses its last table stays in its place until that table has moved', () => {
    const alpha = moduleOf('alpha', [plain('alpha', 'a_first')])
    expectSplitsLikeByHand(
      baselineOf([
        alpha,
        moduleOf('gone', [plain('gone', 'g_one'), plain('gone', 'g_two')]),
        moduleOf('beta', [home]),
      ]),
      [
        movedStep('g_two', [
          alpha,
          moduleOf('gone', [plain('gone', 'g_one')]),
          moduleOf('beta', [home, plain('beta', 'g_two')]),
        ]),
        movedStep('g_one', [
          alpha,
          moduleOf('beta', [home, plain('beta', 'g_two'), plain('beta', 'g_one')]),
        ]),
      ],
      'p',
    )
  })

  test('changed version numbers of modules and tables come in with the first version', () => {
    const later = plain('beta', 'b_later')
    const raised = moduleOf('beta', [{ ...home, version: 2 }, added], { version: 2 })
    expectSplitsLikeByHand(
      baselineOf([moduleOf('beta', [home])]),
      [
        addedStep([raised]),
        {
          slug: 'p_b_later',
          edge: { kind: 'add-table', tableId: 'b_later' },
          registry: schemaOf([{ ...raised, tables: [...raised.tables, later] }]),
        },
      ],
      'p',
    )
  })
})

// No published version brought a table with NULL rules or emptied a module, so the history above says nothing about these.
describe('RFC-745 a version in between names no table that is not there', () => {
  test('the NULL rules of a new table come with that table, and a list a module declares empty stays an empty list', () => {
    const empty = moduleOf('empty', [])
    const beta = (ids: readonly string[]) =>
      moduleOf('beta', [home, ...ids.map((id) => unique('beta', id))], {
        seeds: [],
        ...(ids.length ? rules(ids) : {}),
      })
    const step = (...ids: readonly string[]): HandStep => ({
      slug: `p_${ids.at(-1)}`,
      edge: { kind: 'add-table', tableId: ids.at(-1)! },
      registry: schemaOf([beta(ids), empty]),
    })
    expectSplitsLikeByHand(
      baselineOf([beta([]), empty]),
      [step('b_one'), step('b_one', 'b_two')],
      'p',
    )
  })
  test('a module leaves together with its last table and that table takes its NULL rules along, though another owner change still follows', () => {
    const stays = plain('alpha', 'a_first')
    const alpha = moduleOf('alpha', [stays, plain('alpha', 'a_moving')])
    const beta = (ids: readonly string[], ...rest: readonly TableDefinition[]) =>
      moduleOf('beta', [home, ...ids.map((id) => unique('beta', id)), ...rest], rules(ids))
    const both = ['g_two', 'g_one']
    expectSplitsLikeByHand(
      baselineOf([
        alpha,
        moduleOf(
          'gone',
          ['g_one', 'g_two'].map((id) => unique('gone', id)),
          rules(['g_one', 'g_two']),
        ),
        moduleOf('beta', [home]),
      ]),
      [
        movedStep('g_two', [
          alpha,
          moduleOf('gone', [unique('gone', 'g_one')], rules(['g_one'])),
          beta(['g_two']),
        ]),
        movedStep('g_one', [alpha, beta(both)]),
        movedStep('a_moving', [moduleOf('alpha', [stays]), beta(both, plain('beta', 'a_moving'))]),
      ],
      'p',
    )
  })
})

describe('RFC-745 the order of the versions', () => {
  const references = (id: string, ...targets: readonly string[]): TableDefinition =>
    plain('alpha', id, {
      columns: Object.fromEntries(
        targets.map((target) => [`to_${target}`, column.id(`to_${target}`, { nullable: true })]),
      ),
      foreignKeys: targets.map((target) =>
        foreignKey(`${id}_${target}_fk`, [`to_${target}`], target, ['id'], { onDelete: 'cascade' }),
      ),
    })
  const existing = plain('alpha', 'existing')
  const base = baselineOf([moduleOf('alpha', [existing])])
  const orderOf = (...tables: readonly TableDefinition[]): readonly string[] =>
    deriveSchemaBatch(schemaOf([moduleOf('alpha', tables)]), base, 'p').map(({ slug }) => slug)

  test('a referenced new table comes before the one declared in front of it', () => {
    expect(orderOf(existing, references('child', 'parent'), plain('alpha', 'parent'))).toEqual([
      'p_parent',
      'p_child',
    ])
  })
  test('three layers declared from the leaf up come out from the root down', () => {
    expect(
      orderOf(
        existing,
        references('leaf', 'middle', 'root'),
        references('middle', 'root'),
        references('root'),
      ),
    ).toEqual(['p_root', 'p_middle', 'p_leaf'])
  })
  test('a reference to itself or to an existing table changes nothing, and unrelated tables keep the declared order', () => {
    expect(
      orderOf(
        existing,
        plain('alpha', 'zeta'),
        references('own', 'own'),
        references('old', 'existing'),
        plain('alpha', 'abc'),
      ),
    ).toEqual(['p_zeta', 'p_own', 'p_old', 'p_abc'])
  })
  test('tables, then columns in their own order, then the index that uses one, then the owner', () => {
    const changed = plain('alpha', 'existing', {
      columns: {
        zulu: column.text('zulu', { nullable: true }),
        alfa: column.int('alfa', { default: 0 }),
      },
      indexes: [index('idx_existing_alfa', ['alfa'])],
    })
    const registry = schemaOf([
      moduleOf('alpha', [changed, plain('alpha', 'fresh')]),
      moduleOf('beta', [plain('beta', 'moved')]),
    ])
    const previous = baselineOf([moduleOf('alpha', [existing, plain('alpha', 'moved')])])
    const changes = deriveSchemaBatch(registry, previous, 'p')
    expect(changes).toEqual([
      { slug: 'p_fresh', edge: { kind: 'add-table', tableId: 'fresh' } },
      {
        slug: 'p_existing_zulu',
        edge: { kind: 'add-column', tableId: 'existing', column: 'zulu' },
      },
      {
        slug: 'p_existing_alfa',
        edge: { kind: 'add-column', tableId: 'existing', column: 'alfa' },
      },
      {
        slug: 'p_idx_existing_alfa',
        edge: { kind: 'add-index', tableId: 'existing', name: 'idx_existing_alfa' },
      },
      { slug: 'p_moved_owner', edge: { kind: 'owner-metadata', tableId: 'moved' } },
    ])
    const versions = splitSchemaBatch(registry, previous, changes)
    expect(versions.at(-1)!.contract.contract.digest).toBe(compileContract(registry).digest)
  })
})
