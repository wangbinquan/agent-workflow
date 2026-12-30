// RFC-745: several extend-only schema changes declared at once become one version each — a version still records one change.
// Only `scripts/schema-history.ts` and its tests import this file; the product never does.
import { compileContract } from '../../packages/backend/src/platform/persistence/schema/contract'
import {
  createSchemaRegistry,
  type SchemaRegistry,
} from '../../packages/backend/src/platform/persistence/schema/registry'
import type {
  ColumnDefinition,
  SchemaContribution,
  TableDefinition,
} from '../../packages/backend/src/platform/persistence/schema/contribution'
import {
  assertNoHistoryWriteInProgress,
  diskHistoryFiles,
  writeHistoryFiles,
} from '../../packages/backend/src/platform/persistence/schema/history/artifactFiles'
import {
  historyVersionFiles,
  readSchemaHistoryFiles,
  schemaHistoryFiles,
  verifySchemaHistory,
} from '../../packages/backend/src/platform/persistence/schema/history/artifacts'
import { createHistoryVersion } from '../../packages/backend/src/platform/persistence/schema/history/compiler'
import { sameSchemaValue } from '../../packages/backend/src/platform/persistence/schema/history/edgeDiff'
import { logicalMigrationVersion } from '../../packages/backend/src/platform/persistence/schema/history/logicalHistory'
import {
  SchemaHistoryError,
  type CompiledContract,
  type HistoryVersion,
  type SchemaEdge,
} from '../../packages/backend/src/platform/persistence/schema/history/types'
import { resolvePostgresqlAdditiveRowBridge } from '../../packages/backend/src/platform/persistence/postgresqlMigrationSequence'

export interface BatchChange {
  readonly slug: string
  readonly edge: SchemaEdge
}

// ---- What changed ----

/** One line of the refusal: which place, and what to do about it. */
interface Refusal {
  /** Declared position of the table; removed tables come last. */
  readonly rank: number
  readonly place: string
  readonly remedy: string
  /** The remedy runs `--append`, which refuses while any other change is still declared. */
  readonly byAppend: boolean
}
type Refuse = (place: string, remedy: string, byAppend?: boolean) => void

const onItsOwn = (kind: SchemaEdge['kind']): string => `append ${kind} on its own (not extend-only)`

function columnsOf(table: TableDefinition): readonly (readonly [string, ColumnDefinition])[] {
  const entries = Object.entries(table.columns)
  // A version read from disk lists its columns by property name; `columnOrder` keeps the declared order.
  if (!('columnOrder' in table)) return entries
  return (table.columnOrder as readonly string[]).map(
    (name) => entries.find(([, column]) => column.name === name)!,
  )
}
function changedFields(before: object, after: object): string[] {
  const old = before as Record<string, unknown>
  const next = after as Record<string, unknown>
  return [...new Set([...Object.keys(old), ...Object.keys(next)])]
    .filter((field) => !sameSchemaValue(old[field], next[field]))
    .sort()
}
/** The names that left their place: all but the longest run both sides list in the same order. */
function movedNames(before: readonly string[], after: readonly string[]): string[] {
  const positions = new Map(before.map((name, index) => [name, index]))
  const common = after.filter((name) => positions.has(name))
  const inOrder = common.every(
    (name, index) => index === 0 || positions.get(common[index - 1]!)! < positions.get(name)!,
  )
  if (inOrder) return []
  let longest: number[] = []
  const runs: number[][] = []
  for (const [index, name] of common.entries()) {
    let best: number[] = []
    for (const [earlier, run] of runs.entries())
      if (positions.get(common[earlier]!)! < positions.get(name)! && run.length > best.length)
        best = run
    const run = [...best, index]
    runs.push(run)
    if (run.length > longest.length) longest = run
  }
  const kept = new Set(longest)
  return common.filter((_, index) => !kept.has(index))
}
function refuseMoved(
  refuse: Refuse,
  label: string,
  tableId: string,
  moved: readonly string[],
  remedy = 'keep the recorded order',
): void {
  if (moved.length)
    refuse(
      `${label} changed order: ${moved.map((name) => `${tableId}.${name}`).join(', ')}`,
      remedy,
    )
}
function seedsOf(contract: CompiledContract, tableId: string) {
  return contract.contributions.flatMap((entry) =>
    (entry.seeds ?? []).filter((seed) => seed.table === tableId),
  )
}
/** `--append seed-delta` derives the changed rows itself, unless one has a value that is only known at installation. */
function seedDelta(before: CompiledContract, after: CompiledContract, tableId: string): string {
  const recorded = seedsOf(before, tableId).flatMap((seed) => seed.rows)
  const changed = seedsOf(after, tableId)
    .flatMap((seed) => seed.rows)
    .filter((row) => !recorded.some((old) => sameSchemaValue(old, row)))
  const setAtInstallation = changed.some((row) =>
    Object.values(row).some((value) => typeof value === 'object' && value !== null),
  )
  return setAtInstallation
    ? `${onItsOwn('seed-delta')}, with --edge <file>: a row has a value that is set at installation`
    : onItsOwn('seed-delta')
}

/** The columns appended to an existing table; every other column difference is refused. */
function newColumns(before: TableDefinition, after: TableDefinition, refuse: Refuse): string[] {
  const old = new Map(
    columnsOf(before).map(([property, column]) => [column.name, { property, ...column }]),
  )
  const columns = columnsOf(after).map(([property, column]) => ({ property, ...column }))
  const lastOld = columns.reduce((last, column, at) => (old.has(column.name) ? at : last), -1)
  const added: string[] = []
  for (const [index, column] of columns.entries()) {
    const place = `column ${after.id}.${column.name}`
    const previous = old.get(column.name)
    if (previous) {
      const fields = changedFields(previous, column)
      if (fields.length)
        refuse(`${place} changed (${fields.join(', ')})`, onItsOwn('rebuild-table'), true)
      continue
    }
    added.push(column.name)
    if (index < lastOld) refuse(`${place} is not last`, 'declare it after the existing columns')
    if (column.primary || column.unique)
      refuse(`${place} is a key or unique`, onItsOwn('rebuild-table'), true)
    else if (
      !column.nullable &&
      ((column.default.kind !== 'literal' && column.default.kind !== 'expression') ||
        (column.default.kind === 'literal' && column.default.value === null))
    )
      refuse(
        `${place} is required and has no default`,
        'make it nullable or give it a literal default',
      )
  }
  const names = new Set(columns.map((column) => column.name))
  for (const name of old.keys())
    if (!names.has(name))
      refuse(`column ${after.id}.${name} was removed`, onItsOwn('rebuild-table'), true)
  // No `--append` takes this either: PostgreSQL cannot move a column.
  refuseMoved(
    refuse,
    'column',
    after.id,
    movedNames([...old.keys()], [...names]),
    'keep the recorded column order (a new column goes last)',
  )
  return added
}

interface NamedPart {
  readonly name: string
}
/** Compares one named list of an existing table and returns the entries only the declaration has. */
function newParts<T extends NamedPart>(
  tableId: string,
  label: string,
  before: readonly T[],
  after: readonly T[],
  refuse: Refuse,
  changedRemedy: string,
): T[] {
  const old = new Map(before.map((part) => [part.name, part]))
  const names = new Set(after.map((part) => part.name))
  for (const part of after) {
    const previous = old.get(part.name)
    if (previous && !sameSchemaValue(previous, part))
      refuse(`${label} ${tableId}.${part.name} changed`, changedRemedy, true)
  }
  for (const part of before)
    if (!names.has(part.name))
      refuse(`${label} ${tableId}.${part.name} was removed`, onItsOwn('rebuild-table'), true)
  refuseMoved(refuse, label, tableId, movedNames([...old.keys()], [...names]))
  return after.filter((part) => !old.has(part.name))
}

const withoutLifecycle = (table: TableDefinition) =>
  table.foreignKeys.map(({ lifecycle: _lifecycle, ...key }) => key)
/** Changed fields that move no row, yet stop an older backup from restoring when they change with (or without) the owner. */
function ownerMetadataFields(before: TableDefinition, after: TableDefinition): string[] {
  const lifecycleChanged = after.foreignKeys.some((key) => {
    const old = before.foreignKeys.find((candidate) => candidate.name === key.name)
    return old !== undefined && sameSchemaValue(changedFields(old, key), ['lifecycle'])
  })
  return [
    ...(['retention', 'migrationPolicy'] as const).filter(
      (field) => !sameSchemaValue(before[field], after[field]),
    ),
    ...(lifecycleChanged ? ['foreignKeys.lifecycle'] : []),
  ]
}

/** `version` is not compared (as in `edgeDiff.ts`); the rest of these have a rule of their own below. */
const COMPARED_ELSEWHERE = new Set([
  'version',
  'owner',
  'columns',
  'columnOrder',
  'foreignKeys',
  'checks',
  'indexes',
  'retention',
  'migrationPolicy',
])
interface TableChanges {
  readonly columns: readonly string[]
  readonly indexes: readonly string[]
  readonly owner: boolean
}
function tableChanges(
  before: TableDefinition,
  after: TableDefinition,
  refuse: Refuse,
): TableChanges {
  const id = after.id
  const columns = newColumns(before, after, refuse)
  for (const key of newParts(
    id,
    'foreign key',
    withoutLifecycle(before),
    withoutLifecycle(after),
    refuse,
    onItsOwn('rebuild-table'),
  ))
    refuse(`foreign key ${id}.${key.name} was added`, onItsOwn('add-fk'), true)
  for (const check of newParts(
    id,
    'check',
    before.checks,
    after.checks,
    refuse,
    onItsOwn('replace-check'),
  ))
    refuse(`check ${id}.${check.name} was added`, onItsOwn('rebuild-table'), true)
  const indexes = newParts(
    id,
    'index',
    before.indexes,
    after.indexes,
    refuse,
    onItsOwn('rebuild-table'),
  )
  for (const index of indexes)
    if (index.unique)
      refuse(`unique index ${id}.${index.name} is not extend-only`, onItsOwn('add-index'), true)

  // A new key column is reported as such; the keys it joins are not a second problem.
  const newKeys = new Set(
    columnsOf(after)
      .filter(([, column]) => column.primary && columns.includes(column.name))
      .map(([, column]) => column.name),
  )
  const comparable = (table: TableDefinition) => ({
    ...table,
    primaryKey: table.primaryKey.filter((name) => !newKeys.has(name)),
    migrationKey: table.migrationKey.filter((name) => !newKeys.has(name)),
  })
  const fields = changedFields(comparable(before), comparable(after)).filter(
    (field) => !COMPARED_ELSEWHERE.has(field),
  )
  if (fields.length)
    refuse(`table ${id} changed in ${fields.join(', ')}`, onItsOwn('rebuild-table'), true)
  const owner = before.owner !== after.owner
  const metadata = owner ? [] : ownerMetadataFields(before, after)
  if (metadata.length)
    refuse(
      `table ${id} changed in ${metadata.join(', ')} without an owner change`,
      'append owner-metadata on its own; older PostgreSQL backups then stop restoring',
      true,
    )
  return { columns, indexes: indexes.map((index) => index.name), owner }
}

/** Referenced tables first, the declared order otherwise. The tables left over reference each other. */
function orderNewTables(tables: readonly TableDefinition[]): {
  readonly ordered: readonly TableDefinition[]
  readonly cycles: readonly (readonly TableDefinition[])[]
} {
  const targets = new Map(
    tables.map((table) => [
      table.id,
      table.foreignKeys
        .map((key) => key.foreignTable)
        .filter((id) => id !== table.id && tables.some((other) => other.id === id)),
    ]),
  )
  const ordered: TableDefinition[] = []
  const done = new Set<string>()
  for (;;) {
    const next = tables.find(
      (table) => !done.has(table.id) && targets.get(table.id)!.every((id) => done.has(id)),
    )
    if (!next) break
    ordered.push(next)
    done.add(next.id)
  }
  const reachable = (from: string): Set<string> => {
    const seen = new Set<string>()
    const pending = [...targets.get(from)!]
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      if (seen.has(id)) continue
      seen.add(id)
      pending.push(...targets.get(id)!)
    }
    return seen
  }
  const reach = new Map(
    tables.filter((table) => !done.has(table.id)).map((table) => [table.id, reachable(table.id)]),
  )
  const cycles: TableDefinition[][] = []
  const grouped = new Set<string>()
  for (const table of tables) {
    // A table that only points into a cycle does not reach itself.
    if (grouped.has(table.id) || !reach.get(table.id)?.has(table.id)) continue
    const group = tables.filter(
      (other) => reach.get(table.id)!.has(other.id) && reach.get(other.id)?.has(table.id),
    )
    for (const member of group) grouped.add(member.id)
    cycles.push(group)
  }
  return { ordered, cycles }
}

function refusalError(refusals: readonly Refusal[]): SchemaHistoryError {
  const lines = [...refusals]
    .sort((a, b) => a.rank - b.rank)
    .map((refusal) => `  ${refusal.place}; ${refusal.remedy}`)
  return new SchemaHistoryError(
    'batch-unsupported',
    [
      `${lines.length} ${lines.length === 1 ? 'change' : 'changes'} cannot be split`,
      ...lines,
      ...(refusals.some((refusal) => refusal.byAppend)
        ? [
            '--append takes one change at a time: leave the refused changes (and what needs them) out of the declarations, run --append-batch for the rest, then put them back one at a time, each with its --append',
          ]
        : []),
    ].join('\n'),
  )
}

/** Derives the changes and puts them in order; everything that cannot be split is thrown at once. */
export function deriveSchemaBatch(
  registry: SchemaRegistry,
  previous: HistoryVersion,
  slugPrefix: string,
): readonly BatchChange[] {
  const before = previous.contract.contract
  const after = compileContract(registry)
  const beforeTables: readonly TableDefinition[] = before.tables
  const afterTables: readonly TableDefinition[] = after.tables
  const old = new Map(beforeTables.map((table) => [table.id, table]))
  const refusals: Refusal[] = []
  const refuseAt =
    (rank: number): Refuse =>
    (place, remedy, byAppend = false) =>
      void refusals.push({ rank, place, remedy, byAppend })

  if (before.schemaEpoch !== after.schemaEpoch || before.contractVersion !== after.contractVersion)
    refuseAt(-1)(
      'schema epoch or contract version changed',
      'no change kind records that; restore it',
    )

  const newTables: TableDefinition[] = []
  const columns: BatchChange[] = []
  const indexes: BatchChange[] = []
  const owners: BatchChange[] = []
  const change = (name: string, edge: SchemaEdge): BatchChange => ({
    slug: `${slugPrefix}_${name}`,
    edge,
  })
  for (const [rank, table] of afterTables.entries()) {
    const refuse = refuseAt(rank)
    const tableId = table.id
    const recorded = old.get(tableId)
    if (!recorded) {
      newTables.push(table)
      if (seedsOf(after, tableId).length)
        refuse(
          `new table ${tableId} declares install seeds`,
          `leave them out, then ${seedDelta(before, after, tableId)}`,
          true,
        )
      continue
    }
    const found = tableChanges(recorded, table, refuse)
    for (const column of found.columns)
      columns.push(change(`${tableId}_${column}`, { kind: 'add-column', tableId, column }))
    for (const name of found.indexes)
      indexes.push(change(name, { kind: 'add-index', tableId, name }))
    if (found.owner) owners.push(change(`${tableId}_owner`, { kind: 'owner-metadata', tableId }))
    if (!sameSchemaValue(seedsOf(before, tableId), seedsOf(after, tableId)))
      refuse(`install seeds of ${tableId} changed`, seedDelta(before, after, tableId), true)
  }
  const ranks = new Map(afterTables.map((table, rank) => [table.id, rank]))
  // A new table and a corrected owner bring their own place; the others keep theirs, or older backups stop restoring.
  const settled = (tables: readonly TableDefinition[]) =>
    tables
      .filter((table) => !owners.some(({ edge }) => 'tableId' in edge && edge.tableId === table.id))
      .map((table) => table.id)
  const moved = movedNames(settled(beforeTables), settled(afterTables))
  if (moved.length)
    refuseAt(ranks.get(moved[0]!)!)(
      `table changed order: ${moved.join(', ')}`,
      'keep the recorded order',
    )
  const { ordered, cycles } = orderNewTables(newTables)
  for (const cycle of cycles)
    refuseAt(ranks.get(cycle[0]!.id)!)(
      `new tables reference each other: ${cycle.map((table) => table.id).join(', ')}`,
      'leave one foreign key out, then append add-fk on its own (not extend-only)',
      true,
    )
  for (const table of beforeTables)
    if (!ranks.has(table.id))
      refuseAt(afterTables.length)(
        `table ${table.id} was removed`,
        seedsOf(before, table.id).length
          ? 'its install seeds go first: append seed-delta, then append retire-table, each on its own (not extend-only)'
          : onItsOwn('retire-table'),
        true,
      )
  if (refusals.length) throw refusalError(refusals)

  const changes = [
    ...ordered.map((table) => change(table.id, { kind: 'add-table', tableId: table.id })),
    ...columns,
    ...indexes,
    ...owners,
  ]
  if (!changes.length)
    throw new SchemaHistoryError(
      'batch-empty',
      before.digest === after.digest
        ? `the declared schema equals version ${versionLabel(previous.contract.version)}; nothing to append`
        : 'only version numbers or the contribution list changed; no change kind records that alone; append it together with a table change',
    )
  return changes
}

// ---- One version per change ----

const versionLabel = (version: number): string => String(version).padStart(4, '0')
function describeEdge(edge: SchemaEdge): string {
  switch (edge.kind) {
    case 'add-column':
      return `${edge.kind} ${edge.tableId}.${edge.column}`
    case 'add-index':
      return `${edge.kind} ${edge.tableId}.${edge.name}`
    case 'data-transform':
      return edge.kind
    default:
      return `${edge.kind} ${edge.tableId}`
  }
}
/** The current list, with the entries that have not left yet back behind their recorded neighbour. */
function withRecorded<T>(
  current: readonly T[],
  recorded: readonly T[],
  stays: (entry: T) => boolean,
): readonly T[] {
  const result = [...current]
  let place = 0
  for (const entry of recorded) {
    if (stays(entry)) {
      result.splice(place, 0, entry)
      place += 1
      continue
    }
    const index = result.findIndex((candidate) => sameSchemaValue(candidate, entry))
    if (index >= 0) place = index + 1
  }
  return result
}

/** The current declaration without the changes whose turn has not come. */
function declarationWithout(
  registry: SchemaRegistry,
  previous: HistoryVersion,
  pending: readonly SchemaEdge[],
): SchemaRegistry {
  const recorded = previous.contract.contract
  const recordedTables: readonly TableDefinition[] = recorded.tables
  const recordedById = new Map(recordedTables.map((table) => [table.id, table]))
  const declared = new Map(registry.tables.map((table) => [table.id, table]))
  const absent = new Set<string>()
  const underOldOwner = new Set<string>()
  const columns = new Set<string>()
  const indexes = new Set<string>()
  const member = (tableId: string, name: string) => JSON.stringify([tableId, name])
  for (const edge of pending) {
    if (edge.kind === 'add-table') absent.add(edge.tableId)
    if (edge.kind === 'owner-metadata') underOldOwner.add(edge.tableId)
    if (edge.kind === 'add-column') columns.add(member(edge.tableId, edge.column))
    if (edge.kind === 'add-index') indexes.add(member(edge.tableId, edge.name))
  }
  const definition = (tableId: string): TableDefinition => {
    const table = declared.get(tableId)!
    const old = recordedById.get(tableId)
    return {
      ...table,
      columns: Object.fromEntries(
        Object.entries(table.columns).filter(
          ([, column]) => !columns.has(member(tableId, column.name)),
        ),
      ),
      indexes: table.indexes.filter((index) => !indexes.has(member(tableId, index.name))),
      ...(old && underOldOwner.has(tableId)
        ? {
            owner: old.owner,
            retention: old.retention,
            migrationPolicy: old.migrationPolicy,
            foreignKeys: table.foreignKeys.map((key) => ({
              ...key,
              lifecycle:
                old.foreignKeys.find((candidate) => candidate.name === key.name)?.lifecycle ??
                key.lifecycle,
            })),
          }
        : {}),
    }
  }

  type Contribution = Omit<SchemaContribution, 'tables'>
  const current = new Map(registry.contributions.map((entry) => [entry.owner, entry]))
  const earlier = new Map<string, Contribution>(
    recorded.contributions.map((entry) => [entry.owner, entry]),
  )
  const tablesUnder = (owner: string): readonly string[] =>
    withRecorded(
      (current.get(owner)?.tables ?? [])
        .map((table) => table.id)
        .filter((id) => !absent.has(id) && !underOldOwner.has(id)),
      recordedTables.filter((table) => table.owner === owner).map((table) => table.id),
      (id) => underOldOwner.has(id),
    )
  // A new contribution comes with its first table; one that is gone stays until its last table has left.
  const owners = withRecorded(
    [...current.keys()].filter((owner) => earlier.has(owner) || tablesUnder(owner).length > 0),
    [...earlier.keys()],
    (owner) => !current.has(owner) && tablesUnder(owner).length > 0,
  )
  const contributions = owners.map((owner): SchemaContribution => {
    const old = earlier.get(owner)
    const { seeds, columnUniqueNulls, indexUniqueNulls, ...head } = current.get(owner) ?? old!
    const tables = tablesUnder(owner)
    /** Rules and install rows go where their table is. */
    const following = <T extends { readonly table: string }>(
      now: readonly T[] | undefined,
      then: readonly T[] | undefined,
    ): readonly T[] | undefined => {
      const entries = withRecorded(
        (now ?? []).filter(
          (entry) => tables.includes(entry.table) && !underOldOwner.has(entry.table),
        ),
        then ?? [],
        (entry) => underOldOwner.has(entry.table),
      )
      // An absent list and an empty one compile to different contracts: stay empty only where one was declared.
      return entries.length || now?.length === 0 || then?.length === 0 ? entries : undefined
    }
    const seedsHere = following(seeds, old?.seeds)
    const columnRules = following(columnUniqueNulls, old?.columnUniqueNulls)
    const indexRules = following(indexUniqueNulls, old?.indexUniqueNulls)
    return {
      ...head,
      tables: tables.map(definition),
      ...(seedsHere ? { seeds: seedsHere } : {}),
      ...(columnRules ? { columnUniqueNulls: columnRules } : {}),
      ...(indexRules ? { indexUniqueNulls: indexRules } : {}),
    }
  })
  return createSchemaRegistry(
    contributions,
    registry.schemaEpoch === undefined ? {} : { schemaEpoch: registry.schemaEpoch },
  )
}

/** One version per change. The last one compiles the current declaration itself. */
export function splitSchemaBatch(
  registry: SchemaRegistry,
  previous: HistoryVersion,
  changes: readonly BatchChange[],
): readonly HistoryVersion[] {
  const versions: HistoryVersion[] = []
  for (const [index, { slug, edge }] of changes.entries()) {
    const pending = changes.slice(index + 1).map((change) => change.edge)
    try {
      versions.push(
        createHistoryVersion({
          registry: pending.length ? declarationWithout(registry, previous, pending) : registry,
          slug,
          previous: versions.at(-1) ?? previous,
          edge,
        }),
      )
    } catch (error) {
      if (error instanceof SchemaHistoryError && error.code === 'slug')
        throw new SchemaHistoryError(
          'slug',
          `${slug}; choose another prefix (lower-case letters and digits, joined by single _ or -), or name this change yourself with --append`,
        )
      const label = versionLabel(previous.contract.version + index + 1)
      throw new SchemaHistoryError(
        'batch-invalid-step',
        `version ${label} (${slug}, ${describeEdge(edge)}) would not be a valid schema: ${error instanceof Error ? error.message : String(error)}; declare what it depends on first, or append this change on its own`,
      )
    }
  }
  return versions
}

// ---- Older PostgreSQL backups ----

function bridgeReason(previous: HistoryVersion, version: HistoryVersion, error: unknown): string {
  const edge = version.contract.edge!
  const tableIn = (from: HistoryVersion): TableDefinition | undefined =>
    'tableId' in edge
      ? from.contract.contract.tables.find((table) => table.id === edge.tableId)
      : undefined
  const before = tableIn(previous)
  const after = tableIn(version)
  if (after && edge.kind === 'add-column') {
    const column = Object.values(after.columns).find((entry) => entry.name === edge.column)
    if (column?.default.kind === 'expression')
      return `column ${after.id}.${column.name} has an expression default; use a literal default, or make it nullable without one`
  }
  if (before && after && edge.kind === 'owner-metadata') {
    const fields = ownerMetadataFields(before, after)
    if (fields.length)
      return `table ${after.id} also changed ${fields.join(', ')}; change only the owner`
  }
  if (after && edge.kind === 'add-table' && after.migrationPolicy !== 'KEEP')
    return `new table ${after.id} declares migrationPolicy ${after.migrationPolicy}; declare KEEP`
  // Owner changes come last: until then the table stands with its old module, wherever that module stands in the list now.
  const order = (from: HistoryVersion) => from.contract.contract.tables.map((table) => table.id)
  if (
    edge.kind !== 'owner-metadata' &&
    after?.migrationPolicy === 'KEEP' &&
    movedNames(order(previous), order(version)).length
  )
    return `${describeEdge(edge)}: the recorded tables would stand in another order until the owner change comes; append the changes one by one with --append, owner changes first`
  return `${describeEdge(edge)}: ${error instanceof Error ? error.message : String(error)}; if that is acceptable, append this change on its own with --append, which does not check older backups`
}
/** Folds each version the way restoring an older PostgreSQL backup does, and refuses the ones that do not fold. */
function assertOlderBackupsRestore(
  previous: HistoryVersion,
  versions: readonly HistoryVersion[],
): void {
  const chain = [previous, ...versions]
  const folded = chain.map(logicalMigrationVersion)
  const refused: string[] = []
  for (const [index, version] of versions.entries()) {
    const from = folded[index]!
    const to = folded[index + 1]!
    try {
      resolvePostgresqlAdditiveRowBridge(
        { versions: [from, to], head: to },
        { fromContractDigest: from.contract.digest, toContractDigest: to.contract.digest },
      )
    } catch (error) {
      const { version: number, slug } = version.contract
      refused.push(
        `version ${versionLabel(number)} (${slug}) would stop older PostgreSQL backups from being restored: ${bridgeReason(chain[index]!, version, error)}`,
      )
    }
  }
  if (refused.length) throw new SchemaHistoryError('batch-bridge', refused.join('\n'))
}

// ---- The command ----

export interface SchemaHistoryBatchInput {
  readonly directory: string
  readonly registry: SchemaRegistry
  readonly slugPrefix: string
}
/** Everything short of writing: `--dry-run` ends here. */
export function planSchemaHistoryBatch(input: SchemaHistoryBatchInput): {
  readonly changes: readonly BatchChange[]
  readonly versions: readonly HistoryVersion[]
  /** The names of the history files the versions continue. */
  readonly derivedFrom: readonly string[]
} {
  assertNoHistoryWriteInProgress(input.directory)
  const files = schemaHistoryFiles(input.directory)
  const history = readSchemaHistoryFiles(files)
  const previous = history.at(-1)
  if (!previous) throw new SchemaHistoryError('baseline-missing', 'run --baseline first')
  const changes = deriveSchemaBatch(input.registry, previous, input.slugPrefix)
  const versions = splitSchemaBatch(input.registry, previous, changes)
  verifySchemaHistory([...history, ...versions], input.registry)
  assertOlderBackupsRestore(previous, versions)
  return { changes, versions, derivedFrom: Object.keys(files) }
}
/** Writes three files per version, all of them or none. Returns the written paths. */
export function appendSchemaHistoryBatch(input: SchemaHistoryBatchInput): readonly string[] {
  const { versions, derivedFrom } = planSchemaHistoryBatch(input)
  return writeHistoryFiles(
    input.directory,
    derivedFrom,
    versions.flatMap(historyVersionFiles),
    diskHistoryFiles,
  )
}
