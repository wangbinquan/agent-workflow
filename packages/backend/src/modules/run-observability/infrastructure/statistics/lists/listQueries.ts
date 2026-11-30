// RFC-633 §8.5–§8.8 — the SQL adapters of the lists, bound once over one database, and the
// definitions saved with projected units (the stage catalogues of the lists read them).

import { sql, type SQL } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { ProjectedDefinitionRow } from '../../../domain/projection/rows'
import type {
  ListDefinitions,
  ProjectedListQueries,
} from '../../../application/statistics/lists/ports'
import { createActualQueries } from './actualQueries'
import { createCallTableQueries } from './callTableQueries'
import { batchesOf, int, joinSql, num, parseJson, rows, text } from './listSql'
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

export function createProjectedListQueries(db: PersistenceDb): ProjectedListQueries {
  return {
    units: createUnitListQueries(db),
    calls: createCallTableQueries(db),
    live: createLiveQueries(db),
    scopes: createScopeListQueries(db),
    actual: createActualQueries(db),
    definitions: (keys) => queryListDefinitions(db, keys),
  }
}
