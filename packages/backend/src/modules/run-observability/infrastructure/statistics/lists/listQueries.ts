// RFC-633 §8.5–§8.8 — the SQL adapters of the lists, bound once over one database, and the
// definitions saved with projected units (the stage catalogues of the lists read them).

import { sql, type SQL } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { ProjectedDefinitionRow } from '../../../domain/projection/rows'
import type {
  ListDefinitions,
  ListEmployeeTypeRef,
  ListVariant,
  ListWorkgroupRosterEntry,
  ProjectedListQueries,
} from '../../../application/statistics/lists/ports'
import {
  WG_MEMBER_ROW_PREFIX,
  WG_ROSTER,
  factColumn,
} from '../../../application/statistics/workgroupQueriesPort'
import { createActualQueries } from './actualQueries'
import { createCallTableQueries } from './callTableQueries'
import { batchesOf, inList, int, joinSql, num, parseJson, rows, text, textOrNull } from './listSql'
import { createLiveQueries } from './liveQueries'
import { createScopeListQueries } from './scopeListQueries'
import { createUnitListQueries } from './unitListQueries'

/** Definitions by (kind, subject, revision); keys with none saved are absent. */
export async function queryListDefinitions(
  db: PersistenceDb,
  keys: Parameters<ListDefinitions>[0],
): Promise<ProjectedDefinitionRow[]> {
  const t = tablesOf(db)
  const unique = [
    ...new Map(
      keys.map((key) => [`${key.subjectKind}\u0000${key.subjectId}\u0000${key.revision}`, key]),
    ).values(),
  ]
  const out: ProjectedDefinitionRow[] = []
  for (const batch of batchesOf(unique)) {
    const match: SQL[] = batch.map(
      (key) =>
        sql`(d.subject_kind = ${key.subjectKind} AND d.subject_id = ${key.subjectId} AND d.revision = ${int(key.revision)})`,
    )
    const found = await rows(
      db,
      sql`SELECT d.subject_kind AS subject_kind, d.subject_id AS subject_id, d.revision AS revision,
          d.catalog_json AS catalog_json
        FROM ${t.observationDefinitions} d WHERE ${joinSql(match, ' OR ')}`,
    )
    for (const row of found)
      out.push({
        subjectKind: text(row.subject_kind) === 'employee-type' ? 'employee-type' : 'workflow',
        subjectId: text(row.subject_id),
        revision: num(row.revision),
        catalog: parseJson(row.catalog_json),
      })
  }
  return out
}

/** Projected `wg-roster` member rows for a set of workgroup units (survives archive, design §7.2). */
export async function queryListWorkgroupRosters(
  db: PersistenceDb,
  unitIds: readonly string[],
  variant: ListVariant,
): Promise<ListWorkgroupRosterEntry[]> {
  if (unitIds.length === 0) return []
  const t = tablesOf(db)
  const at = (property: Parameters<typeof factColumn>[0]) => sql.raw(`f.${factColumn(property)}`)
  const out: ListWorkgroupRosterEntry[] = []
  for (const batch of batchesOf([...new Set(unitIds)])) {
    const found = await rows(
      db,
      sql`SELECT f.unit_id AS unit_id, ${at(WG_ROSTER.stage)} AS stage,
          ${at(WG_ROSTER.position)} AS pos, ${at(WG_ROSTER.memberId)} AS member_id,
          ${at(WG_ROSTER.displayName)} AS display_name, ${at(WG_ROSTER.extra)} AS extra
        FROM ${t.observationUnitFacts} f
        WHERE ${inList(sql`f.unit_id`, batch)}
          AND f.kind = 'wg-roster'
          AND SUBSTR(f.row_key, 1, ${int(WG_MEMBER_ROW_PREFIX.length)}) = ${WG_MEMBER_ROW_PREFIX}
          AND (f.k_variant = '' OR f.k_variant = ${variant})
        ORDER BY f.unit_id, ${at(WG_ROSTER.position)}`,
    )
    for (const row of found) {
      const extra = parseJson(row.extra) as { readonly agentName?: unknown } | null
      out.push({
        unitId: text(row.unit_id),
        stage: text(row.stage),
        position: num(row.pos),
        memberId: textOrNull(row.member_id),
        displayName: textOrNull(row.display_name),
        agentName: typeof extra?.agentName === 'string' ? extra.agentName : null,
      })
    }
  }
  return out
}

/** Projected `type_json` `(typeId, typeRevision)` for digital-employee cases (survives archive). */
export async function queryListEmployeeTypes(
  db: PersistenceDb,
  unitIds: readonly string[],
): Promise<ListEmployeeTypeRef[]> {
  if (unitIds.length === 0) return []
  const t = tablesOf(db)
  const out: ListEmployeeTypeRef[] = []
  for (const batch of batchesOf([...new Set(unitIds)])) {
    const found = await rows(
      db,
      sql`SELECT o.unit_id AS unit_id, o.type_json AS type_json
        FROM ${t.observationUnits} o
        WHERE ${inList(sql`o.unit_id`, batch)}
          AND o.row_state = 'projected' AND o.type = 'digital-employee'`,
    )
    for (const row of found) {
      const parsed = parseJson(row.type_json) as {
        readonly typeId?: unknown
        readonly typeRevision?: unknown
      } | null
      if (typeof parsed?.typeId === 'string' && typeof parsed?.typeRevision === 'number') {
        out.push({
          unitId: text(row.unit_id),
          typeId: parsed.typeId,
          typeRevision: parsed.typeRevision,
        })
      }
    }
  }
  return out
}

export function createProjectedListQueries(db: PersistenceDb): ProjectedListQueries {
  return {
    units: createUnitListQueries(db),
    calls: createCallTableQueries(db),
    live: createLiveQueries(db),
    scopes: createScopeListQueries(db),
    actual: createActualQueries(db),
    definitions: (keys) => queryListDefinitions(db, keys),
    workgroupRosters: (unitIds, variant) => queryListWorkgroupRosters(db, unitIds, variant),
    employeeTypes: (unitIds) => queryListEmployeeTypes(db, unitIds),
  }
}
