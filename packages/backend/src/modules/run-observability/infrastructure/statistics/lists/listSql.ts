// RFC-633 §8.5–§8.9 — what the list adapters share: the units of a list scope in a phase, a fact
// row kept to the viewer's view (design §2.2 #7), the columns a unit is named and linked by, and
// the decoding of raw rows on both engines (SQLite gives booleans as 0/1, PostgreSQL gives
// aggregates of BIGINT columns as numeric strings).
//
// Plain SQL both engines run; values are bound, the only text inlined is validated integers and
// the closed vocabularies of the projection (`sqlParts.ts`).

import { sql, type SQL } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { ProjectedUnitStatus, ProjectedUnitType } from '../../../domain/projection/rows'
import type { StatisticsViewer } from '../../../application/statistics/ports'
import type {
  ListPhase,
  ListScope,
  ListUnitRef,
  ListVariant,
  ListWindow,
} from '../../../application/statistics/lists/ports'
import { andAll, inList, int, joinSql, variantCondition, type SliceWindow } from '../sqlParts'

export { andAll, inList, int, joinSql }

/** Ids bound in one statement. */
export const ID_BATCH = 500

export function batchesOf<T>(items: readonly T[], size = ID_BATCH): T[][] {
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size))
  return out
}

export const num = (value: unknown): number => {
  if (value === null || value === undefined) return 0
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}
export const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : num(value)
export const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value)
export const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value)
export const bool = (value: unknown): boolean =>
  value === true || value === 1 || value === '1' || value === 't' || value === 'true'
export const boolOrNull = (value: unknown): boolean | null =>
  value === null || value === undefined ? null : bool(value)
export function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

export async function rows(db: PersistenceDb, query: SQL): Promise<Record<string, unknown>[]> {
  return (await Promise.resolve(rawRows(db, query))) as Record<string, unknown>[]
}

const column = (alias: string, name: string): SQL => sql.raw(`${alias}.${name}`)

/** The view of a workgroup's member rows a viewer reads (design §2.2 #7). */
export const variantOfViewer = (viewer: StatisticsViewer): ListVariant =>
  viewer.canReadAll ? 'raw' : 'folded'

/** A fact row every viewer reads, or one of the viewer's view. */
export const factVariant = (alias: string, variant: ListVariant): SQL =>
  variantCondition(alias, { variant })

/**
 * The revision a version key names: a revision number, null for `-` (no revision), undefined
 * for a key no revision is written as (`runAttributeKey` writes `String(revision)`), which
 * matches no unit.
 */
export function revisionOfKey(key: string): number | null | undefined {
  if (key === '-') return null
  if (!/^-?(0|[1-9][0-9]*)$/.test(key)) return undefined
  const value = Number(key)
  return Number.isSafeInteger(value) ? value : undefined
}

/** The units of a list scope: projected, of its types and capability, its run attribute, visible. */
export function scopeUnitConditions(db: object, scope: ListScope, alias = 'o'): SQL {
  const t = tablesOf(db)
  const col = (name: string) => column(alias, name)
  const conditions: SQL[] = [
    sql`${col('row_state')} = 'projected'`,
    inList(col('type'), scope.types),
  ]
  if (scope.capability !== null) conditions.push(sql`${col('capability')} = ${scope.capability}`)
  const attribute = scope.attribute
  if (attribute !== null) {
    if (attribute.kind === 'origin') conditions.push(sql`${col('origin')} = ${attribute.key}`)
    else if (attribute.kind === 'owner')
      conditions.push(
        attribute.key === '-'
          ? sql`${col('owner_user_id')} IS NULL`
          : sql`${col('owner_user_id')} = ${attribute.key}`,
      )
    else {
      const revision = revisionOfKey(attribute.key)
      conditions.push(
        revision === undefined
          ? sql`1 = 0`
          : revision === null
            ? sql`${col('subject_revision')} IS NULL`
            : sql`${col('subject_revision')} = ${int(revision)}`,
      )
    }
  }
  if (!scope.viewer.canReadAll)
    conditions.push(
      sql`EXISTS (SELECT 1 FROM ${t.observationUnitViewers} sv WHERE sv.unit_id = ${col('unit_id')} AND sv.user_id = ${scope.viewer.userId})`,
    )
  return andAll(conditions)
}

/** Units that started in the window. */
export function startedIn(alias: string, window: ListWindow): SQL {
  return sql`(${column(alias, 'started_at')} >= ${window.from} AND ${column(alias, 'started_at')} < ${window.to})`
}

/**
 * The units of a phase (`ListPhase`): started in the window, of a status; or not ended, whenever
 * they started, never archived — waiting for a person, running, or interrupted.
 */
export function phaseConditions(phase: ListPhase, alias = 'o'): SQL {
  const col = (name: string) => column(alias, name)
  switch (phase.kind) {
    case 'window':
      return andAll([
        startedIn(alias, phase.window),
        phase.status === undefined ? null : sql`${col('status')} = ${phase.status}`,
      ])
    case 'open':
      return andAll([
        sql`${col('status')} = 'active'`,
        sql`${col('ended_at')} IS NULL`,
        sql`${col('archived_at')} IS NULL`,
        phase.waiting === undefined
          ? null
          : phase.waiting
            ? sql`${col('waiting')} = TRUE`
            : sql`${col('waiting')} = FALSE`,
      ])
    case 'interrupted':
      return andAll([
        sql`${col('status')} = 'interrupted'`,
        sql`${col('ended_at')} IS NULL`,
        sql`${col('archived_at')} IS NULL`,
      ])
  }
}

/** Every start, for a list that reads no window (the live calls of unfinished units). */
export const EVER: ListWindow = { from: 0, to: Number.MAX_SAFE_INTEGER }

/** The window the live calls of a list's units are read in (`liveUnitUsageSql`). */
export function sliceWindowOfList(scope: ListScope, window: ListWindow): SliceWindow {
  return {
    from: window.from,
    to: window.to,
    types: scope.types,
    capability: scope.capability,
    variant: variantOfViewer(scope.viewer),
  }
}

/** The columns a `ListUnitRef` is read from, under the given prefix. */
export function unitRefColumns(alias: string, prefix = 'u_'): SQL {
  const pick = (name: string) => sql.raw(`${alias}.${name} AS ${prefix}${name}`)
  return joinSql(
    [
      'unit_id',
      'unit_kind',
      'type',
      'capability',
      'subject_id',
      'subject_revision',
      'subject_name_frozen',
      'name',
      'status',
      'started_at',
      'owner_user_id',
      'archived_at',
    ].map(pick),
    ', ',
  )
}

export function unitRefOf(row: Record<string, unknown>, prefix = 'u_'): ListUnitRef {
  const get = (name: string) => row[`${prefix}${name}`]
  return {
    unitId: text(get('unit_id')),
    unitKind: text(get('unit_kind')) === 'case' ? 'case' : 'task',
    type: text(get('type')) as ProjectedUnitType,
    capability: text(get('capability')),
    subjectId: textOrNull(get('subject_id')),
    subjectRevision: numOrNull(get('subject_revision')),
    subjectNameFrozen: textOrNull(get('subject_name_frozen')),
    name: text(get('name')),
    status: text(get('status')) as ProjectedUnitStatus,
    startedAt: num(get('started_at')),
    ownerUserId: textOrNull(get('owner_user_id')),
    archived: get('archived_at') !== null && get('archived_at') !== undefined,
  }
}

/** Newest first, ties by id (start, then id, descending). */
export const NEWEST_FIRST = (alias: string): SQL =>
  sql.raw(`${alias}.started_at DESC, ${alias}.unit_id DESC`)
