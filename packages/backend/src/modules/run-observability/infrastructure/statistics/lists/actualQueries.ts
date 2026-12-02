// RFC-633 §8.8 — actual spend in SQL: every call that started in the window, by its start, placed
// through the projection (`domain/process/actualSpend.ts` `placeOfTask`, without the 20,000-task
// budget of RFC-371 v2):
//
//   - the call's task has a projected row: the task is the unit;
//   - a case's `host-ref` names the task (the internal host of its rounds): the case is the unit;
//   - the task's row says it belongs to no unit (`non-unit`: a retired kind, an action host) or is
//     gone (`tombstone`): the call is detached — the viewers of a non-unit row may see it, a
//     tombstone's only a viewer who may read every task;
//   - a call of no task counts in "everything", every owner's or the viewer's own;
//   - no row at all, or one still waiting for its first projection: the call is not placed yet,
//     and the window is not covered until it is (design §6).
//
// "Only" filters are the call ledger's: an agent, a system kind (system work recorded with it),
// a model (that model's own part of each call, `aggregateModels`); origin, owner and version
// narrow by the unit. Store buckets are aligned like the call store's bucket grouping.

import { sql, type SQL } from 'drizzle-orm'
import type { ObservationSpend } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type {
  ActualQueries,
  ActualSpendQuery,
  ActualSpendResult,
} from '../../../application/statistics/lists/ports'
import {
  andAll,
  factVariant,
  int,
  num,
  rows,
  scopeUnitConditions,
  text,
  variantOfViewer,
} from './listSql'

const agentKeyOfCall = sql`COALESCE(c.agent_id, '~' || c.agent_name)`
const runtimeKeyOfCall = sql`COALESCE(c.runtime_id, 'builtin:' || c.protocol)`

/** Start of the store bucket a call started in (`callPersistence.ts` `bucketStartOf`). */
function storeBucketOf(query: ActualSpendQuery): SQL {
  const width = Math.trunc(query.storeBucket.bucketMs)
  if (!Number.isSafeInteger(width) || width <= 0) throw new RangeError('invalid bucket width')
  const shift = int(Math.trunc(query.storeBucket.offsetMinutes) * 60_000)
  const size = int(width)
  return sql`(((c.started_at + ${shift}) / ${size}) * ${size} - ${shift})`
}

/** One row per call (per call and model under a model filter) with what it counts toward. */
function callRowsOf(db: object, query: ActualSpendQuery): SQL {
  const t = tablesOf(db)
  const bucket = storeBucketOf(query)
  const common = andAll([
    sql`c.started_at >= ${query.window.from}`,
    sql`c.started_at < ${query.window.to}`,
    query.agentKey === null ? null : sql`${agentKeyOfCall} = ${query.agentKey}`,
    query.systemKind === null
      ? null
      : sql`(c.purpose = 'system' AND c.system_kind = ${query.systemKind})`,
  ])
  const failed = sql`(CASE WHEN c.status IN ('failed', 'interrupted') THEN 1 ELSE 0 END)`
  const incomplete = sql`(CASE WHEN c.usage_state <> 'complete' THEN 1 ELSE 0 END)`
  if (query.model === null)
    return sql`SELECT c.task_id AS task_id, c.owner_user_id AS owner_user_id, ${bucket} AS b, 1 AS n,
        ${failed} AS failed, ${incomplete} AS incomplete,
        (CASE WHEN c.cost_state IN ('unpriced', 'partial') THEN 1 ELSE 0 END) AS unpriced,
        c.input_tokens AS tin, c.cache_read_tokens AS tcr, c.cache_write_tokens AS tcw,
        c.output_tokens AS tout, c.cost_nano AS cost
      FROM ${t.observationCalls} c WHERE ${common}`
  const model = query.model
  const part = (column: string) =>
    sql.raw(`(CASE WHEN cm.call_id IS NULL THEN c.${column} ELSE cm.${column} END)`)
  const modelTokens = sql`(cm.input_tokens + cm.cache_read_tokens + cm.cache_write_tokens + cm.output_tokens)`
  return sql`SELECT c.task_id AS task_id, c.owner_user_id AS owner_user_id, ${bucket} AS b, 1 AS n,
      ${failed} AS failed, ${incomplete} AS incomplete,
      (CASE WHEN (cm.call_id IS NULL AND c.cost_state IN ('unpriced', 'partial'))
          OR (cm.cost_state IN ('unpriced', 'partial') AND ${modelTokens} > 0) THEN 1 ELSE 0 END) AS unpriced,
      ${part('input_tokens')} AS tin, ${part('cache_read_tokens')} AS tcr,
      ${part('cache_write_tokens')} AS tcw, ${part('output_tokens')} AS tout,
      (CASE WHEN cm.call_id IS NULL THEN c.cost_nano ELSE COALESCE(cm.cost_nano, 0) END) AS cost
    FROM ${t.observationCalls} c LEFT JOIN ${t.observationCallModels} cm ON cm.call_id = c.id
    WHERE ${andAll([
      common,
      sql`${runtimeKeyOfCall} = ${model.runtimeKey}`,
      model.model === ''
        ? sql`(cm.model = '' OR cm.call_id IS NULL)`
        : sql`cm.model = ${model.model}`,
    ])}`
}

/** The CTEs: the calls, their totals by task and bucket, each task's place. */
function placedCtes(db: object, query: ActualSpendQuery): SQL {
  const t = tablesOf(db)
  const viewer = query.viewer
  const variant = variantOfViewer(viewer)
  const visibleTo = (unit: SQL) =>
    sql`EXISTS (SELECT 1 FROM ${t.observationUnitViewers} av WHERE av.unit_id = ${unit} AND av.user_id = ${viewer.userId})`
  const visible = viewer.canReadAll
    ? sql`1`
    : sql`(CASE
        WHEN pl.place_unit IS NOT NULL THEN (CASE WHEN ${visibleTo(sql`pl.place_unit`)} THEN 1 ELSE 0 END)
        WHEN pl.own_state = 'non-unit' THEN (CASE WHEN ${visibleTo(sql`pl.task_id`)} THEN 1 ELSE 0 END)
        ELSE 0 END)`
  // The unit's own type, capability and run attribute (visibility is `visible`).
  const inScope = scopeUnitConditions(
    db,
    {
      types: query.types,
      capability: query.capability,
      attribute: query.attribute,
      viewer: { userId: viewer.userId, canReadAll: true },
    },
    'pu',
  )
  // `place_kind`: a call is its task's projected unit's (or, for a host or tool task, its case's);
  // detached when the task belongs to no unit, is gone, or is a unit whose statistics could not be
  // computed (design §4 step 7: what it spent was spent all the same, and asking for it again would
  // only fail again and refuse the window for good); missing when nothing is projected of it yet.
  return sql`WITH cc AS (${callRowsOf(db, query)}),
    ct AS (
      SELECT cc.task_id AS task_id, cc.b AS b, SUM(cc.n) AS n, SUM(cc.failed) AS failed,
        SUM(cc.incomplete) AS incomplete, SUM(cc.unpriced) AS unpriced, SUM(cc.tin) AS tin,
        SUM(cc.tcr) AS tcr, SUM(cc.tcw) AS tcw, SUM(cc.tout) AS tout, SUM(cc.cost) AS cost
      FROM cc WHERE cc.task_id IS NOT NULL GROUP BY cc.task_id, cc.b
    ),
    pl AS (
      SELECT ct.task_id AS task_id, ct.b AS b, ct.n AS n, ct.failed AS failed,
        ct.incomplete AS incomplete, ct.unpriced AS unpriced, ct.tin AS tin, ct.tcr AS tcr,
        ct.tcw AS tcw, ct.tout AS tout, ct.cost AS cost, po.row_state AS own_state,
        po.failure_state AS own_failure,
        (CASE WHEN po.row_state = 'projected' THEN po.unit_id ELSE (
          SELECT MIN(hf.unit_id) FROM ${t.observationUnitFacts} hf
            JOIN ${t.observationUnits} hu ON hu.unit_id = hf.unit_id
          WHERE hf.kind = 'host-ref' AND hf.k_ref = ct.task_id AND hu.row_state = 'projected'
            AND COALESCE(hf.k_status, 'present') <> 'deleted' AND ${factVariant('hf', variant)}
        ) END) AS place_unit
      FROM ct LEFT JOIN ${t.observationUnits} po ON po.unit_id = ct.task_id
    ),
    pk AS (
      SELECT pl.task_id AS task_id, pl.b AS b, pl.n AS n, pl.failed AS failed,
        pl.incomplete AS incomplete, pl.unpriced AS unpriced, pl.tin AS tin, pl.tcr AS tcr,
        pl.tcw AS tcw, pl.tout AS tout, pl.cost AS cost, pl.place_unit AS place_unit,
        pu.type AS u_type, pu.capability AS u_capability, pu.started_at AS u_started,
        pu.subject_name_frozen AS u_name,
        (CASE WHEN pl.place_unit IS NOT NULL THEN 'unit'
              WHEN pl.own_state IN ('non-unit', 'tombstone') THEN 'detached'
              WHEN pl.own_failure = 'failed' THEN 'detached'
              ELSE 'missing' END) AS place_kind,
        ${visible} AS visible,
        (CASE WHEN pu.unit_id IS NOT NULL AND ${inScope} THEN 1 ELSE 0 END) AS in_scope,
        (CASE WHEN pu.started_at < ${query.earlierThan} THEN 1 ELSE 0 END) AS early
      FROM pl LEFT JOIN ${t.observationUnits} pu ON pu.unit_id = pl.place_unit
    )`
}

const SUMS = sql.raw(`SUM(pk.n) AS n, SUM(pk.failed) AS failed, SUM(pk.incomplete) AS incomplete,
  SUM(pk.unpriced) AS unpriced, SUM(pk.tin) AS tin, SUM(pk.tcr) AS tcr, SUM(pk.tcw) AS tcw,
  SUM(pk.tout) AS tout, SUM(pk.cost) AS cost`)

function spendOf(row: Record<string, unknown>): ObservationSpend {
  return {
    calls: num(row.n),
    failedCalls: num(row.failed),
    incompleteCalls: num(row.incomplete),
    unpricedCalls: num(row.unpriced),
    tokens: {
      input: num(row.tin),
      cacheRead: num(row.tcr),
      cacheWrite: num(row.tcw),
      output: num(row.tout),
    },
    costNano: num(row.cost),
  }
}

const tokensOf = (spend: ObservationSpend) =>
  spend.tokens.input + spend.tokens.cacheRead + spend.tokens.cacheWrite + spend.tokens.output

export async function queryActualSpend(
  db: PersistenceDb,
  query: ActualSpendQuery,
): Promise<ActualSpendResult> {
  const ctes = placedCtes(db, query)
  const taskless = query.everything
    ? sql` UNION ALL
      SELECT 'taskless' AS place_kind, cc.b AS b, 1 AS visible, 1 AS in_scope, 0 AS early,
        SUM(cc.n) AS n, SUM(cc.failed) AS failed, SUM(cc.incomplete) AS incomplete,
        SUM(cc.unpriced) AS unpriced, SUM(cc.tin) AS tin, SUM(cc.tcr) AS tcr, SUM(cc.tcw) AS tcw,
        SUM(cc.tout) AS tout, SUM(cc.cost) AS cost, 0 AS units
      FROM cc WHERE cc.task_id IS NULL${
        query.viewer.canReadAll ? sql`` : sql` AND cc.owner_user_id = ${query.viewer.userId}`
      }
      GROUP BY cc.b`
    : sql``
  const grouped = await rows(
    db,
    sql`${ctes}
      SELECT pk.place_kind AS place_kind, pk.b AS b, pk.visible AS visible, pk.in_scope AS in_scope,
        pk.early AS early, ${SUMS}, 0 AS units
      FROM pk GROUP BY pk.place_kind, pk.b, pk.visible, pk.in_scope, pk.early
      UNION ALL
      SELECT 'earlier-units' AS place_kind, 0 AS b, 1 AS visible, 1 AS in_scope, 1 AS early,
        0 AS n, 0 AS failed, 0 AS incomplete, 0 AS unpriced, 0 AS tin, 0 AS tcr, 0 AS tcw, 0 AS tout,
        0 AS cost, COUNT(DISTINCT pk.place_unit) AS units
      FROM pk WHERE pk.place_kind = 'unit' AND pk.visible = 1 AND pk.in_scope = 1 AND pk.early = 1
      ${taskless}`,
  )

  const buckets: { start: number; spend: ObservationSpend }[] = []
  let earlierUnits = 0
  let earlierTokens = 0
  let earlierCost = 0
  let detachedCalls = 0
  let detachedTokens = 0
  let detachedCost = 0
  let missing = false
  for (const row of grouped) {
    const kind = text(row.place_kind)
    if (kind === 'earlier-units') {
      earlierUnits = num(row.units)
      continue
    }
    const spend = spendOf(row)
    if (kind === 'missing') {
      if (spend.calls > 0) missing = true
      continue
    }
    const visible = num(row.visible) === 1
    if (kind === 'taskless') {
      buckets.push({ start: num(row.b), spend })
      continue
    }
    if (!visible) continue
    if (kind === 'unit') {
      if (num(row.in_scope) !== 1) continue
      buckets.push({ start: num(row.b), spend })
      if (num(row.early) === 1) {
        earlierTokens += tokensOf(spend)
        earlierCost += spend.costNano
      }
      continue
    }
    // Detached: inside "everything" only.
    if (!query.everything) continue
    buckets.push({ start: num(row.b), spend })
    detachedCalls += spend.calls
    detachedTokens += tokensOf(spend)
    detachedCost += spend.costNano
  }

  const missingTaskIds = missing
    ? (
        await rows(
          db,
          sql`${ctes} SELECT DISTINCT pk.task_id AS task_id FROM pk WHERE pk.place_kind = 'missing'
            ORDER BY pk.task_id LIMIT ${int(Math.max(1, Math.trunc(query.missingLimit)))}`,
        )
      ).map((row) => text(row.task_id))
    : []

  let seen: ActualSpendResult['seen'] = null
  if (query.seenCapability !== null) {
    const own = sql`pk.place_kind = 'unit' AND pk.visible = 1 AND pk.u_type = ${query.seenCapability.type}
      AND pk.u_capability = ${query.seenCapability.capability}`
    const [counted, named] = await Promise.all([
      rows(db, sql`${ctes} SELECT COUNT(DISTINCT pk.place_unit) AS units FROM pk WHERE ${own}`),
      rows(
        db,
        sql`${ctes} SELECT pk.u_name AS u_name FROM pk
          WHERE ${own} AND pk.u_name IS NOT NULL AND pk.u_name <> ''
          ORDER BY pk.u_started DESC, pk.place_unit DESC LIMIT 1`,
      ),
    ])
    seen = {
      units: num(counted[0]?.units),
      newestFrozenName: named[0] === undefined ? null : text(named[0].u_name),
    }
  }

  return {
    buckets,
    earlier: { units: earlierUnits, tokens: earlierTokens, costNano: earlierCost },
    detached: { calls: detachedCalls, tokens: detachedTokens, costNano: detachedCost },
    missingTaskIds,
    seen,
  }
}

export function createActualQueries(db: PersistenceDb): ActualQueries {
  return { spend: (query) => queryActualSpend(db, query) }
}
