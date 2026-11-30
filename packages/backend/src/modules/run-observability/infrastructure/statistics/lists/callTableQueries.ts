// RFC-633 §8.7 — the call table in SQL: the calls of the units that started in the window (made
// whenever), found through the `call-place` row their unit's projection wrote for each, and the
// calls that belong to no task made in the window; newest first (start, then id), paged, with
// the exact total over the same filter (running calls included).
//
// "Only" filters: a stage, a cause or a system kind by where the projection placed each call; an
// agent and a model by the call ledger's own keys, as `callsOf` applies them (`callPersistence.ts`
// `agentKeyOf`, `usedModel`).

import { sql, type SQL } from 'drizzle-orm'
import type {
  ObservationCallStatus,
  ObservationCostState,
  ObservationUsageState,
} from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { CallModelKey, CallModelRow, CallRow } from '../../../application/ports/callStore'
import type {
  CallTableQueries,
  CallTableQuery,
  ListCallPart,
  ListCallRow,
  ListPlatformCalls,
  ListUnitCalls,
  ListUnitRef,
} from '../../../application/statistics/lists/ports'
import { systemWorkOf, windowConditions } from '../sqlParts'
import {
  andAll,
  batchesOf,
  inList,
  int,
  joinSql,
  num,
  numOrNull,
  rows,
  scopeUnitConditions,
  sliceWindowOfList,
  text,
  textOrNull,
  unitRefColumns,
  unitRefOf,
} from './listSql'
import { createListUnitReads } from './unitReads'

/** `coalesce(agent_id, '~' || agent_name)`: the call ledger's agent key. */
const agentKeyOfCall = sql`COALESCE(c.agent_id, '~' || c.agent_name)`
/** The price-line key; calls recorded before built-in keys existed fall back to theirs. */
const runtimeKeyOfCall = sql`COALESCE(c.runtime_id, 'builtin:' || c.protocol)`

/** Calls that used one model of one runtime; `''` also a call without any model row. */
function usedModel(db: object, key: CallModelKey): SQL {
  const t = tablesOf(db)
  const row = sql`EXISTS (SELECT 1 FROM ${t.observationCallModels} um WHERE um.call_id = c.id AND um.model = ${key.model})`
  const none = sql`NOT EXISTS (SELECT 1 FROM ${t.observationCallModels} un WHERE un.call_id = c.id)`
  return sql`(${runtimeKeyOfCall} = ${key.runtimeKey} AND ${key.model === '' ? sql`(${row} OR ${none})` : row})`
}

/** The condition an "only" filter puts on a call `c` and its place `p`. */
function partCondition(db: object, part: ListCallPart | null): SQL | null {
  if (part === null) return null
  switch (part.kind) {
    case 'stage':
      return inList(sql`p.k_stage`, part.stageKeys)
    case 'cause':
      return inList(sql`p.k_cause`, part.causes)
    case 'system':
      return sql`(p.k_cause = 'system' AND ${systemWorkOf(sql`p.k_system`)} = ${part.key})`
    case 'agent':
      return sql`${agentKeyOfCall} = ${part.key}`
    case 'model':
      return usedModel(db, part.model)
  }
}

/** The calls of the units of the scope: `FROM … WHERE …` over the calls, their places and units. */
function unitCallsFrom(db: object, units: ListUnitCalls, extra: SQL | null = null): SQL {
  const t = tablesOf(db)
  return sql`FROM ${t.observationUnitFacts} p
      JOIN ${t.observationUnits} o ON o.unit_id = p.unit_id
      JOIN ${t.observationCalls} c ON c.id = p.k_ref
    WHERE ${andAll([
      sql`p.kind = 'call-place'`,
      windowConditions('p', sliceWindowOfList(units.scope, units.window)),
      scopeUnitConditions(db, units.scope),
      partCondition(db, units.part),
      extra,
    ])}`
}

/** Calls that belong to no task: every owner's, or the viewer's own. */
function platformCallsFrom(db: object, platform: ListPlatformCalls, extra: SQL | null = null): SQL {
  const t = tablesOf(db)
  return sql`FROM ${t.observationCalls} c WHERE ${andAll([
    sql`c.task_id IS NULL`,
    sql`c.started_at >= ${platform.window.from}`,
    sql`c.started_at < ${platform.window.to}`,
    platform.viewer.canReadAll ? null : sql`c.owner_user_id = ${platform.viewer.userId}`,
    platform.agentKey === null ? null : sql`${agentKeyOfCall} = ${platform.agentKey}`,
    platform.model === null ? null : usedModel(db, platform.model),
    platform.systemKind === null ? null : sql`c.system_kind = ${platform.systemKind}`,
    extra,
  ])}`
}

function callRowOf(row: Record<string, unknown>): CallRow {
  return {
    id: text(row.id),
    purpose: text(row.purpose) === 'system' ? 'system' : 'task',
    taskId: textOrNull(row.task_id),
    nodeRunId: textOrNull(row.node_run_id),
    systemKind: textOrNull(row.system_kind),
    systemLabel: textOrNull(row.system_label),
    ownerUserId: textOrNull(row.owner_user_id),
    agentId: textOrNull(row.agent_id),
    agentName: text(row.agent_name),
    runtimeId: textOrNull(row.runtime_id),
    runtimeName: textOrNull(row.runtime_name),
    protocol: text(row.protocol),
    startedAt: num(row.started_at),
    status: text(row.status) as ObservationCallStatus,
    endedAt: numOrNull(row.ended_at),
    usageState: text(row.usage_state) as ObservationUsageState,
    input: num(row.input_tokens),
    cacheRead: num(row.cache_read_tokens),
    cacheWrite: num(row.cache_write_tokens),
    output: num(row.output_tokens),
    reasoning: num(row.reasoning_tokens),
    costNano: num(row.cost_nano),
    costState: text(row.cost_state) as ObservationCostState,
  }
}

function modelRowOf(row: Record<string, unknown>): CallModelRow {
  return {
    callId: text(row.call_id),
    model: text(row.model),
    input: num(row.input_tokens),
    cacheRead: num(row.cache_read_tokens),
    cacheWrite: num(row.cache_write_tokens),
    output: num(row.output_tokens),
    reasoning: num(row.reasoning_tokens),
    costNano: numOrNull(row.cost_nano),
    costState: text(row.cost_state) as ObservationCostState,
  }
}

export async function queryCallPage(
  db: PersistenceDb,
  query: CallTableQuery,
): Promise<{ readonly total: number; readonly rows: readonly ListCallRow[] }> {
  const t = tablesOf(db)
  const selects: SQL[] = []
  if (query.units !== null)
    selects.push(
      sql`SELECT DISTINCT c.id AS call_id, c.started_at AS call_started ${unitCallsFrom(db, query.units)}`,
    )
  if (query.platform !== null)
    selects.push(
      sql`SELECT c.id AS call_id, c.started_at AS call_started ${platformCallsFrom(db, query.platform)}`,
    )
  if (selects.length === 0) return { total: 0, rows: [] }
  const matched = sql`(${joinSql(selects, ' UNION ALL ')}) m`
  const [counted] = await rows(db, sql`SELECT COUNT(*) AS total FROM ${matched}`)
  const total = num(counted?.total)
  const limit = Math.max(0, Math.trunc(query.limit))
  const offset = Math.max(0, Math.trunc(query.offset))
  if (total === 0 || limit === 0 || offset >= total) return { total, rows: [] }
  const page = await rows(
    db,
    sql`SELECT m.call_id AS call_id FROM ${matched}
      ORDER BY m.call_started DESC, m.call_id DESC LIMIT ${int(limit)} OFFSET ${int(offset)}`,
  )
  const ids = page.map((row) => text(row.call_id))

  const calls = new Map<string, CallRow>()
  const models = new Map<string, CallModelRow[]>()
  const places = new Map<string, NonNullable<ListCallRow['place']>>()
  for (const batch of batchesOf(ids)) {
    const [callRows, modelRows, placeRows] = await Promise.all([
      rows(
        db,
        sql`SELECT c.id AS id, c.purpose AS purpose, c.task_id AS task_id, c.node_run_id AS node_run_id,
            c.system_kind AS system_kind, c.system_label AS system_label, c.owner_user_id AS owner_user_id,
            c.agent_id AS agent_id, c.agent_name AS agent_name, c.runtime_id AS runtime_id,
            c.runtime_name AS runtime_name, c.protocol AS protocol, c.status AS status,
            c.started_at AS started_at, c.ended_at AS ended_at, c.usage_state AS usage_state,
            c.input_tokens AS input_tokens, c.cache_read_tokens AS cache_read_tokens,
            c.cache_write_tokens AS cache_write_tokens, c.output_tokens AS output_tokens,
            c.reasoning_tokens AS reasoning_tokens, c.cost_nano AS cost_nano, c.cost_state AS cost_state
          FROM ${t.observationCalls} c WHERE ${inList(sql`c.id`, batch)}`,
      ),
      rows(
        db,
        sql`SELECT cm.call_id AS call_id, cm.model AS model, cm.input_tokens AS input_tokens,
            cm.cache_read_tokens AS cache_read_tokens, cm.cache_write_tokens AS cache_write_tokens,
            cm.output_tokens AS output_tokens, cm.reasoning_tokens AS reasoning_tokens,
            cm.cost_nano AS cost_nano, cm.cost_state AS cost_state
          FROM ${t.observationCallModels} cm WHERE ${inList(sql`cm.call_id`, batch)}
          ORDER BY cm.call_id, cm.model`,
      ),
      query.units === null
        ? Promise.resolve([] as Record<string, unknown>[])
        : rows(
            db,
            sql`SELECT p.k_ref AS call_id, p.k_stage AS stage_key, p.k_cause AS cause, ${unitRefColumns('o')}
              ${unitCallsFrom(db, query.units, inList(sql`p.k_ref`, batch))}
              ORDER BY p.k_ref, o.unit_id`,
          ),
    ])
    for (const row of callRows) calls.set(text(row.id), callRowOf(row))
    for (const row of modelRows) {
      const model = modelRowOf(row)
      const list = models.get(model.callId)
      if (list) list.push(model)
      else models.set(model.callId, [model])
    }
    for (const row of placeRows) {
      const callId = text(row.call_id)
      if (places.has(callId)) continue
      const unit: ListUnitRef = unitRefOf(row)
      places.set(callId, {
        unit,
        stageKey: textOrNull(row.stage_key),
        cause: textOrNull(row.cause),
      })
    }
  }
  return {
    total,
    rows: ids.flatMap((id) => {
      const call = calls.get(id)
      if (call === undefined) return []
      return [
        {
          call,
          models: models.get(id) ?? [],
          place: call.taskId === null ? null : (places.get(id) ?? null),
        },
      ]
    }),
  }
}

export function createCallTableQueries(db: PersistenceDb): CallTableQueries {
  return {
    ...createListUnitReads(db),
    page: (query) => queryCallPage(db, query),
  }
}
