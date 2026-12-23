// RFC-401 / RFC-615 — the additive row bridge over the epoch-2 schema history: whether rows written under an older
// version (a backup, an interrupted provider move) go into a newer one as they are.
// This module never opens a database. The epoch-1 chain of upgrade steps, with its replay and its own bridges, is the
// frozen copy under `migration/legacy/`.

import type { SchemaEdge } from './schema/history/types'
import type { PostgresqlSchemaPlan } from './schema/postgresqlPlan'
import {
  canonicalSchemaJson,
  createCanonicalFragmentCache,
  digestSchemaContract,
  withCanonicalFragmentCache,
  type LogicalColumnContract,
  type LogicalSchemaContract,
  type LogicalTableContract,
} from './schemaContract'

export interface PostgresqlMigrationVersion {
  readonly contract: LogicalSchemaContract
  readonly plan: PostgresqlSchemaPlan
  /** RFC-401: the version's single reviewed edge (null at the baseline). */
  readonly schemaEdge?: SchemaEdge | null
}

export interface PostgresqlMigrationHistory {
  readonly versions: readonly PostgresqlMigrationVersion[]
  readonly head: PostgresqlMigrationVersion
}

class PostgresqlMigrationSequenceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PostgresqlMigrationSequenceError'
  }
}

function requireSequence(condition: unknown, message: string): asserts condition {
  if (!condition) throw new PostgresqlMigrationSequenceError(message)
}

function exact(actual: unknown, expected: unknown, message: string): void {
  requireSequence(canonicalSchemaJson(actual) === canonicalSchemaJson(expected), message)
}

type LogicalSchemaPayload = Omit<LogicalSchemaContract, 'digest'>

function contractPayload(contract: LogicalSchemaPayload & { readonly digest?: string }) {
  const { digest: _digest, ...payload } = contract
  return payload
}

function rowTableContract(table: LogicalTableContract) {
  const { indexes: _indexes, ...row } = table
  return row
}
type RowTableContract = ReturnType<typeof rowTableContract>
type RowContract = Omit<LogicalSchemaPayload, 'tables'> & {
  readonly tables: readonly RowTableContract[]
}

/** RFC-615: a bridge owns these projections for one synchronous call only. */
function createRowContractProjection() {
  const contracts = new WeakMap<LogicalSchemaPayload, RowContract>()
  const tables = new WeakMap<LogicalTableContract, RowTableContract>()
  return (contract: LogicalSchemaPayload): RowContract => {
    const known = contracts.get(contract)
    if (known !== undefined) return known
    const projected = {
      ...contractPayload(contract),
      tables: contract.tables.map((table) => {
        let row = tables.get(table)
        if (row === undefined) {
          row = rowTableContract(table)
          tables.set(table, row)
        }
        return row
      }),
    }
    contracts.set(contract, projected)
    return projected
  }
}

interface LogicalColumnAddition {
  readonly tableId: string
  readonly position: number
  readonly column: LogicalColumnContract
}

function logicalColumnAdditions(
  from: LogicalSchemaContract,
  to: LogicalSchemaContract,
): LogicalColumnAddition[] {
  return to.tables.flatMap((table) => {
    const prior = from.tables.find((candidate) => candidate.id === table.id)
    if (!prior) return []
    return table.columns.slice(prior.columns.length).map((column, offset) => ({
      tableId: table.id,
      position: prior.columns.length + offset,
      column,
    }))
  })
}

/** RFC-374 V8: physical ALTER appends columns, so their logical order must match. */
function appendLogicalColumns(
  contract: LogicalSchemaContract,
  additions: readonly LogicalColumnAddition[],
): LogicalSchemaContract {
  for (const addition of additions) {
    const table = contract.tables.find((candidate) => candidate.id === addition.tableId)
    const column = addition.column
    requireSequence(table?.disposition === 'KEEP', 'column addition requires an active KEEP table')
    requireSequence(
      !column.primary &&
        !column.identity &&
        column.uniqueName === null &&
        (column.nullable ||
          (column.defaultKind === 'literal' && column.providerDefault.postgresql !== null)) &&
        (column.defaultKind === 'none' || column.defaultKind === 'literal') &&
        !table.foreignKeys.some((key) => key.columns.includes(column.name)),
      'column addition must be nullable or have a literal default, without keys or identity',
    )
  }
  const tables = contract.tables.map((table) => {
    const changes = additions.filter((addition) => addition.tableId === table.id)
    if (!changes.length) return table
    const columns = [...table.columns]
    for (const { position, column } of changes) {
      requireSequence(position === columns.length, 'column addition must append at the end')
      requireSequence(
        !columns.some((old) => old.name === column.name),
        'duplicate logical column name',
      )
      columns.push(column)
    }
    return { ...table, columns }
  })
  const payload = { ...contractPayload(contract), tables }
  return { ...payload, digest: digestSchemaContract(payload) }
}

interface LogicalTableAddition {
  readonly position: number
  readonly table: LogicalTableContract
}

function insertAtPositions<T>(
  original: readonly T[],
  additions: readonly { readonly position: number; readonly value: T }[],
): T[] {
  const positions = new Map(additions.map((addition) => [addition.position, addition.value]))
  requireSequence(positions.size === additions.length, 'duplicate insertion position')
  const length = original.length + additions.length
  for (const position of positions.keys())
    requireSequence(
      Number.isSafeInteger(position) && position >= 0 && position < length,
      'invalid insertion position',
    )
  let sourceIndex = 0
  return Array.from({ length }, (_, position) => {
    if (positions.has(position)) return positions.get(position)!
    return original[sourceIndex++]!
  })
}

/** Only additive, active tables. Existing rows, constraints and retention stay immutable. The bridge compares this
 * payload and needs no digest of it. */
function appendLogicalTablesPayload(
  contract: LogicalSchemaContract,
  additions: readonly LogicalTableAddition[],
): LogicalSchemaPayload {
  const names = new Set(contract.tables.map((table) => table.id))
  for (const { table } of additions) {
    requireSequence(!names.has(table.id), 'table addition duplicates an existing table')
    requireSequence(table.disposition === 'KEEP', 'table addition requires an active KEEP table')
    names.add(table.id)
  }
  const tables = insertAtPositions(
    contract.tables,
    additions.map(({ position, table }) => ({ position, value: table })),
  )
  return {
    ...contractPayload(contract),
    sourceTableCount: contract.sourceTableCount + additions.length,
    activeTableCount: contract.activeTableCount + additions.length,
    tables,
  }
}

/**
 * New active tables start empty when restoring a historical backup. Existing rows are unchanged.
 */
export function resolvePostgresqlAdditiveRowBridge(
  history: PostgresqlMigrationHistory,
  input: { readonly fromContractDigest: string; readonly toContractDigest: string },
): { readonly source: LogicalSchemaContract; readonly target: LogicalSchemaContract } {
  // Inputs can be mutated between calls, including by a caller with an outer canonical cache.
  // A fresh scope rechecks their current contents and restores the caller's scope on every exit.
  return withCanonicalFragmentCache(createCanonicalFragmentCache(), () =>
    resolveRowBridgeInScope(history, input, createRowContractProjection()),
  )
}

function resolveRowBridgeInScope(
  history: PostgresqlMigrationHistory,
  input: { readonly fromContractDigest: string; readonly toContractDigest: string },
  projectRows: ReturnType<typeof createRowContractProjection>,
): { readonly source: LogicalSchemaContract; readonly target: LogicalSchemaContract } {
  const from = history.versions.findIndex(
    (version) => version.contract.digest === input.fromContractDigest,
  )
  const to = history.versions.findIndex(
    (version) => version.contract.digest === input.toContractDigest,
  )
  requireSequence(from >= 0 && to >= from, 'unsupported historical index-only row bridge')
  const source = history.versions[from]!.contract
  const target = history.versions[to]!.contract
  exact(
    projectRows(
      history.versions
        .slice(from + 1, to + 1)
        .reduce((contract, version) => foldEpoch2RowEdge(contract, version, projectRows), source),
    ),
    projectRows(target),
    'historical row, codec, key or disposition changed',
  )
  exact(
    source.tables.filter((table) => table.disposition === 'ARCHIVE_THEN_OMIT'),
    target.tables.filter((table) => table.disposition === 'ARCHIVE_THEN_OMIT'),
    'historical archive-only table contract changed',
  )
  return { source, target }
}

/**
 * RFC-401: each epoch-2 version records exactly one reviewed edge (`schema/history/edgeDiff.ts`). Rows cross an
 * index-only edge and an owner correction (RFC-656) unchanged; a whole new KEEP table or a single appended column with
 * a database default also folds. Every other edge kind rewrites, drops or re-validates rows, so it ends the bridge.
 * Each fold is checked against the next version's own contract rather than trusting the edge label.
 */
function foldEpoch2RowEdge(
  contract: LogicalSchemaContract,
  version: PostgresqlMigrationVersion,
  projectRows: ReturnType<typeof createRowContractProjection>,
): LogicalSchemaContract {
  const edge = version.schemaEdge
  const next = version.contract
  let folded: LogicalSchemaPayload | null = null
  if (edge?.kind === 'add-index') folded = contract
  if (edge?.kind === 'owner-metadata') {
    // RFC-656: an owner correction moves no row. The table keeps its rows, codecs, keys and disposition and takes
    // the next version's owner and its place among the tables (its definition moved to the owner's contribution).
    const source = contract.tables.find((table) => table.id === edge.tableId)
    const target = next.tables.find((table) => table.id === edge.tableId)
    requireSequence(
      source !== undefined &&
        target !== undefined &&
        source.ownerContext !== target.ownerContext &&
        source.retention.owner === source.ownerContext,
      'historical row, codec, key or disposition changed',
    )
    const byId = new Map(
      contract.tables.map((table) => [
        table.id,
        table.id === edge.tableId
          ? {
              ...table,
              ownerContext: target.ownerContext,
              retention: { ...table.retention, owner: target.ownerContext },
            }
          : table,
      ]),
    )
    requireSequence(
      byId.size === next.tables.length && next.tables.every((table) => byId.has(table.id)),
      'historical row, codec, key or disposition changed',
    )
    folded = {
      ...contractPayload(contract),
      tables: next.tables.map((table) => byId.get(table.id)!),
    }
  }
  if (edge?.kind === 'add-column') {
    // RFC-702: restore inserts the original column prefix. Only the new tail receives
    // the database default. Validate the exact declared change and both providers.
    const additions = logicalColumnAdditions(contract, next)
    const addition = additions[0]
    requireSequence(
      additions.length === 1 &&
        addition !== undefined &&
        addition.tableId === edge.tableId &&
        addition.column.name === edge.column &&
        (addition.column.nullable || addition.column.providerDefault.sqlite !== null),
      'historical row, codec, key or disposition changed',
    )
    folded = appendLogicalColumns(contract, additions)
  }
  if (edge?.kind === 'add-table') {
    const position = next.tables.findIndex((table) => table.id === edge.tableId)
    requireSequence(position >= 0, 'historical row, codec, key or disposition changed')
    folded = appendLogicalTablesPayload(contract, [{ position, table: next.tables[position]! }])
  }
  requireSequence(folded !== null, 'historical row, codec, key or disposition changed')
  exact(projectRows(folded), projectRows(next), 'historical row, codec, key or disposition changed')
  return next
}
