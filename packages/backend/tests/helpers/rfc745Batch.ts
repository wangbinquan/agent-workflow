// RFC-745: declarations written by hand, one per version, that the command's own splitting is compared with.
// Every step edits the declaration of the step before it, the way an author repeats `--append`.
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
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
import { createHistoryVersion } from '@/platform/persistence/schema/history/compiler'
import type { HistoryVersion, SchemaEdge } from '@/platform/persistence/schema/history/types'
import { createSchemaRegistry, type SchemaRegistry } from '@/platform/persistence/schema/registry'

export const schemaOf = (contributions: readonly SchemaContribution[]): SchemaRegistry =>
  createSchemaRegistry(contributions, { schemaEpoch: 2 })

export interface HandStep {
  readonly slug: string
  readonly edge: SchemaEdge
  readonly registry: SchemaRegistry
}
/** The versions repeated `--append` makes of the steps. */
export function versionsByHand(
  previous: HistoryVersion,
  steps: readonly HandStep[],
): readonly HistoryVersion[] {
  const versions: HistoryVersion[] = []
  for (const step of steps)
    versions.push(createHistoryVersion({ ...step, previous: versions.at(-1) ?? previous }))
  return versions
}

interface HandEdit {
  readonly slug: string
  readonly edge: SchemaEdge
  readonly edit: (registry: SchemaRegistry) => SchemaRegistry
}
/** The declaration after each edit. */
export function stepsOf(base: SchemaRegistry, edits: readonly HandEdit[]): readonly HandStep[] {
  let registry = base
  return edits.map(({ slug, edge, edit }) => {
    registry = edit(registry)
    return { slug, edge, registry }
  })
}

/** At the end of its owner's tables; a new owner comes last. */
export function withNewTable(registry: SchemaRegistry, table: TableDefinition): SchemaRegistry {
  const known = registry.contributions.some((entry) => entry.owner === table.owner)
  return schemaOf([
    ...registry.contributions.map((entry) =>
      entry.owner === table.owner ? { ...entry, tables: [...entry.tables, table] } : entry,
    ),
    ...(known ? [] : [{ owner: table.owner, version: 1, tables: [table] }]),
  ])
}
export function withTable(
  registry: SchemaRegistry,
  id: string,
  change: (table: TableDefinition) => TableDefinition,
): SchemaRegistry {
  return schemaOf(
    registry.contributions.map((entry) => ({
      ...entry,
      tables: entry.tables.map((table) => (table.id === id ? change(table) : table)),
    })),
  )
}
export function withoutTable(registry: SchemaRegistry, id: string): SchemaRegistry {
  return schemaOf(
    registry.contributions.map((entry) => ({
      ...entry,
      tables: entry.tables.filter((table) => table.id !== id),
    })),
  )
}

const parents = defineContribution('task-execution').table({
  id: 'batch_parents',
  schemaSymbol: 'batchParents',
  retention: retention.business,
  columns: { id: column.id('id', { primary: true }), name: column.text('name') },
})
// `memory` is declared before `task-execution`: this table stands in front of the one it references.
const children = defineContribution('memory').table({
  id: 'batch_children',
  schemaSymbol: 'batchChildren',
  retention: retention.business,
  columns: { id: column.id('id', { primary: true }), parentId: column.id('parent_id') },
  foreignKeys: [
    foreignKey('batch_children_parent', ['parent_id'], 'batch_parents', ['id'], {
      onDelete: 'cascade',
    }),
  ],
})
const tree = defineContribution('batch-module').table({
  id: 'batch_tree',
  schemaSymbol: 'batchTree',
  retention: retention.operational,
  columns: {
    id: column.id('id', { primary: true }),
    parentId: column.id('parent_id', { nullable: true }),
  },
  foreignKeys: [
    foreignKey('batch_tree_parent', ['parent_id'], 'batch_tree', ['id'], { onDelete: 'set null' }),
  ],
})
const addTable = (table: TableDefinition): HandEdit => ({
  slug: `rfc745_${table.id}`,
  edge: { kind: 'add-table', tableId: table.id },
  edit: (registry) => withNewTable(registry, table),
})
const noteColumn = (tableId: string): HandEdit => ({
  slug: `rfc745_${tableId}_batch_note`,
  edge: { kind: 'add-column', tableId, column: 'batch_note' },
  edit: (registry) =>
    withTable(registry, tableId, (table) => ({
      ...table,
      columns: { ...table.columns, batchNote: column.text('batch_note', { nullable: true }) },
    })),
})
const noteIndex = (tableId: string, partial: boolean): HandEdit => {
  const name = `idx_${tableId}_batch_note`
  return {
    slug: `rfc745_${name}`,
    edge: { kind: 'add-index', tableId, name },
    edit: (registry) =>
      withTable(registry, tableId, (table) => ({
        ...table,
        indexes: [
          ...table.indexes,
          index(
            name,
            ['batch_note'],
            partial
              ? {
                  where: {
                    kind: 'unary',
                    op: 'IS NOT NULL',
                    value: { kind: 'column', name: 'batch_note' },
                  },
                }
              : {},
          ),
        ],
      })),
  }
}
const ownerChange = (tableId: string, owner: string): HandEdit => ({
  slug: `rfc745_${tableId}_owner`,
  edge: { kind: 'owner-metadata', tableId },
  edit: (registry) => {
    const table = registry.tables.find((entry) => entry.id === tableId)!
    return withNewTable(withoutTable(registry, tableId), { ...table, owner })
  },
})

/** On the live declaration: three new tables, two columns, two indexes and an owner, in the command's order. */
export const LIVE_BATCH: readonly HandEdit[] = [
  addTable(parents),
  addTable(children),
  addTable(tree),
  noteColumn('cached_repos'),
  noteColumn('tasks'),
  noteIndex('cached_repos', false),
  noteIndex('tasks', true),
  ownerChange('task_archive_audit', 'system-operations'),
]
/** One change of each kind. */
export const LIVE_BATCH_OF_KINDS: readonly HandEdit[] = [
  addTable(parents),
  noteColumn('cached_repos'),
  noteIndex('cached_repos', false),
  ownerChange('task_archive_audit', 'system-operations'),
]
/** The same edits on the live declaration, one step each. */
export const liveSteps = (edits: readonly HandEdit[]): readonly HandStep[] =>
  stepsOf(persistenceSchema, edits)
