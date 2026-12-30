// RFC-745 group 2: what `--append-batch` writes, what it refuses, and that a failed write leaves the history untouched.
//
// The oracle for the files is `--append`, run once per change on declarations written by hand. A red refusal case means
// an author is no longer told which table or column is in the way and what to do, or files are left behind.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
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
import { canonicalSchemaJson } from '@/platform/persistence/schema/canonical'
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import type { SchemaExpression } from '@/platform/persistence/schema/expressions'
import {
  diskHistoryFiles,
  writeHistoryFiles,
  type HistoryFileOperations,
} from '@/platform/persistence/schema/history/artifactFiles'
import {
  generateHistoryBaseline,
  readSchemaHistory,
  runSchemaHistoryCommand,
  SCHEMA_HISTORY_USAGE,
} from '@/platform/persistence/schema/history/artifacts'
import { logicalMigrationVersion } from '@/platform/persistence/schema/history/logicalHistory'
import {
  SchemaHistoryError,
  type HistoryVersion,
  type SchemaEdge,
} from '@/platform/persistence/schema/history/types'
import { createSchemaRegistry, type SchemaRegistry } from '@/platform/persistence/schema/registry'
import { installTime, type InstallSeed } from '@/platform/persistence/schema/seeds'
import { resolvePostgresqlAdditiveRowBridge } from '@/platform/persistence/postgresqlMigrationSequence'
import {
  appendSchemaHistoryBatch,
  deriveSchemaBatch,
} from '../../../scripts/lib/schemaHistoryBatch'
import { schemaHistoryMain } from '../../../scripts/schema-history'
import {
  schemaOf,
  stepsOf,
  withNewTable,
  withoutTable,
  withTable,
  type HandStep,
} from './helpers/rfc745Batch'
import { withScopedEnv } from './helpers/scopedEnv'
import { withScopedSpy } from './helpers/scopedSpy'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
/** An empty place for a history; the staging directory lands beside it, inside the same temporary root. */
function historyDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), 'rfc745-batch-'))
  roots.push(root)
  const directory = join(root, 'epoch2')
  mkdirSync(directory)
  return directory
}
const stagingOf = (directory: string): string => join(directory, '..', '.epoch2.append-staging')
const filesIn = (directory: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    readdirSync(directory)
      .sort()
      .map((name) => [name, readFileSync(join(directory, name), 'utf8')]),
  )
function withBaseline(registry: SchemaRegistry): string {
  const directory = historyDirectory()
  generateHistoryBaseline(directory, registry)
  return directory
}
function refusal(run: () => unknown): SchemaHistoryError {
  try {
    run()
  } catch (error) {
    if (error instanceof SchemaHistoryError) return error
    throw error
  }
  throw new Error('nothing was refused')
}
async function cliRefusal(argv: readonly string[]): Promise<SchemaHistoryError> {
  try {
    await schemaHistoryMain(argv)
  } catch (error) {
    if (error instanceof SchemaHistoryError) return error
    throw error
  }
  throw new Error('nothing was refused')
}

const compare = (op: '>=' | '<>', value: number): SchemaExpression => ({
  kind: 'binary',
  op,
  left: { kind: 'column', name: 'amount' },
  right: { kind: 'literal', value },
})
const alpha = defineContribution('alpha')
const parents = alpha.table({
  id: 'parents',
  schemaSymbol: 'parents',
  retention: retention.business,
  columns: { id: column.id('id', { primary: true }), name: column.text('name') },
})
const items: TableDefinition = alpha.table({
  id: 'items',
  schemaSymbol: 'items',
  retention: retention.business,
  columns: {
    id: column.id('id', { primary: true }),
    parentId: column.id('parent_id', { nullable: true }),
    otherId: column.id('other_id', { nullable: true }),
    amount: column.int('amount', { default: 0 }),
    label: column.text('label', { default: 'Ready' }),
  },
  checks: [
    { name: 'items_amount', expression: compare('>=', 0) },
    { name: 'items_other_amount', expression: compare('<>', 7) },
  ],
  foreignKeys: [
    foreignKey('items_parent', ['parent_id'], 'parents', ['id'], { onDelete: 'cascade' }),
    foreignKey('items_other', ['other_id'], 'parents', ['id'], { onDelete: 'set null' }),
  ],
  indexes: [index('idx_items_label', ['label']), index('idx_items_amount', ['amount'])],
})
const notes: TableDefinition = defineContribution('beta').table({
  id: 'notes',
  schemaSymbol: 'notes',
  retention: retention.business,
  columns: {
    id: column.id('id', { primary: true }),
    parentId: column.id('parent_id'),
    body: column.text('body'),
  },
  foreignKeys: [
    foreignKey('notes_parent', ['parent_id'], 'parents', ['id'], { onDelete: 'cascade' }),
  ],
})
const newTable = (id: string, extra: Partial<TableDefinition> = {}): TableDefinition => ({
  ...defineContribution('beta').table({
    id,
    schemaSymbol: `symbol_${id}`,
    retention: retention.business,
    columns: { id: column.id('id', { primary: true }) },
  }),
  ...extra,
})
const linkedTable = (id: string, target: string): TableDefinition =>
  newTable(id, {
    columns: { id: column.id('id', { primary: true }), linkId: column.id('link_id') },
    foreignKeys: [foreignKey(`${id}_link`, ['link_id'], target, ['id'], { onDelete: 'cascade' })],
  })
const contributionsOf = (
  alphaTables: readonly TableDefinition[],
  betaTables: readonly TableDefinition[],
): readonly SchemaContribution[] => [
  { owner: 'alpha', version: 1, tables: alphaTables },
  { owner: 'beta', version: 1, tables: betaTables },
]
const declared = (
  alphaTables: readonly TableDefinition[] = [parents, items],
  betaTables: readonly TableDefinition[] = [notes],
): SchemaRegistry => schemaOf(contributionsOf(alphaTables, betaTables))
const base = declared()
const itemsWith = (change: Partial<TableDefinition>): SchemaRegistry =>
  declared([parents, { ...items, ...change }])
const itemsWithColumn = (property: string, added: TableDefinition['columns'][string]) =>
  itemsWith({ columns: { ...items.columns, [property]: added } })
const ownerMoved = (change: Partial<TableDefinition> = {}): SchemaRegistry =>
  declared([parents, items, { ...notes, owner: 'alpha', ...change }], [])

/** One change of each kind, in the order the command gives them. */
const fourKinds: readonly HandStep[] = stepsOf(base, [
  {
    slug: 'rfc900_extras',
    edge: { kind: 'add-table', tableId: 'extras' },
    edit: (registry) => withNewTable(registry, linkedTable('extras', 'parents')),
  },
  {
    slug: 'rfc900_items_note',
    edge: { kind: 'add-column', tableId: 'items', column: 'note' },
    edit: (registry) =>
      withTable(registry, 'items', (table) => ({
        ...table,
        columns: { ...table.columns, note: column.text('note', { default: 'none' }) },
      })),
  },
  {
    slug: 'rfc900_idx_items_note',
    edge: { kind: 'add-index', tableId: 'items', name: 'idx_items_note' },
    edit: (registry) =>
      withTable(registry, 'items', (table) => ({
        ...table,
        indexes: [...table.indexes, index('idx_items_note', ['note'])],
      })),
  },
  {
    slug: 'rfc900_notes_owner',
    edge: { kind: 'owner-metadata', tableId: 'notes' },
    edit: (registry) => withNewTable(withoutTable(registry, 'notes'), { ...notes, owner: 'alpha' }),
  },
])
function appendedOneByOne(steps: readonly HandStep[]): string {
  const directory = withBaseline(base)
  for (const { edge, slug, registry } of steps)
    runSchemaHistoryCommand(['--append', edge.kind, slug], { registry, directory })
  return directory
}

describe('RFC-745 --append-batch writes what repeated --append writes', () => {
  test('four changes of the four kinds: the same twelve files, and --check accepts them', () => {
    const registry = fourKinds.at(-1)!.registry
    const directory = withBaseline(base)
    const written = appendSchemaHistoryBatch({ directory, registry, slugPrefix: 'rfc900' })
    expect(written.map((path) => basename(path))).toEqual(
      fourKinds.flatMap(({ slug }, at) =>
        ['contract', 'sqlite-plan', 'postgresql-plan'].map(
          (suffix) => `${String(at + 1).padStart(4, '0')}_${slug}.${suffix}.json`,
        ),
      ),
    )
    expect(filesIn(directory)).toEqual(filesIn(appendedOneByOne(fourKinds)))
    expect(runSchemaHistoryCommand(['--check'], { registry, directory })).toEqual([])
    expect(existsSync(stagingOf(directory))).toBe(false)
  })
  test('one change alone: the same three files', () => {
    const steps = fourKinds.slice(0, 1)
    const directory = withBaseline(base)
    const { registry } = steps[0]!
    expect(appendSchemaHistoryBatch({ directory, registry, slugPrefix: 'rfc900' })).toHaveLength(3)
    expect(filesIn(directory)).toEqual(filesIn(appendedOneByOne(steps)))
  })
})

interface RefusalCase {
  readonly name: string
  readonly code: string
  readonly before?: SchemaRegistry
  readonly after: SchemaRegistry
  /** Whole parts of the message: the place with its table and column, and what to do. */
  readonly says: readonly string[]
}
const REBUILD = 'append rebuild-table on its own (not extend-only)'
const ONE_AT_A_TIME =
  '--append takes one change at a time: leave the refused changes (and what needs them) out of the declarations, run --append-batch for the rest, then put them back one at a time, each with its --append'
const { foreignKeys, checks, indexes } = items
const seededWith = (rows: readonly Readonly<Record<string, string>>[]): SchemaRegistry =>
  schemaOf([
    {
      owner: 'alpha',
      version: 1,
      tables: [parents, items],
      seeds: [{ table: 'parents', mode: 'install-only', rows }],
    },
    { owner: 'beta', version: 1, tables: [notes] },
  ])
/** `base` and the table `stamped`, one of whose columns can be set at installation. */
const stampedWith = (rows?: InstallSeed['rows']): SchemaRegistry => {
  const stamped = newTable('stamped', {
    columns: {
      id: column.id('id', { primary: true }),
      madeAt: column.epochMs('made_at'),
      note: column.text('note', { nullable: true }),
    },
  })
  return schemaOf([
    { owner: 'alpha', version: 1, tables: [parents, items] },
    {
      owner: 'beta',
      version: 1,
      tables: [notes, stamped],
      ...(rows ? { seeds: [{ table: 'stamped', mode: 'install-only', rows }] } : {}),
    },
  ])
}
/** The named columns of `items`, in the order given. */
const itemColumns = (...properties: readonly string[]): TableDefinition['columns'] =>
  Object.fromEntries(properties.map((property) => [property, items.columns[property]!]))
const labelBeforeAmount = itemColumns('id', 'parentId', 'otherId', 'label', 'amount')
const uniqueLabel = itemsWithColumn(
  'label',
  column.text('label', { default: 'Ready', unique: 'items_label' }),
)
const FIRST_GROUP: readonly RefusalCase[] = [
  {
    name: 'nothing changed',
    code: 'batch-empty',
    after: base,
    says: ['the declared schema equals version 0000', 'nothing to append'],
  },
  {
    name: 'only a version number changed',
    code: 'batch-empty',
    after: declared([{ ...parents, version: 2 }, items]),
    says: [
      'only version numbers or the contribution list changed',
      'no change kind records that alone; append it together with a table change',
    ],
  },
  {
    name: 'only the contribution list changed',
    code: 'batch-empty',
    after: schemaOf([
      ...contributionsOf([parents, items], [notes]),
      { owner: 'gamma', version: 1, tables: [] },
    ]),
    says: ['only version numbers or the contribution list changed'],
  },
  {
    name: 'another schema epoch',
    code: 'batch-unsupported',
    after: createSchemaRegistry(contributionsOf([parents, items], [notes])),
    says: ['schema epoch or contract version changed; no change kind records that; restore it'],
  },
  {
    name: 'a table is gone',
    code: 'batch-unsupported',
    after: declared([parents, items], []),
    says: ['table notes was removed; append retire-table on its own (not extend-only)'],
  },
  {
    name: 'an existing column changed',
    code: 'batch-unsupported',
    after: itemsWith({
      columns: { ...items.columns, label: column.text('label', { nullable: true }) },
    }),
    says: [`column items.label changed (default, nullable); ${REBUILD}`],
  },
  {
    name: 'an existing column became unique',
    code: 'batch-unsupported',
    after: uniqueLabel,
    says: [`column items.label changed (unique); ${REBUILD}`],
  },
  {
    name: 'an existing column is no longer unique',
    code: 'batch-unsupported',
    before: uniqueLabel,
    after: base,
    says: [`column items.label changed (unique); ${REBUILD}`],
  },
  {
    name: 'an existing column got another property name',
    code: 'batch-unsupported',
    after: itemsWith({
      columns: Object.fromEntries(
        Object.entries(items.columns).map(([property, entry]) => [
          property === 'label' ? 'title' : property,
          entry,
        ]),
      ),
    }),
    says: [`column items.label changed (property); ${REBUILD}`],
  },
  {
    name: 'an existing column is gone',
    code: 'batch-unsupported',
    after: declared(
      [parents, items],
      [
        {
          ...notes,
          columns: Object.fromEntries(
            Object.entries(notes.columns).filter(([property]) => property !== 'body'),
          ),
        },
      ],
    ),
    says: [`column notes.body was removed; ${REBUILD}`],
  },
  {
    name: 'a new column in front of an existing one',
    code: 'batch-unsupported',
    after: itemsWith({
      columns: { note: column.text('note', { nullable: true }), ...items.columns },
    }),
    says: ['column items.note is not last; declare it after the existing columns'],
  },
  {
    name: 'a new column right in front of the last existing one',
    code: 'batch-unsupported',
    after: itemsWith({
      columns: {
        ...itemColumns('id', 'parentId', 'otherId', 'amount'),
        note: column.text('note', { nullable: true }),
        ...itemColumns('label'),
      },
    }),
    says: ['column items.note is not last; declare it after the existing columns'],
  },
  {
    name: 'existing columns in another order',
    code: 'batch-unsupported',
    after: itemsWith({ columns: labelBeforeAmount }),
    says: [
      '1 change cannot be split',
      'column changed order: items.amount; keep the recorded column order (a new column goes last)',
    ],
  },
  {
    name: 'two pairs of existing columns changed places',
    code: 'batch-unsupported',
    after: itemsWith({ columns: itemColumns('id', 'otherId', 'parentId', 'label', 'amount') }),
    says: ['1 change cannot be split', 'column changed order: items.parent_id, items.amount; keep'],
  },
  {
    // The order has to be put back; the other field still has its own way out.
    name: 'existing columns in another order, beside another change of the same table',
    code: 'batch-unsupported',
    after: itemsWith({ columns: labelBeforeAmount, schemaSymbol: 'renamedItems' }),
    says: [
      '2 changes cannot be split',
      'column changed order: items.amount; keep the recorded column order (a new column goes last)',
      `table items changed in schemaSymbol; ${REBUILD}`,
    ],
  },
  {
    name: 'a new unique column',
    code: 'batch-unsupported',
    after: itemsWithColumn('code', column.text('code', { default: '', unique: 'items_code' })),
    says: [`column items.code is a key or unique; ${REBUILD}`],
  },
  {
    name: 'a new key column',
    code: 'batch-unsupported',
    after: itemsWith({
      columns: { ...items.columns, part: column.text('part', { primary: true }) },
      primaryKey: ['id', 'part'],
      migrationKey: ['id', 'part'],
    }),
    says: ['1 change cannot be split', `column items.part is a key or unique; ${REBUILD}`],
  },
  {
    name: 'a required column without a default',
    code: 'batch-unsupported',
    after: itemsWithColumn('note', column.text('note')),
    says: [
      'column items.note is required and has no default; make it nullable or give it a literal default',
    ],
  },
  {
    name: 'a required column whose default is null',
    code: 'batch-unsupported',
    after: itemsWithColumn('note', column.text('note', { default: null })),
    says: ['column items.note is required and has no default'],
  },
  {
    name: 'an existing table gains a foreign key',
    code: 'batch-unsupported',
    after: itemsWith({
      foreignKeys: [...foreignKeys, foreignKey('items_self', ['other_id'], 'items', ['id'])],
    }),
    says: ['foreign key items.items_self was added; append add-fk on its own (not extend-only)'],
  },
  {
    name: 'an existing table loses a foreign key',
    code: 'batch-unsupported',
    after: itemsWith({ foreignKeys: foreignKeys.slice(1) }),
    says: [`foreign key items.items_parent was removed; ${REBUILD}`],
  },
  {
    name: 'a foreign key acts differently on delete',
    code: 'batch-unsupported',
    after: itemsWith({
      foreignKeys: [
        foreignKey('items_parent', ['parent_id'], 'parents', ['id'], { onDelete: 'restrict' }),
        foreignKeys[1]!,
      ],
    }),
    says: ['1 change cannot be split', `foreign key items.items_parent changed; ${REBUILD}`],
  },
  {
    name: 'a new CHECK',
    code: 'batch-unsupported',
    after: itemsWith({
      checks: [...checks, { name: 'items_third', expression: compare('<>', 9) }],
    }),
    says: [`check items.items_third was added; ${REBUILD}`],
  },
  {
    name: 'a CHECK is gone',
    code: 'batch-unsupported',
    after: itemsWith({ checks: checks.slice(0, 1) }),
    says: [`check items.items_other_amount was removed; ${REBUILD}`],
  },
  {
    name: 'a CHECK says something else under its name',
    code: 'batch-unsupported',
    after: itemsWith({
      checks: [checks[0]!, { name: 'items_other_amount', expression: compare('<>', 8) }],
    }),
    says: [
      'check items.items_other_amount changed; append replace-check on its own (not extend-only)',
    ],
  },
  {
    name: 'a new unique index',
    code: 'batch-unsupported',
    after: itemsWith({
      indexes: [...indexes, index('items_label_unique', ['label'], { unique: true })],
    }),
    says: [
      'unique index items.items_label_unique is not extend-only; append add-index on its own (not extend-only)',
    ],
  },
  {
    name: 'an existing index changed',
    code: 'batch-unsupported',
    after: itemsWith({ indexes: [index('idx_items_label', ['label', 'amount']), indexes[1]!] }),
    says: [`index items.idx_items_label changed; ${REBUILD}`],
  },
  {
    name: 'an existing index is gone',
    code: 'batch-unsupported',
    after: itemsWith({ indexes: indexes.slice(1) }),
    says: [`index items.idx_items_label was removed; ${REBUILD}`],
  },
  {
    name: 'existing tables in another order, beside a new table',
    code: 'batch-unsupported',
    after: declared([items, parents], [notes, newTable('fresh')]),
    says: ['1 change cannot be split', 'table changed order: parents; keep the recorded order'],
  },
  {
    name: 'existing indexes in another order, beside a new column',
    code: 'batch-unsupported',
    after: itemsWith({
      indexes: [...indexes].reverse(),
      columns: { ...items.columns, note: column.text('note', { nullable: true }) },
    }),
    says: ['index changed order: items.idx_items_label; keep the recorded order'],
  },
  {
    name: 'existing foreign keys in another order',
    code: 'batch-unsupported',
    after: itemsWith({ foreignKeys: [...foreignKeys].reverse() }),
    says: ['foreign key changed order: items.items_parent; keep the recorded order'],
  },
  {
    name: 'existing CHECKs in another order',
    code: 'batch-unsupported',
    after: itemsWith({ checks: [...checks].reverse() }),
    says: ['check changed order: items.items_amount; keep the recorded order'],
  },
  {
    name: 'install rows of an existing table changed',
    code: 'batch-unsupported',
    before: seededWith([{ id: 'one', name: 'One' }]),
    after: seededWith([{ id: 'one', name: 'First' }]),
    says: ['install seeds of parents changed; append seed-delta on its own (not extend-only)'],
  },
  {
    name: 'a new table brings install rows',
    code: 'batch-unsupported',
    after: schemaOf([
      { owner: 'alpha', version: 1, tables: [parents, items] },
      {
        owner: 'beta',
        version: 1,
        tables: [notes, newTable('fresh')],
        seeds: [{ table: 'fresh', mode: 'install-only', rows: [{ id: 'one' }] }],
      },
    ]),
    says: [
      `new table fresh declares install seeds; leave them out, then append seed-delta on its own (not extend-only)\n${ONE_AT_A_TIME}`,
    ],
  },
  {
    name: 'a new table brings install rows with a value set at installation',
    code: 'batch-unsupported',
    after: stampedWith([{ id: 'one', made_at: installTime }]),
    says: [
      'new table stamped declares install seeds; leave them out, then append seed-delta on its own (not extend-only), with --edge <file>: a row has a value that is set at installation',
    ],
  },
  {
    name: 'an install row with a value set at installation is added',
    code: 'batch-unsupported',
    before: stampedWith([{ id: 'one', made_at: 1 }]),
    after: stampedWith([
      { id: 'one', made_at: 1 },
      { id: 'two', made_at: 1 },
      { id: 'three', made_at: installTime },
    ]),
    says: [
      'install seeds of stamped changed; append seed-delta on its own (not extend-only), with --edge <file>: a row has a value that is set at installation',
    ],
  },
  {
    // Only the changed rows count: the unchanged one is not written again. An empty value is known beforehand too.
    name: 'an install row is added beside one with a value set at installation',
    code: 'batch-unsupported',
    before: stampedWith([{ id: 'one', made_at: installTime }]),
    after: stampedWith([
      { id: 'one', made_at: installTime },
      { id: 'two', made_at: 1, note: null },
    ]),
    says: [
      `install seeds of stamped changed; append seed-delta on its own (not extend-only)\n${ONE_AT_A_TIME}`,
    ],
  },
  {
    name: 'a table with install rows is gone',
    code: 'batch-unsupported',
    before: stampedWith([{ id: 'one', made_at: 1 }]),
    after: base,
    says: [
      'table stamped was removed; its install seeds go first: append seed-delta, then append retire-table, each on its own (not extend-only)',
    ],
  },
  {
    name: 'other fields of an existing table changed',
    code: 'batch-unsupported',
    after: itemsWith({
      schemaSymbol: 'renamedItems',
      unique: [{ name: 'items_pair', columns: ['label', 'amount'], nulls: 'distinct' }],
    }),
    says: [`table items changed in schemaSymbol, unique; ${REBUILD}`],
  },
  {
    name: 'the row rules of an existing table changed',
    code: 'batch-unsupported',
    after: itemsWith({
      rowRules: [{ kind: 'appendOnly', table: 'items', errorCode: 'items-append-only' }],
    }),
    says: [`table items changed in rowRules; ${REBUILD}`],
  },
  {
    name: 'an existing table has another primary key',
    code: 'batch-unsupported',
    after: declared(undefined, [{ ...notes, primaryKey: ['id', 'parent_id'] }]),
    says: [`table notes changed in primaryKey; ${REBUILD}`],
  },
  {
    name: 'another migration key together with another owner',
    code: 'batch-unsupported',
    after: ownerMoved({ migrationKey: ['body'] }),
    says: [`table notes changed in migrationKey; ${REBUILD}`],
  },
  {
    name: 'retention, policy and lifecycle changed under the same owner',
    code: 'batch-unsupported',
    after: itemsWith({
      retention: retention.operational,
      migrationPolicy: 'DEFER',
      foreignKeys: [{ ...foreignKeys[0]!, lifecycle: 'Reviewed.' }, foreignKeys[1]!],
    }),
    says: [
      'table items changed in retention, migrationPolicy, foreignKeys.lifecycle without an owner change; append owner-metadata on its own; older PostgreSQL backups then stop restoring',
    ],
  },
  {
    name: 'new tables reference each other, a third only points at them',
    code: 'batch-unsupported',
    after: declared(undefined, [
      notes,
      linkedTable('outside', 'left'),
      linkedTable('left', 'right'),
      linkedTable('right', 'left'),
    ]),
    says: [
      '1 change cannot be split',
      'new tables reference each other: left, right; leave one foreign key out, then append add-fk on its own (not extend-only)',
    ],
  },
]

const EXPRESSION: SchemaExpression = {
  kind: 'call',
  name: 'length',
  args: [{ kind: 'literal', value: 'four' }],
}
const older = (label: string): string =>
  `version ${label} would stop older PostgreSQL backups from being restored: `
const contentReference = column.jsonText('body_ref', {
  nullable: true,
  document: { kind: 'content-ref', version: 1, inlineBytesColumn: 'body_bytes' },
})
const contentBytes = column.bytes('body_bytes', { nullable: true })
const referenceFirst = itemsWith({
  columns: { ...items.columns, bodyRef: contentReference, bodyBytes: contentBytes },
})
const requiredExpression = itemsWithColumn('size', column.int('size', { default: EXPRESSION }))
/** `mid` hands its only table over to `alpha`, gets a new one and moves behind `beta`. */
const moving: TableDefinition = { ...newTable('moving'), owner: 'mid' }
const beforeModuleMoved = schemaOf([
  { owner: 'alpha', version: 1, tables: [parents, items] },
  { owner: 'mid', version: 1, tables: [moving] },
  { owner: 'beta', version: 1, tables: [notes] },
])
const moduleMovedWith = (...tables: readonly TableDefinition[]): SchemaRegistry =>
  schemaOf([
    { owner: 'alpha', version: 1, tables: [parents, items, { ...moving, owner: 'alpha' }] },
    { owner: 'beta', version: 1, tables: [notes] },
    ...(tables.length ? [{ owner: 'mid', version: 1, tables }] : []),
  ])
const moduleMoved = moduleMovedWith({ ...newTable('fresh'), owner: 'mid' })
const notKept = { migrationPolicy: 'DEFER' } as const
const SECOND_GROUP: readonly RefusalCase[] = [
  {
    name: 'a version in the middle would not be a valid schema',
    code: 'batch-invalid-step',
    after: referenceFirst,
    says: [
      'version 0001 (p_items_body_ref, add-column items.body_ref) would not be a valid schema: ',
      'requires an inline bytes column',
      'declare what it depends on first, or append this change on its own',
    ],
  },
  {
    name: 'a required column with an expression default',
    code: 'batch-bridge',
    after: requiredExpression,
    says: [
      `${older('0001 (p_items_size)')}column items.size has an expression default; use a literal default, or make it nullable without one`,
    ],
  },
  {
    name: 'a nullable column with an expression default',
    code: 'batch-bridge',
    after: itemsWithColumn('size', column.int('size', { nullable: true, default: EXPRESSION })),
    says: [`${older('0001 (p_items_size)')}column items.size has an expression default`],
  },
  {
    name: 'an owner change that takes another retention along',
    code: 'batch-bridge',
    after: ownerMoved({ retention: retention.operational }),
    says: [
      `${older('0001 (p_notes_owner)')}table notes also changed retention; change only the owner`,
    ],
  },
  {
    name: 'an owner change that takes another migration policy along',
    code: 'batch-bridge',
    after: ownerMoved({ migrationPolicy: 'DEFER' }),
    says: [
      `${older('0001 (p_notes_owner)')}table notes also changed migrationPolicy; change only the owner`,
    ],
  },
  {
    name: 'an owner change that takes another foreign key lifecycle along',
    code: 'batch-bridge',
    after: ownerMoved({ foreignKeys: [{ ...notes.foreignKeys[0]!, lifecycle: 'Reviewed.' }] }),
    says: [
      `${older('0001 (p_notes_owner)')}table notes also changed foreignKeys.lifecycle; change only the owner`,
    ],
  },
  {
    // The version before it still holds the recorded values: otherwise the refusal would blame the innocent column.
    name: 'an owner change that takes the same three along, behind a change that can be split',
    code: 'batch-bridge',
    after: declared(
      [
        parents,
        {
          ...items,
          columns: { ...items.columns, note: column.text('note', { nullable: true }) },
        },
        {
          ...notes,
          owner: 'alpha',
          retention: retention.operational,
          migrationPolicy: 'DEFER',
          foreignKeys: [{ ...notes.foreignKeys[0]!, lifecycle: 'Reviewed.' }],
        },
      ],
      [],
    ),
    says: [
      `${older('0002 (p_notes_owner)')}table notes also changed retention, migrationPolicy, foreignKeys.lifecycle; change only the owner`,
    ],
  },
  {
    name: 'a new table that is not kept',
    code: 'batch-bridge',
    after: declared(undefined, [notes, newTable('fresh', { migrationPolicy: 'DEFER' })]),
    says: [
      `${older('0001 (p_fresh)')}new table fresh declares migrationPolicy DEFER; declare KEEP`,
    ],
  },
  {
    name: 'a column on a table that is not kept',
    code: 'batch-bridge',
    before: itemsWith(notKept),
    after: itemsWith({
      ...notKept,
      columns: { ...items.columns, note: column.text('note', { nullable: true }) },
    }),
    says: [
      `${older('0001 (p_items_note)')}add-column items.note: column addition requires an active KEEP table; if that is acceptable, append this change on its own with --append, which does not check older backups`,
    ],
  },
  {
    name: 'a module that changed its place hands its last table over and gets a new one',
    code: 'batch-bridge',
    before: beforeModuleMoved,
    after: moduleMoved,
    says: [
      `${older('0001 (p_fresh)')}add-table fresh: the recorded tables would stand in another order until the owner change comes; append the changes one by one with --append, owner changes first`,
    ],
  },
]

describe('RFC-745 --append-batch refuses the whole batch and writes nothing', () => {
  for (const { name, code, before = base, after, says } of [...FIRST_GROUP, ...SECOND_GROUP])
    test(name, () => {
      const directory = withBaseline(before)
      const files = filesIn(directory)
      const error = refusal(() =>
        appendSchemaHistoryBatch({ directory, registry: after, slugPrefix: 'p' }),
      )
      expect(error.code).toBe(code)
      for (const part of says) expect(error.message).toContain(part)
      // The way out through `--append` is only a way out once the other changes are taken away.
      if (code === 'batch-unsupported')
        expect(error.message.endsWith(ONE_AT_A_TIME)).toBe(
          says.some((part) => part.includes('; append ') || part.includes('then append ')),
        )
      expect(filesIn(directory)).toEqual(files)
      expect(existsSync(stagingOf(directory))).toBe(false)
    })

  test('every problem is in one message, one line each, in the declared order', () => {
    const directory = withBaseline(base)
    const files = filesIn(directory)
    const registry = declared(
      [parents, { ...items, columns: { ...items.columns, note: column.text('note') } }],
      [linkedTable('left', 'right'), linkedTable('right', 'left')],
    )
    const error = refusal(() => appendSchemaHistoryBatch({ directory, registry, slugPrefix: 'p' }))
    expect(error.code).toBe('batch-unsupported')
    expect(error.message.split('\n')).toEqual([
      'schema-history batch-unsupported: 3 changes cannot be split',
      '  column items.note is required and has no default; make it nullable or give it a literal default',
      '  new tables reference each other: left, right; leave one foreign key out, then append add-fk on its own (not extend-only)',
      '  table notes was removed; append retire-table on its own (not extend-only)',
      ONE_AT_A_TIME,
    ])
    expect(filesIn(directory)).toEqual(files)
  })
  test('another contract version is refused like another schema epoch', () => {
    const recorded = createHistoryVersion({ registry: base, slug: 'baseline' })
    const previous = structuredClone(recorded) as HistoryVersion
    Object.assign(previous.contract.contract, { contractVersion: 0 })
    const error = refusal(() => deriveSchemaBatch(base, previous, 'p'))
    expect([error.code, error.message]).toEqual([
      'batch-unsupported',
      'schema-history batch-unsupported: 1 change cannot be split\n  schema epoch or contract version changed; no change kind records that; restore it',
    ])
  })
  test('every version that older backups cannot reach is listed', () => {
    const directory = withBaseline(base)
    const registry = itemsWith({
      columns: {
        ...items.columns,
        size: column.int('size', { default: EXPRESSION }),
        note: column.text('note', { nullable: true }),
        width: column.int('width', { nullable: true, default: EXPRESSION }),
      },
    })
    const error = refusal(() => appendSchemaHistoryBatch({ directory, registry, slugPrefix: 'p' }))
    expect(error.code).toBe('batch-bridge')
    const lines = error.message.split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('version 0001 (p_items_size)')
    expect(lines[1]).toContain('version 0003 (p_items_width)')
  })
  test('the content bytes declared before their reference make both columns acceptable', () => {
    const directory = withBaseline(base)
    const registry = itemsWith({
      columns: { ...items.columns, bodyBytes: contentBytes, bodyRef: contentReference },
    })
    expect(appendSchemaHistoryBatch({ directory, registry, slugPrefix: 'p' })).toHaveLength(6)
  })

  test('an empty history asks for the baseline', () => {
    const directory = historyDirectory()
    const error = refusal(() =>
      appendSchemaHistoryBatch({ directory, registry: base, slugPrefix: 'p' }),
    )
    expect([error.code, error.message]).toEqual([
      'baseline-missing',
      'schema-history baseline-missing: run --baseline first',
    ])
    expect(readdirSync(directory)).toEqual([])
  })
  test('a name outside the slug rule is refused with the name, what is allowed and both ways out', () => {
    const directory = withBaseline(base)
    const files = filesIn(directory)
    const registry = declared(undefined, [notes, newTable('fresh')])
    const error = refusal(() =>
      appendSchemaHistoryBatch({ directory, registry, slugPrefix: 'RFC 900' }),
    )
    expect(error.code).toBe('slug')
    expect(error.message).toContain(
      'RFC 900_fresh; choose another prefix (lower-case letters and digits, joined by single _ or -), or name this change yourself with --append',
    )
    expect(filesIn(directory)).toEqual(files)
  })
  test('a present staging directory stops it before anything else', () => {
    const directory = withBaseline(base)
    mkdirSync(stagingOf(directory))
    const files = filesIn(directory)
    const registry = declared(undefined, [notes, newTable('fresh')])
    const error = refusal(() => appendSchemaHistoryBatch({ directory, registry, slugPrefix: 'p' }))
    expect(error.code).toBe('append-in-progress')
    expect(error.message).toContain('.epoch2.append-staging exists')
    expect(error.message).toContain('see docs/dev-gotchas.md')
    expect(filesIn(directory)).toEqual(files)
    expect(existsSync(stagingOf(directory))).toBe(true)
  })
})

// The refused change comes after the batch, not before it: a foreign key to a table no version has yet does not compile, and
// a CHECK on such a column is written without a complaint, until PostgreSQL refuses the statement.
describe('RFC-745 the way out a refusal prints leads to the end', () => {
  interface Follow {
    readonly name: string
    readonly before?: SchemaRegistry
    readonly refused: SchemaRegistry
    readonly says: string
    /** What `--append-batch` takes once the refused change is left out; absent where the text sends straight to `--append`. */
    readonly rest?: { readonly registry: SchemaRegistry; readonly files: number }
    /** Then one `--append` each. */
    readonly appends: readonly {
      readonly kind: SchemaEdge['kind']
      readonly registry: SchemaRegistry
      readonly edge?: SchemaEdge
    }[]
    /** What one version makes and a later one needs. */
    readonly uses?: { readonly made: RegExp; readonly needed: RegExp }
  }
  const withFresh = (change: Partial<TableDefinition> = {}): SchemaRegistry =>
    declared([parents, { ...items, ...change }], [notes, newTable('fresh')])
  const toFresh = withFresh({
    foreignKeys: [...foreignKeys, foreignKey('items_fresh', ['other_id'], 'fresh', ['id'])],
  })
  const scored = { ...items.columns, score: column.int('score', { default: 0 }) }
  const scoreChecked = itemsWith({
    columns: scored,
    checks: [
      ...checks,
      {
        name: 'items_score',
        expression: {
          kind: 'binary',
          op: '>=',
          left: { kind: 'column', name: 'score' },
          right: { kind: 'literal', value: 0 },
        },
      },
    ],
  })
  const coded = {
    ...items.columns,
    code: column.text('code', { default: '', unique: 'code_once' }),
  }
  const codeIndexed = withFresh({
    columns: coded,
    indexes: [...indexes, index('idx_items_code', ['code'])],
  })
  const noted = { ...items.columns, note: column.text('note', { nullable: true }) }
  const follows: readonly Follow[] = [
    {
      name: 'a foreign key to a table of the same batch',
      refused: toFresh,
      says: 'foreign key items.items_fresh was added; append add-fk on its own',
      rest: { registry: withFresh(), files: 3 },
      appends: [{ kind: 'add-fk', registry: toFresh }],
      uses: {
        made: /CREATE TABLE (?:"agent_workflow"\.)?"fresh"/,
        needed: /REFERENCES (?:"agent_workflow"\.)?"fresh"/,
      },
    },
    {
      name: 'a CHECK on a column of the same batch',
      refused: scoreChecked,
      says: 'check items.items_score was added; append rebuild-table on its own',
      rest: { registry: itemsWith({ columns: scored }), files: 3 },
      appends: [{ kind: 'rebuild-table', registry: scoreChecked }],
      uses: { made: /"score" (?:BIGINT|INTEGER) NOT NULL/, needed: /CHECK \(\("score" >= 0\)\)/ },
    },
    {
      // The index is not refused itself, but it needs the column that is: both stay out of the batch.
      name: 'a unique column and the index on it',
      refused: codeIndexed,
      says: 'column items.code is a key or unique; append rebuild-table on its own',
      rest: { registry: withFresh(), files: 3 },
      appends: [
        { kind: 'rebuild-table', registry: withFresh({ columns: coded }) },
        { kind: 'add-index', registry: codeIndexed },
      ],
      uses: {
        made: /"code" TEXT/,
        needed: /CREATE INDEX "idx_items_code" ON (?:"agent_workflow"\.)?"items" \("code"\)/,
      },
    },
    {
      name: 'a removed table whose install rows go first',
      before: stampedWith([{ id: 'one', made_at: 1 }]),
      refused: base,
      says: 'its install seeds go first: append seed-delta, then append retire-table',
      appends: [
        { kind: 'seed-delta', registry: stampedWith() },
        { kind: 'retire-table', registry: base },
      ],
    },
    {
      name: 'an install row with a value set at installation, stated in the --edge file',
      before: stampedWith([{ id: 'one', made_at: 1 }]),
      refused: stampedWith([
        { id: 'one', made_at: 1 },
        { id: 'two', made_at: installTime },
      ]),
      says: 'append seed-delta on its own (not extend-only), with --edge <file>',
      appends: [
        {
          kind: 'seed-delta',
          registry: stampedWith([
            { id: 'one', made_at: 1 },
            { id: 'two', made_at: installTime },
          ]),
          edge: {
            kind: 'seed-delta',
            tableId: 'stamped',
            upsert: [{ id: 'two', made_at: 5 }],
            remove: [],
          },
        },
      ],
    },
    {
      name: 'a column on a table that is not kept',
      before: itemsWith(notKept),
      refused: itemsWith({ ...notKept, columns: noted }),
      says: 'append this change on its own with --append, which does not check older backups',
      appends: [{ kind: 'add-column', registry: itemsWith({ ...notKept, columns: noted }) }],
    },
    {
      name: 'a module that changed its place: the owner change first',
      before: beforeModuleMoved,
      refused: moduleMoved,
      says: 'append the changes one by one with --append, owner changes first',
      appends: [
        { kind: 'owner-metadata', registry: moduleMovedWith() },
        { kind: 'add-table', registry: moduleMoved },
      ],
    },
  ]
  const followed = ({ before = base, rest, appends }: Follow): string => {
    const directory = withBaseline(before)
    if (rest)
      expect(
        appendSchemaHistoryBatch({ directory, registry: rest.registry, slugPrefix: 'p' }),
      ).toHaveLength(rest.files)
    for (const [at, { kind, registry, edge }] of appends.entries())
      runSchemaHistoryCommand(['--append', kind, `back_${at + 1}`], {
        registry,
        directory,
        ...(edge ? { explicitEdge: edge } : {}),
      })
    return directory
  }
  /** The lowest version whose statements say it. */
  const firstSaying = (directory: string, provider: string, words: RegExp): number =>
    Object.entries(filesIn(directory))
      .filter(([name]) => name.endsWith(`.${provider}-plan.json`))
      .findIndex(
        ([name, text]) =>
          !name.startsWith('0000_') &&
          (JSON.parse(text) as { readonly statements: readonly string[] }).statements.some(
            (statement) => words.test(statement),
          ),
      )

  for (const follow of follows)
    test(follow.name, () => {
      const { before = base, refused, says, rest, uses } = follow
      const error = refusal(() =>
        appendSchemaHistoryBatch({
          directory: withBaseline(before),
          registry: refused,
          slugPrefix: 'p',
        }),
      )
      expect(error.message).toContain(says)
      if (rest) expect(error.message).toEndWith(ONE_AT_A_TIME)
      const directory = followed(follow)
      expect(runSchemaHistoryCommand(['--check'], { registry: refused, directory })).toEqual([])
      if (uses)
        for (const provider of ['sqlite', 'postgresql']) {
          const made = firstSaying(directory, provider, uses.made)
          expect(made).toBeGreaterThan(0)
          expect(firstSaying(directory, provider, uses.needed)).toBeGreaterThan(made)
        }
    })

  test('with the owner change first, an older backup crosses every version; on a table that is not kept it does not', () => {
    const crossing = (name: string) => () => {
      const follow = follows.find((entry) => entry.name === name)!
      const versions = readSchemaHistory(followed(follow)).map(logicalMigrationVersion)
      for (const [index, to] of versions.slice(1).entries())
        resolvePostgresqlAdditiveRowBridge(
          { versions: [versions[index]!, to], head: to },
          {
            fromContractDigest: versions[index]!.contract.digest,
            toContractDigest: to.contract.digest,
          },
        )
    }
    expect(crossing('a module that changed its place: the owner change first')).not.toThrow()
    expect(crossing('a column on a table that is not kept')).toThrow('active KEEP table')
  })
  test('no single change takes columns in another order, so that refusal names no --append', () => {
    const directory = withBaseline(base)
    const registry = itemsWith({ columns: labelBeforeAmount })
    for (const kind of ['rebuild-table', 'add-column', 'replace-check', 'owner-metadata'])
      expect(() =>
        runSchemaHistoryCommand(['--append', kind, 'later'], { registry, directory }),
      ).toThrow(kind === 'rebuild-table' ? 'postgresql-column-order' : 'ambiguous-diff')
  })
  test('retire-table alone does not take a table with its install rows, so that refusal names both steps', () => {
    const directory = withBaseline(stampedWith([{ id: 'one', made_at: 1 }]))
    expect(() =>
      runSchemaHistoryCommand(['--append', 'retire-table', 'later'], { registry: base, directory }),
    ).toThrow('ambiguous-diff')
  })
})

/** A declaration module for `--registry`, beside the history. */
function registryModule(directory: string, registry: SchemaRegistry): string {
  const path = join(directory, '..', 'registry.ts')
  const source = join(import.meta.dir, '../src/platform/persistence/schema/registry.ts')
  writeFileSync(
    path,
    `import { createSchemaRegistry } from ${JSON.stringify(source)}\nexport const schemaRegistry = createSchemaRegistry(${JSON.stringify(registry.contributions)}, { schemaEpoch: 2 })\n`,
  )
  return path
}
const argvFor = (directory: string, registry: SchemaRegistry): readonly string[] => [
  '--registry',
  registryModule(directory, registry),
  '--directory',
  directory,
]
/** What a command prints up to its end, or up to the error it ends with. */
async function runOf(
  argv: readonly string[],
): Promise<{ readonly output: string; readonly error?: unknown }> {
  const lines: string[] = []
  return await withScopedSpy(async (spies) => {
    spies.spy(console, 'info').mockImplementation((...parts: unknown[]) => {
      lines.push(parts.join(' '))
    })
    try {
      await schemaHistoryMain(argv)
      return { output: lines.join('\n') }
    } catch (error) {
      return { output: lines.join('\n'), error }
    }
  })
}
async function printed(argv: readonly string[]): Promise<string> {
  const { output, error } = await runOf(argv)
  if (error !== undefined) throw error
  return output
}
const writtenIn = (directory: string): readonly string[] =>
  Object.keys(filesIn(directory)).filter((file) => !file.startsWith('0000_'))

describe('RFC-745 the command line', () => {
  const registry = fourKinds.at(-1)!.registry
  const NOTHING_LEFT = 'schema-history: registry head and artifacts match'

  test('--dry-run prints the list as JSON and nothing else, writes no file and never asks for PostgreSQL', async () => {
    const directory = withBaseline(base)
    const files = filesIn(directory)
    const argv = ['--append-batch', 'rfc900', '--dry-run', ...argvFor(directory, registry)]
    const expected = fourKinds.map(({ slug, edge }) => ({ slug, edge }))
    // Nothing listens on port 1: connecting would fail the command.
    const output = await withScopedEnv(
      { RFC745_UNREACHABLE_DATABASE: 'postgresql://nobody:none@127.0.0.1:1/none' },
      () => printed([...argv, '--postgresql-url-env', 'RFC745_UNREACHABLE_DATABASE']),
    )
    expect(JSON.parse(output)).toEqual(expected)
    // The named variable is not even read.
    expect(
      JSON.parse(await printed([...argv, '--postgresql-url-env', 'RFC745_ABSENT_VARIABLE'])),
    ).toEqual(expected)
    const optionFirst = ['--append-batch', '--dry-run', 'rfc900', ...argvFor(directory, registry)]
    expect(JSON.parse(await printed(optionFirst))).toEqual(expected)
    expect(filesIn(directory)).toEqual(files)
    expect(existsSync(stagingOf(directory))).toBe(false)
  })
  for (const { code, after } of [
    { code: 'batch-invalid-step', after: referenceFirst },
    { code: 'batch-bridge', after: requiredExpression },
    { code: 'batch-unsupported', after: declared([parents, items], []) },
  ])
    test(`--dry-run refuses what the real run refuses: ${code}`, async () => {
      const directory = withBaseline(base)
      const files = filesIn(directory)
      const argv = ['--append-batch', 'p', ...argvFor(directory, after)]
      const dry = await cliRefusal([...argv, '--dry-run'])
      const real = await cliRefusal(argv)
      expect(dry.code).toBe(code)
      expect(real.message).toBe(dry.message)
      expect(filesIn(directory)).toEqual(files)
    })
  test('--dry-run refuses while a staging directory is present, like the real run', async () => {
    const directory = withBaseline(base)
    mkdirSync(stagingOf(directory))
    const argv = ['--append-batch', 'rfc900', '--dry-run', ...argvFor(directory, registry)]
    expect((await cliRefusal(argv)).code).toBe('append-in-progress')
  })

  test('the real run prints the written files and what is left to do by hand', async () => {
    const directory = withBaseline(base)
    const output = await printed(['--append-batch', 'rfc900', ...argvFor(directory, registry)])
    for (const name of writtenIn(directory)) expect(output).toContain(join(directory, name))
    for (const step of [
      '--catalog --postgresql-url-env <variable>, once each against major 15, 16, 17, 18',
      'prettier --write',
      'seeds/epoch2/<version>.json',
      // Nothing turns red without the mapping entry, so only this line reminds of it.
      'per new table: its entry in packages/backend/tests/fixtures/release-upgrade/mapping-oracle.json and in packages/backend/src/bootstrap/targetSchemaRoster.json, and the table counts in packages/backend/tests/backup.test.ts and packages/backend/tests/rfc349-postgresql-provider-backup.test.ts',
      // That test lists every edge that adds no table, so an index has to be recorded there too.
      'per new column, index or owner change: the recorded edges in packages/backend/tests/rfc401-epoch2-history-bridge.test.ts',
      // Without a value for the new column the old rows are refused: a home of v0.19.2 comes out without them. The upgrade
      // matrix sees a wrong value only through the projection, and nothing sees that the projection is missing.
      'per new column on a table whose sources in packages/backend/src/bootstrap/targetSchemaRoster.json name a table of epoch 1: its value in the rule that converts those rows (a row that lacks a column is refused); the same value as a projection of the table in packages/backend/tests/fixtures/release-upgrade/mapping-oracle.json, with its check in packages/backend/tests/helpers/releaseUpgrade/projections.ts (no test turns red without them); if the table is under targetColumns in packages/backend/tests/fixtures/rfc395-column-destinations.json, also its entry there',
      // The registers of what came from epoch 1: a test stays red until each of these places is brought up to date.
      'per new column or index on a table whose definition in packages/backend/src/bootstrap/targetSchemaRoster.json is "reused": make it "target", enter every column the table had before in packages/backend/src/bootstrap/targetColumnDestinations.json, correct the number of reused tables in packages/backend/tests/rfc395-v2-generic-copy.test.ts, and settle its disposition in packages/backend/tests/architecture/rfc395-v1-frozen-source.test.ts',
      'per owner change: the table\'s owner in packages/backend/src/bootstrap/targetSchemaRoster.json and, if it has a row there, in design/RFC-395-database-target-schema-rebuild/table-mapping.md; if the roster marks its definition "reused", also its epoch-1 owner in ownerCorrections in packages/backend/tests/rfc395-r1-target-contract.test.ts',
      '--check',
    ])
      expect(output).toContain(step)
    const places = output.match(/(?:packages|design)\/[\w./-]+\.(?:json|ts|md)\b/g) ?? []
    expect(new Set(places).size).toBe(12)
    for (const place of places)
      expect([place, existsSync(join(import.meta.dir, '../../..', place))]).toEqual([place, true])
    expect(output).not.toContain(NOTHING_LEFT)
    // With a PostgreSQL address in the environment the run writes catalogs too, as --append does.
    const plans = Object.fromEntries(
      Object.entries(filesIn(directory)).filter(([name]) => !name.endsWith('-catalog.json')),
    )
    expect(plans).toEqual(filesIn(appendedOneByOne(fourKinds)))
    expect(await printed(['--check', ...argvFor(directory, registry)])).toBe(NOTHING_LEFT)
  })

  test('a PostgreSQL variable that is named but not set stops the batch before it writes', async () => {
    const directory = withBaseline(base)
    const files = filesIn(directory)
    const argv = ['--append-batch', 'rfc900', ...argvFor(directory, registry)]
    const { output, error } = await withScopedEnv({ RFC745_NOT_SET: undefined }, () =>
      runOf([...argv, '--postgresql-url-env', 'RFC745_NOT_SET']),
    )
    expect(error).toEqual(new Error('missing RFC745_NOT_SET'))
    expect(output).toBe('')
    expect(filesIn(directory)).toEqual(files)
  })

  // The files are there although the command failed, and the next run finds nothing left to append.
  for (const { command, declaration, files } of [
    { command: ['--append-batch', 'rfc900'], declaration: registry, files: 12 },
    {
      command: ['--append', 'add-table', 'rfc900_extras'],
      declaration: fourKinds[0]!.registry,
      files: 3,
    },
  ])
    test(`${command[0]} names the written files before it fails on a PostgreSQL it cannot reach`, async () => {
      const directory = withBaseline(base)
      // Nothing listens on port 1.
      const { output, error } = await withScopedEnv(
        { RFC745_UNREACHABLE_DATABASE: 'postgresql://nobody:none@127.0.0.1:1/none' },
        () =>
          runOf([
            ...command,
            ...argvFor(directory, declaration),
            '--postgresql-url-env',
            'RFC745_UNREACHABLE_DATABASE',
          ]),
      )
      expect(error).toBeInstanceOf(Error)
      const written = writtenIn(directory)
      expect(written).toHaveLength(files)
      for (const name of written) expect(output).toContain(join(directory, name))
      expect(output.includes('still to do for these versions:')).toBe(
        command[0] === '--append-batch',
      )
    })

  test('wrong arguments answer with the one usage line, which names the new command', async () => {
    const directory = withBaseline(base)
    const files = filesIn(directory)
    const common = argvFor(directory, registry)
    expect(SCHEMA_HISTORY_USAGE).toContain('--append-batch <slugPrefix> [--dry-run]')
    for (const argv of [
      ['--append-batch'],
      ['--append-batch', '--dry-run'],
      ['--append-batch', 'one', 'two'],
      ['--append-batch', 'one', '--other'],
      ['--append-batch', 'one', '--edge', 'edge.json'],
      ['--append', 'add-table', 'one', '--dry-run'],
      ['--check', '--dry-run'],
      [],
    ]) {
      const error = await cliRefusal([...argv, ...common])
      expect(error.code).toBe('usage')
      expect(error.message).toContain(SCHEMA_HISTORY_USAGE)
    }
    expect(filesIn(directory)).toEqual(files)
  })
})

describe('RFC-745 a set of history files is written whole or not at all', () => {
  test('--baseline and --append still write each artifact as its canonical text, under the same names', () => {
    const { edge, slug, registry } = fourKinds[0]!
    const first = createHistoryVersion({ registry: base, slug: 'baseline' })
    const second = createHistoryVersion({ registry, slug, previous: first, edge })
    expect(filesIn(appendedOneByOne(fourKinds.slice(0, 1)))).toEqual(
      Object.fromEntries(
        [
          { stem: '0000_baseline', version: first },
          { stem: '0001_rfc900_extras', version: second },
        ].flatMap(({ stem, version }) => [
          [`${stem}.contract.json`, canonicalSchemaJson(version.contract)],
          [`${stem}.sqlite-plan.json`, canonicalSchemaJson(version.sqlite)],
          [`${stem}.postgresql-plan.json`, canonicalSchemaJson(version.postgresql)],
        ]),
      ),
    )
  })

  const files = ['a', 'b', 'c'].map((name) => ({ name: `0001_set.${name}.json`, text: name }))
  /** The history the three files continue: what `occupied` puts there. */
  const kept = ['0000_kept.json']
  const failingAt = (step: 'write' | 'rename', call: number): HistoryFileOperations => {
    let calls = 0
    return {
      ...diskHistoryFiles,
      [step]: (first: string, second: string) => {
        calls += 1
        if (calls === call) throw new Error(`${step} failed`)
        diskHistoryFiles[step](first, second)
      },
    }
  }
  const occupied = (): string => {
    const directory = historyDirectory()
    writeFileSync(join(directory, '0000_kept.json'), 'kept')
    return directory
  }

  test('all files are staged before the first one moves, they arrive in the given order, and the staging directory is gone', () => {
    const directory = occupied()
    const steps: string[] = []
    const paths = writeHistoryFiles(directory, kept, files, {
      ...diskHistoryFiles,
      write: (path, text) => {
        steps.push(`write ${basename(path)}`)
        diskHistoryFiles.write(path, text)
      },
      rename: (from, to) => {
        steps.push(`rename ${basename(to)}`)
        diskHistoryFiles.rename(from, to)
      },
    })
    expect(steps).toEqual([
      ...files.map((file) => `write ${file.name}`),
      ...files.map((file) => `rename ${file.name}`),
    ])
    expect(paths).toEqual(files.map((file) => join(directory, file.name)))
    expect(readdirSync(join(directory, '..'))).toEqual(['epoch2'])
  })
  for (const [step, call] of [
    ['write', 2],
    ['rename', 3],
  ] as const)
    test(`an error in ${step} number ${call} leaves only what was there before`, () => {
      const directory = occupied()
      expect(() => writeHistoryFiles(directory, kept, files, failingAt(step, call))).toThrow(
        `${step} failed`,
      )
      expect(filesIn(directory)).toEqual({ '0000_kept.json': 'kept' })
      expect(readdirSync(join(directory, '..'))).toEqual(['epoch2'])
    })
  test('a file that cannot be removed again neither hides the first error nor keeps the others there', () => {
    const directory = occupied()
    const operations = failingAt('rename', 3)
    expect(() =>
      writeHistoryFiles(directory, kept, files, {
        ...operations,
        remove: (path) => {
          if (basename(path) === files[0]!.name) throw new Error('remove failed')
          diskHistoryFiles.remove(path)
        },
      }),
    ).toThrow('rename failed')
    expect(filesIn(directory)).toEqual({ '0000_kept.json': 'kept', [files[0]!.name]: 'a' })
    expect(existsSync(stagingOf(directory))).toBe(false)
  })
  test('an error that is not "it exists" is passed on when the staging directory is made', () => {
    const directory = occupied()
    expect(() =>
      writeHistoryFiles(directory, kept, files, {
        ...diskHistoryFiles,
        createDirectory: () => {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
        },
      }),
    ).toThrow('no space left on device')
    expect(filesIn(directory)).toEqual({ '0000_kept.json': 'kept' })
    expect(readdirSync(join(directory, '..'))).toEqual(['epoch2'])
  })
  test('a file that is already there is never replaced', () => {
    const directory = occupied()
    writeFileSync(join(directory, files[1]!.name), 'earlier')
    const before = filesIn(directory)
    const error = refusal(() =>
      writeHistoryFiles(directory, [...kept, files[1]!.name], files, diskHistoryFiles),
    )
    expect([error.code, error.message]).toEqual([
      'immutable-artifact',
      'schema-history immutable-artifact: 0001_set',
    ])
    expect(filesIn(directory)).toEqual(before)
    expect(existsSync(stagingOf(directory))).toBe(false)
  })
  test('a second run that creates the staging directory first wins', () => {
    const directory = occupied()
    const error = refusal(() =>
      writeHistoryFiles(directory, kept, files, {
        ...diskHistoryFiles,
        createDirectory: (path) => {
          mkdirSync(path)
          diskHistoryFiles.createDirectory(path)
        },
      }),
    )
    expect(error.code).toBe('append-in-progress')
    // It belongs to the other run: not removed here.
    expect(existsSync(stagingOf(directory))).toBe(true)
    expect(filesIn(directory)).toEqual({ '0000_kept.json': 'kept' })
  })

  for (const [what, derivedFrom] of [
    ['one file more', []],
    ['one file less', [...kept, '0001_gone.json']],
    ['as many files, one under another name', ['0000_other.json']],
  ] as const)
    test(`a history that by now holds ${what} is not continued`, () => {
      const directory = occupied()
      const error = refusal(() =>
        writeHistoryFiles(directory, derivedFrom, files, diskHistoryFiles),
      )
      expect(error.code).toBe('history-changed')
      expect(filesIn(directory)).toEqual({ '0000_kept.json': 'kept' })
      expect(existsSync(stagingOf(directory))).toBe(false)
    })

  /**
   * Another run may finish at any moment after this one has read the history. It is stood in for by its files, which arrive
   * at two moments: while this run derives its own, and just before this run makes the staging directory.
   */
  const lateRuns: readonly {
    readonly command: string
    readonly start: () => string
    readonly theirs: () => string
    readonly registry: SchemaRegistry
    readonly run: (directory: string, registry: SchemaRegistry) => unknown
  }[] = [
    {
      command: '--append-batch',
      start: () => withBaseline(base),
      theirs: () => appendedOneByOne(fourKinds.slice(0, 1)),
      registry: fourKinds.at(-1)!.registry,
      run: (directory, registry) =>
        appendSchemaHistoryBatch({ directory, registry, slugPrefix: 'later' }),
    },
    {
      command: '--append',
      start: () => withBaseline(base),
      theirs: () => appendedOneByOne(fourKinds.slice(0, 1)),
      registry: fourKinds[0]!.registry,
      run: (directory, registry) =>
        runSchemaHistoryCommand(['--append', 'add-table', 'later'], { registry, directory }),
    },
    {
      command: '--baseline',
      start: historyDirectory,
      theirs: () => withBaseline(base),
      registry: base,
      run: (directory, registry) =>
        runSchemaHistoryCommand(['--baseline', 'later'], { registry, directory }),
    },
  ]
  const putInto = (directory: string, arriving: Readonly<Record<string, string>>): void => {
    for (const [name, text] of Object.entries(arriving)) writeFileSync(join(directory, name), text)
  }
  const overtaken = async ({
    start,
    theirs,
    registry,
    run,
  }: (typeof lateRuns)[number]): Promise<{
    readonly directory: string
    readonly theirs: Readonly<Record<string, string>>
    readonly error: SchemaHistoryError
  }> => {
    const directory = start()
    const finished = filesIn(theirs())
    const { createDirectory } = diskHistoryFiles
    const error = await withScopedSpy((spies) => {
      spies.spy(diskHistoryFiles, 'createDirectory').mockImplementation((path) => {
        putInto(directory, finished)
        createDirectory(path)
      })
      return refusal(() => run(directory, registry))
    })
    return { directory, theirs: finished, error }
  }
  for (const late of lateRuns)
    test(`${late.command} writes nothing when another run finished after it read the history`, async () => {
      const { directory, theirs, error } = await overtaken(late)
      expect([error.code, error.message]).toEqual([
        'history-changed',
        `schema-history history-changed: ${directory} changed while this run was working, so nothing was written; run the command again`,
      ])
      expect(filesIn(directory)).toEqual(theirs)
      expect(readdirSync(join(directory, '..'))).toEqual(['epoch2'])
    })
  /** The declarations are read only to derive, when the history has been read: `arrive` comes in at that moment. */
  const whenFirstRead = (registry: SchemaRegistry, arrive: () => void): SchemaRegistry => {
    let read = false
    return new Proxy(registry, {
      get: (target, key, receiver) => {
        if (!read) {
          read = true
          arrive()
        }
        return Reflect.get(target, key, receiver) as unknown
      },
    })
  }
  for (const { command, start, theirs, registry, run } of lateRuns)
    test(`${command} writes nothing when another run finishes while it derives`, () => {
      const directory = start()
      const finished = filesIn(theirs())
      const arriving = whenFirstRead(registry, () => putInto(directory, finished))
      expect(refusal(() => run(directory, arriving)).code).toBe('history-changed')
      expect(filesIn(directory)).toEqual(finished)
      expect(readdirSync(join(directory, '..'))).toEqual(['epoch2'])
    })
  test('run again, the batch continues the history the other run left', async () => {
    const batch = lateRuns[0]!
    const { directory, theirs } = await overtaken(batch)
    expect(batch.run(directory, batch.registry)).toHaveLength(9)
    expect(filesIn(directory)).toMatchObject(theirs)
    expect(runSchemaHistoryCommand(['--check'], { registry: batch.registry, directory })).toEqual(
      [],
    )
  })

  // Both commands also look for a staging directory before they read, so only a failing step shows who writes.
  test('--append and --baseline write through it: a failed rename leaves nothing of either', async () => {
    const directory = withBaseline(base)
    const before = filesIn(directory)
    const empty = historyDirectory()
    const { edge, slug, registry } = fourKinds[0]!
    await withScopedSpy((spies) => {
      spies.spy(diskHistoryFiles, 'rename').mockImplementation(() => {
        throw new Error('rename failed')
      })
      expect(() =>
        runSchemaHistoryCommand(['--append', edge.kind, slug], { registry, directory }),
      ).toThrow('rename failed')
      expect(() =>
        runSchemaHistoryCommand(['--baseline', 'first'], { registry: base, directory: empty }),
      ).toThrow('rename failed')
    })
    expect(filesIn(directory)).toEqual(before)
    for (const place of [directory, empty])
      expect(readdirSync(join(place, '..'))).toEqual(['epoch2'])
    expect(readdirSync(empty)).toEqual([])
  })
})

describe('RFC-745 what a killed run leaves is recognised', () => {
  const registry = fourKinds.at(-1)!.registry
  /** A history cut after `kept` of the batch's files, with the staging directory the run did not remove. */
  function cutAfter(kept: number): string {
    const directory = withBaseline(base)
    const whole = filesIn(appendedOneByOne(fourKinds))
    const order = ['contract', 'sqlite-plan', 'postgresql-plan']
    const moved = fourKinds
      .flatMap(({ slug }, at) =>
        order.map((suffix) => `${String(at + 1).padStart(4, '0')}_${slug}.${suffix}.json`),
      )
      .slice(0, kept)
    for (const name of moved) writeFileSync(join(directory, name), whole[name]!)
    mkdirSync(stagingOf(directory))
    return directory
  }
  const check = (directory: string) => () =>
    runSchemaHistoryCommand(['--check'], { registry, directory })
  const rerun = (directory: string) => () =>
    appendSchemaHistoryBatch({ directory, registry, slugPrefix: 'rfc900' })

  // Where the run stopped decides what reading the history says; the refusal must not depend on it.
  for (const kept of [0, 4, 6, 12])
    test(`the single-version commands refuse it the same way: ${kept} of 12 files moved`, () => {
      const directory = cutAfter(kept)
      const before = filesIn(directory)
      const { edge } = fourKinds[0]!
      for (const argv of [
        ['--append', edge.kind, 'later'],
        ['--baseline', 'later'],
      ])
        expect(refusal(() => runSchemaHistoryCommand(argv, { registry, directory })).code).toBe(
          'append-in-progress',
        )
      expect(filesIn(directory)).toEqual(before)
    })
  test('stopped while staging: the head is missing', () => {
    const directory = cutAfter(0)
    expect(refusal(check(directory)).code).toBe('registry-head-mismatch')
    expect(refusal(rerun(directory)).code).toBe('append-in-progress')
  })
  test('stopped inside a version: its contract is there, a plan is not', () => {
    const directory = cutAfter(4)
    expect(refusal(check(directory)).code).toBe('artifact-missing')
    expect(refusal(rerun(directory)).code).toBe('append-in-progress')
  })
  test('stopped between two versions: the head is missing', () => {
    const directory = cutAfter(6)
    expect(refusal(check(directory)).code).toBe('registry-head-mismatch')
    expect(refusal(rerun(directory)).code).toBe('append-in-progress')
  })
  test('stopped before the staging directory was removed: the history is whole, the next write is refused', () => {
    const directory = cutAfter(12)
    expect(check(directory)()).toEqual([])
    expect(refusal(rerun(directory)).code).toBe('append-in-progress')
    rmSync(stagingOf(directory), { recursive: true })
    expect(refusal(rerun(directory)).code).toBe('batch-empty')
  })
})
