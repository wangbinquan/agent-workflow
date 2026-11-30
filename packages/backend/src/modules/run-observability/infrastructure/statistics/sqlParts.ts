// RFC-633 §8 — the SQL pieces every statistic is built from: the units in scope, the fact rows
// they keep under "only" filters (the semantics of `domain/process/parts.ts` `restrictToPart`,
// part by part, in order), the call slices with the calls still running added (design §8.1), group
// keys, and exact nearest-rank quantiles (design §8.2).
//
// Every fragment is plain SQL both engines run: window functions, CASE, integer arithmetic,
// EXISTS. Values are bound parameters; the only text inlined is validated integers and the
// closed vocabularies of the projection.

import {
  PROCESS_CAUSE_GROUP_OF,
  parseObservationModelKey,
  type ObservationBucket,
} from '@agent-workflow/shared'
import { sql, type SQL } from 'drizzle-orm'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type {
  PartRestriction,
  SampleGrouping,
  StatisticsScope,
} from '../../application/statistics/ports'

export const DAY_MS = 86_400_000
const BUCKET_MS: Readonly<Record<ObservationBucket, number>> = {
  '1h': 3_600_000,
  '3h': 3 * 3_600_000,
  day: DAY_MS,
  week: 7 * DAY_MS,
}

/** Calls that started before this many milliseconds ago are never "still running" (design §8.1). */
export const LIVE_CALL_HORIZON_MS = 6 * 3_600_000

export const raw = (text: string): SQL => sql.raw(text)
export const joinSql = (parts: readonly SQL[], separator: string): SQL =>
  sql.join(parts as SQL[], sql.raw(separator))
export const andAll = (parts: readonly (SQL | null | undefined)[]): SQL => {
  const kept = parts.filter((part): part is SQL => part !== null && part !== undefined)
  return kept.length === 0 ? sql`1 = 1` : sql`(${joinSql(kept, ') AND (')})`
}

/** A validated integer, inlined so both engines see one expression in SELECT and GROUP BY. */
export function int(value: number): SQL {
  if (!Number.isSafeInteger(value)) throw new RangeError(`not an integer: ${value}`)
  return sql.raw(String(value))
}

/** A string literal of a closed vocabulary (never user input). */
export function word(value: string): SQL {
  if (!/^[A-Za-z0-9:_.\-]*$/.test(value)) throw new RangeError(`not a vocabulary word: ${value}`)
  return sql.raw(`'${value}'`)
}

export const inList = (expression: SQL, values: readonly string[]): SQL =>
  values.length === 0
    ? sql`1 = 0`
    : sql`${expression} IN (${joinSql(
        values.map((value) => sql`${value}`),
        ', ',
      )})`

/** The raw causes of a cause group. */
export function causesOfGroup(group: string): string[] {
  return Object.entries(PROCESS_CAUSE_GROUP_OF)
    .filter(([, value]) => value === group)
    .map(([cause]) => cause)
}

/** `PROCESS_CAUSE_GROUP_OF` as SQL. */
export function causeGroupOf(column: SQL): SQL {
  const cases = Object.entries(PROCESS_CAUSE_GROUP_OF).map(
    ([cause, group]) => sql`WHEN ${word(cause)} THEN ${word(group)}`,
  )
  return sql`(CASE ${column} ${joinSql(cases, ' ')} ELSE ${column} END)`
}

/** `processSystemWorkOfCall`: a missing or empty kind is `other`. */
export const systemWorkOf = (column: SQL): SQL => sql`COALESCE(NULLIF(${column}, ''), 'other')`

/** Start of the bucket a start time falls in, aligned like `observationBucketStart`. */
export function bucketStartOf(column: SQL, bucket: ObservationBucket, tzOffset: number): SQL {
  const shift = int(Math.trunc(tzOffset) * 60_000)
  if (bucket !== 'week') {
    const size = int(BUCKET_MS[bucket])
    return sql`(((${column} + ${shift}) / ${size}) * ${size} - ${shift})`
  }
  const day = sql`((${column} + ${shift}) / ${int(DAY_MS)})`
  // Day 0 of the epoch was a Thursday: (day + 3) mod 7 is 0 on Mondays.
  return sql`((${day} - ((${day} + 3) % 7)) * ${int(DAY_MS)} - ${shift})`
}

// --- the units in scope --------------------------------------------------------------------

/** The group key a unit dimension or a time bucket gives a unit row `o`. */
export function unitGroupKey(grouping: SampleGrouping): SQL {
  switch (grouping.kind) {
    case 'unit':
      switch (grouping.dimension) {
        case 'type':
          return sql`o.type`
        case 'capability':
          return sql`(o.type || ':' || o.capability)`
        case 'origin':
          return sql`o.origin`
        case 'owner':
          return sql`COALESCE(o.owner_user_id, '-')`
        case 'version':
          return sql`COALESCE(CAST(o.subject_revision AS TEXT), '-')`
      }
      break
    case 'bucket':
      return bucketStartOf(sql`o.started_at`, grouping.bucket, grouping.tzOffset)
    default:
      return sql`''`
  }
}

/** Conditions on `observation_units o` for the scope. */
export function scopeConditions(db: object, scope: StatisticsScope): SQL {
  const t = tablesOf(db)
  const conditions: SQL[] = [
    sql`o.row_state = 'projected'`,
    sql`o.started_at >= ${scope.from}`,
    sql`o.started_at < ${scope.to}`,
    inList(sql`o.type`, scope.types),
  ]
  if (scope.capability !== null) conditions.push(sql`o.capability = ${scope.capability}`)
  if (scope.unitId !== null) conditions.push(sql`o.unit_id = ${scope.unitId}`)
  if (scope.attribute !== null) {
    const { kind, key } = scope.attribute
    if (kind === 'origin') conditions.push(sql`o.origin = ${key}`)
    else if (kind === 'owner')
      conditions.push(key === '-' ? sql`o.owner_user_id IS NULL` : sql`o.owner_user_id = ${key}`)
    else
      conditions.push(
        key === '-'
          ? sql`o.subject_revision IS NULL`
          : /^(0|[1-9][0-9]{0,8})$/.test(key)
            ? sql`o.subject_revision = ${Number(key)}`
            : // A key no revision has matches nothing (as the in-memory engine's string match).
              sql`1 = 0`,
      )
  }
  if (scope.revision !== null) {
    conditions.push(
      scope.revision.side === 'current'
        ? sql`(o.subject_revision IS NOT NULL AND o.subject_revision >= ${scope.revision.split})`
        : sql`(o.subject_revision IS NULL OR o.subject_revision < ${scope.revision.split})`,
    )
  }
  if (scope.tokenSample === true) conditions.push(sql`o.token_sample = TRUE`)
  if (!scope.viewer.canReadAll) {
    conditions.push(
      sql`EXISTS (SELECT 1 FROM ${t.observationUnitViewers} v WHERE v.unit_id = o.unit_id AND v.user_id = ${scope.viewer.userId})`,
    )
  }
  return andAll(conditions)
}

/** `u`: the units in scope with their group key `g` and the columns statistics read. */
export function unitsCte(db: object, scope: StatisticsScope, grouping: SampleGrouping): SQL {
  const t = tablesOf(db)
  return sql`u AS (
    SELECT o.unit_id AS unit_id, ${unitGroupKey(grouping)} AS g, o.status AS status,
      o.started_at AS started_at, o.last_projected_at AS last_projected_at, o.token_sample AS token_sample
    FROM ${t.observationUnits} o
    WHERE ${scopeConditions(db, scope)}
  )`
}

// --- fact rows kept under "only" filters ---------------------------------------------------

export type AtomKind =
  | 'execution'
  | 'run'
  | 'failure-code'
  | 'call-slice'
  | 'model-slice'
  | 'wrapper'
  | 'gate-round'
  | 'invoked'

/** Which slices a derived set (an agent's runs, the stages it worked on) is read from. */
type SliceUse = 'calls' | 'models' | 'both'

export type GroupDimension = 'stage' | 'agent' | 'model' | 'cause' | 'system'

/** The kinds of rows each part keeps (`restrictToPart`: what it does not list, it drops). */
const KEEPS: Readonly<Record<GroupDimension, ReadonlySet<AtomKind>>> = {
  stage: new Set([
    'execution',
    'run',
    'failure-code',
    'call-slice',
    'model-slice',
    'wrapper',
    'gate-round',
    'invoked',
  ]),
  cause: new Set(['execution', 'run', 'call-slice', 'model-slice']),
  agent: new Set(['run', 'call-slice', 'model-slice', 'gate-round']),
  model: new Set(['run', 'model-slice']),
  system: new Set(['execution', 'run', 'call-slice', 'model-slice']),
}

/**
 * Where failure codes come from after the parts: the failure-code rows (filtered by stage), the
 * failed runs kept (a cause, an agent or a model recomputes them, `failureCodesOfRuns`), or none
 * (system work has none).
 */
export type FailureSource = 'rows' | 'runs' | 'none'

export function failureSourceOf(kinds: readonly GroupDimension[]): FailureSource {
  let source: FailureSource = 'rows'
  for (const kind of kinds) {
    if (kind === 'system') source = 'none'
    else if (kind !== 'stage') source = 'runs'
  }
  return source
}

/** Whether a kind of row survives every part. */
export function keptKind(kinds: readonly GroupDimension[], atom: AtomKind): boolean {
  if (atom === 'failure-code') return failureSourceOf(kinds) === 'rows'
  return kinds.every((kind) => KEEPS[kind].has(atom))
}

/** A restriction context: the parts so far, used to build the slice sets derived rules read. */
export interface RestrictionContext {
  readonly db: object
  readonly parts: readonly PartRestriction[]
  /** The SQL of the slice sources (`sliceSourceSql`), by kind. */
  readonly sliceSource: (kind: 'call' | 'model') => SQL
}

/** Conditions a row `alias` of `atom` must meet to survive `parts` (no grouping part). */
export function restrictionOf(
  context: RestrictionContext,
  atom: AtomKind,
  alias: string,
  parts: readonly PartRestriction[] = context.parts,
): SQL {
  const conditions: SQL[] = []
  parts.forEach((part, index) => {
    const before = parts.slice(0, index)
    conditions.push(partCondition(context, atom, alias, part, before))
  })
  return andAll(conditions)
}

const a = (alias: string, column: string): SQL => sql.raw(`${alias}.${column}`)

/** Conditions of one part on one kind of row, given the parts applied before it. */
function partCondition(
  context: RestrictionContext,
  atom: AtomKind,
  alias: string,
  part: PartRestriction,
  before: readonly PartRestriction[],
): SQL {
  const col = (column: string) => a(alias, column)
  if (!KEEPS[part.kind].has(atom)) return sql`1 = 0`
  switch (part.kind) {
    case 'stage': {
      const keys = part.stageKeys ?? [part.key]
      if (atom === 'gate-round')
        return sql`(${inList(col('k_stage'), keys)} OR (${col('k_gate_kind')} = 'review' AND ${inList(col('k_related'), keys)}))`
      return inList(col('k_stage'), keys)
    }
    case 'cause':
      return inList(col('k_cause'), causesOfGroup(part.key))
    case 'system':
      return sql`(${col('k_cause')} = 'system' AND ${systemWorkOf(col('k_system'))} = ${part.key})`
    case 'agent': {
      if (atom === 'call-slice' || atom === 'model-slice') return sql`${col('k_agent')} = ${part.key}`
      if (atom === 'run')
        return derivedExists(context, alias, 'both', before, sql`s.k_agent = ${part.key}`, 'run')
      // Gates: the unit's own reviews and questions about a stage the agent worked on.
      return sql`(COALESCE(${col('b_inherited')}, FALSE) = FALSE AND ${col('k_gate_kind')} IN ('review', 'clarify') AND ${col('k_related')} IS NOT NULL AND ${derivedExists(context, alias, 'both', before, sql`s.k_agent = ${part.key}`, 'stage')})`
    }
    case 'model': {
      const key = parseObservationModelKey(part.key)
      if (key === null) return sql`1 = 0`
      const matches = sql`s.k_runtime = ${key.runtimeKey} AND s.k_model = ${key.model}`
      if (atom === 'model-slice')
        return sql`(${col('k_runtime')} = ${key.runtimeKey} AND ${col('k_model')} = ${key.model})`
      return derivedExists(context, alias, 'models', before, matches, 'run')
    }
  }
}

/**
 * EXISTS a slice of the same unit, kept by the parts before, that matches `match` and points at
 * the row: its run (`run`) or, for a gate, the stage the gate relates to (`stage`).
 */
function derivedExists(
  context: RestrictionContext,
  alias: string,
  use: SliceUse,
  before: readonly PartRestriction[],
  match: SQL,
  link: 'run' | 'stage',
): SQL {
  const kinds: ('call' | 'model')[] = use === 'both' ? ['call', 'model'] : ['model']
  const checks = kinds.map((kind) => {
    const atom: AtomKind = kind === 'call' ? 'call-slice' : 'model-slice'
    // A part before that keeps no slices of this kind leaves nothing to derive from.
    if (!before.every((part) => KEEPS[part.kind].has(atom))) return sql`1 = 0`
    const linkCondition =
      link === 'run'
        ? sql`s.k_run = ${a(alias, 'k_run')}`
        : sql`s.k_stage = ${a(alias, 'k_related')}`
    return sql`EXISTS (SELECT 1 FROM (${context.sliceSource(kind)}) s WHERE s.unit_id = ${a(alias, 'unit_id')} AND ${match} AND ${linkCondition} AND ${restrictionOf(context, atom, 's', before)})`
  })
  return sql`(${joinSql(checks, ' OR ')})`
}

// --- call slices with the calls still running ----------------------------------------------

/** What every row read for a scope has in common: its unit's start, type and capability. */
export interface SliceWindow {
  readonly from: number
  readonly to: number
  readonly types: readonly string[]
  readonly capability: string | null
  /** Design §2.2 #7: which view of a workgroup's member rows the viewer reads. */
  readonly variant: 'raw' | 'folded'
}

/** The window of a scope, for its fact rows. */
export function sliceWindowOf(scope: StatisticsScope): SliceWindow {
  return {
    from: scope.from,
    to: scope.to,
    types: scope.types,
    capability: scope.capability,
    variant: scope.viewer.canReadAll ? 'raw' : 'folded',
  }
}

/** A fact row every viewer reads, or one of the viewer's view (design §2.2 #7). */
export function variantCondition(alias: string, scope: Pick<SliceWindow, 'variant'>): SQL {
  return sql`(${a(alias, 'k_variant')} = '' OR ${a(alias, 'k_variant')} = ${scope.variant})`
}

/**
 * The window conditions on a fact row or a unit row (both carry the three columns); fact rows are
 * also kept to the viewer's view.
 */
export function windowConditions(
  alias: string,
  scope: SliceWindow,
  rows: 'facts' | 'units' = 'facts',
): SQL {
  return andAll([
    sql`${a(alias, 'started_at')} >= ${scope.from}`,
    sql`${a(alias, 'started_at')} < ${scope.to}`,
    inList(a(alias, 'type'), scope.types),
    scope.capability === null ? null : sql`${a(alias, 'capability')} = ${scope.capability}`,
    rows === 'facts' ? variantCondition(alias, scope) : null,
  ])
}


/**
 * The projected slices of one kind, with every call not in them added as a slice of its own:
 * still running, or ended after its unit was last projected (design §8.1). A call is found
 * through the `call-place` row its unit's projection wrote; one made since has none yet and
 * joins at the next projection, a couple of seconds later (design §5.6).
 */
export function sliceSourceSql(
  db: object,
  kind: 'call' | 'model',
  asOf: number,
  scope: SliceWindow,
): SQL {
  const t = tablesOf(db)
  const factKind = kind === 'call' ? 'call-slice' : 'model-slice'
  const projected = sql`SELECT f.unit_id AS unit_id, f.k_stage AS k_stage, f.k_cause AS k_cause,
      f.k_system AS k_system, f.k_run AS k_run, f.k_node_run AS k_node_run, f.k_agent AS k_agent,
      f.k_agent_name AS k_agent_name, f.k_runtime AS k_runtime, f.k_runtime_name AS k_runtime_name,
      f.k_protocol AS k_protocol, f.k_model AS k_model, f.n_calls AS n_calls, f.n_ended AS n_ended,
      f.n_failed AS n_failed, COALESCE(f.n_incomplete, 0) AS n_incomplete, f.n_unpriced AS n_unpriced,
      f.n_duration_ms AS n_duration_ms, f.n_tok_input AS n_tok_input,
      f.n_tok_cache_read AS n_tok_cache_read, f.n_tok_cache_write AS n_tok_cache_write,
      f.n_tok_output AS n_tok_output, f.n_tokens AS n_tokens, f.n_cost_nano AS n_cost_nano,
      f.seq AS seq, f.started_at AS started_at
    FROM ${t.observationUnitFacts} f WHERE f.kind = ${word(factKind)} AND ${windowConditions('f', scope)}`
  const horizon = asOf - LIVE_CALL_HORIZON_MS
  const callBase = sql`FROM ${t.observationCalls} c
      JOIN ${t.observationUnitFacts} p ON p.kind = 'call-place' AND p.k_ref = c.id
      JOIN ${t.observationUnits} lo ON lo.unit_id = p.unit_id
    WHERE (c.status = 'running' OR ((lo.last_projected_at IS NULL OR c.ended_at > lo.last_projected_at)
        AND c.started_at >= ${horizon})) AND c.started_at <= ${asOf} AND ${windowConditions('lo', scope, 'units')}
      AND ${variantCondition('p', scope)}`
  const agentKey = sql`(CASE WHEN c.agent_id IS NOT NULL AND c.agent_id <> '' THEN c.agent_id ELSE '~' || c.agent_name END)`
  const runtimeKey = sql`COALESCE(c.runtime_id, 'builtin:' || c.protocol)`
  const ended = sql`(CASE WHEN c.ended_at IS NOT NULL THEN 1 ELSE 0 END)`
  const failed = sql`(CASE WHEN c.status IN ('failed', 'interrupted') THEN 1 ELSE 0 END)`
  const duration = sql`(CASE WHEN c.ended_at IS NOT NULL THEN c.ended_at - c.started_at ELSE 0 END)`
  if (kind === 'call') {
    const live = sql`SELECT p.unit_id AS unit_id, p.k_stage AS k_stage, p.k_cause AS k_cause,
        p.k_system AS k_system, p.k_run AS k_run, p.k_node_run AS k_node_run, ${agentKey} AS k_agent,
        c.agent_name AS k_agent_name, ${runtimeKey} AS k_runtime, c.runtime_name AS k_runtime_name,
        c.protocol AS k_protocol, NULL AS k_model, 1 AS n_calls, ${ended} AS n_ended,
        ${failed} AS n_failed,
        (CASE WHEN c.usage_state <> 'complete' THEN 1 ELSE 0 END) AS n_incomplete,
        (CASE WHEN c.cost_state IN ('unpriced', 'partial') THEN 1 ELSE 0 END) AS n_unpriced,
        ${duration} AS n_duration_ms, c.input_tokens AS n_tok_input,
        c.cache_read_tokens AS n_tok_cache_read, c.cache_write_tokens AS n_tok_cache_write,
        c.output_tokens AS n_tok_output,
        (c.input_tokens + c.cache_read_tokens + c.cache_write_tokens + c.output_tokens) AS n_tokens,
        c.cost_nano AS n_cost_nano, 1000000000 + p.seq AS seq, lo.started_at AS started_at
      ${callBase}`
    return sql`${projected} UNION ALL ${live}`
  }
  const missing = sql`cm.call_id IS NULL`
  const part = (call: string, model: string) =>
    sql.raw(`(CASE WHEN cm.call_id IS NULL THEN c.${call} ELSE cm.${model} END)`)
  const modelTokens = sql`(cm.input_tokens + cm.cache_read_tokens + cm.cache_write_tokens + cm.output_tokens)`
  const live = sql`SELECT p.unit_id AS unit_id, p.k_stage AS k_stage, p.k_cause AS k_cause,
      p.k_system AS k_system, p.k_run AS k_run, p.k_node_run AS k_node_run, ${agentKey} AS k_agent,
      c.agent_name AS k_agent_name, ${runtimeKey} AS k_runtime, c.runtime_name AS k_runtime_name,
      c.protocol AS k_protocol, COALESCE(cm.model, '') AS k_model, 1 AS n_calls, ${ended} AS n_ended,
      ${failed} AS n_failed, 0 AS n_incomplete,
      (CASE WHEN (${missing} AND c.cost_state IN ('unpriced', 'partial'))
              OR (cm.cost_state IN ('unpriced', 'partial') AND ${modelTokens} > 0) THEN 1 ELSE 0 END) AS n_unpriced,
      ${duration} AS n_duration_ms, ${part('input_tokens', 'input_tokens')} AS n_tok_input,
      ${part('cache_read_tokens', 'cache_read_tokens')} AS n_tok_cache_read,
      ${part('cache_write_tokens', 'cache_write_tokens')} AS n_tok_cache_write,
      ${part('output_tokens', 'output_tokens')} AS n_tok_output,
      (${part('input_tokens', 'input_tokens')} + ${part('cache_read_tokens', 'cache_read_tokens')}
        + ${part('cache_write_tokens', 'cache_write_tokens')} + ${part('output_tokens', 'output_tokens')}) AS n_tokens,
      (CASE WHEN ${missing} THEN c.cost_nano ELSE COALESCE(cm.cost_nano, 0) END) AS n_cost_nano,
      1000000000 + p.seq AS seq, lo.started_at AS started_at
    FROM ${t.observationCalls} c
      JOIN ${t.observationUnitFacts} p ON p.kind = 'call-place' AND p.k_ref = c.id
      JOIN ${t.observationUnits} lo ON lo.unit_id = p.unit_id
      LEFT JOIN ${t.observationCallModels} cm ON cm.call_id = c.id
    WHERE (c.status = 'running' OR ((lo.last_projected_at IS NULL OR c.ended_at > lo.last_projected_at)
        AND c.started_at >= ${horizon})) AND c.started_at <= ${asOf} AND ${windowConditions('lo', scope, 'units')}
      AND ${variantCondition('p', scope)}`
  return sql`${projected} UNION ALL ${live}`
}

/**
 * The live part alone, per unit: what a unit's calls added since its projection. Whole-run
 * statistics read a unit's usage from its row; this is added to it.
 */
export function liveUnitUsageSql(db: object, asOf: number, scope: SliceWindow): SQL {
  const t = tablesOf(db)
  const horizon = asOf - LIVE_CALL_HORIZON_MS
  return sql`SELECT p.unit_id AS unit_id, COUNT(*) AS calls,
      SUM(CASE WHEN c.ended_at IS NOT NULL THEN 1 ELSE 0 END) AS calls_ended,
      SUM(CASE WHEN c.status IN ('failed', 'interrupted') THEN 1 ELSE 0 END) AS calls_failed,
      SUM(CASE WHEN c.usage_state <> 'complete' THEN 1 ELSE 0 END) AS calls_incomplete,
      SUM(CASE WHEN c.cost_state IN ('unpriced', 'partial') THEN 1 ELSE 0 END) AS calls_unpriced,
      SUM(c.input_tokens) AS tok_input, SUM(c.cache_read_tokens) AS tok_cache_read,
      SUM(c.cache_write_tokens) AS tok_cache_write, SUM(c.output_tokens) AS tok_output,
      SUM(c.cost_nano) AS cost_nano
    FROM ${t.observationCalls} c
      JOIN ${t.observationUnitFacts} p ON p.kind = 'call-place' AND p.k_ref = c.id
      JOIN ${t.observationUnits} lo ON lo.unit_id = p.unit_id
    WHERE (c.status = 'running' OR ((lo.last_projected_at IS NULL OR c.ended_at > lo.last_projected_at)
        AND c.started_at >= ${horizon})) AND c.started_at <= ${asOf} AND ${windowConditions('lo', scope, 'units')}
      AND ${variantCondition('p', scope)}
    GROUP BY p.unit_id`
}

// --- quantiles --------------------------------------------------------------------------------

/**
 * Exact nearest-rank quantiles per group (design §8.2): ⌈n/2⌉ and ⌈9n/10⌉, the ranks
 * `nearestRank` reads (`domain/statistics.ts:6-10`), with the sample's size and sum. `values` is a
 * query with columns `g` and `v`; null values are left out, like a sample without them.
 */
export function quantilesSql(values: SQL): SQL {
  return sql`SELECT q.g AS g, MAX(q.n) AS n, SUM(q.v) AS total,
      MAX(CASE WHEN q.rn = (q.n + 1) / 2 THEN q.v END) AS p50,
      MAX(CASE WHEN q.rn = (9 * q.n + 9) / 10 THEN q.v END) AS p90
    FROM (
      SELECT r.g AS g, r.v AS v,
        ROW_NUMBER() OVER (PARTITION BY r.g ORDER BY r.v) AS rn,
        COUNT(*) OVER (PARTITION BY r.g) AS n
      FROM (${values}) r WHERE r.v IS NOT NULL
    ) q GROUP BY q.g`
}

/** The column list of a grouping part: what a row of an atom kind is grouped by. */
/**
 * The separator of keys made of two columns (a runtime and a model). PostgreSQL text cannot hold
 * NUL, so this is the unit separator, which neither a runtime key nor a model name contains.
 */
export const KEY_SEPARATOR = '\u001f'

export function partGroupKey(dimension: GroupDimension, alias: string): SQL {
  const col = (column: string) => a(alias, column)
  switch (dimension) {
    case 'agent':
      return col('k_agent')
    case 'model':
      return sql`(${col('k_runtime')} || ${KEY_SEPARATOR} || ${col('k_model')})`
    case 'cause':
      return causeGroupOf(col('k_cause'))
    case 'system':
      return systemWorkOf(col('k_system'))
    case 'stage':
      return col('k_stage')
  }
}

export function groupDimensionOf(grouping: SampleGrouping): GroupDimension | null {
  switch (grouping.kind) {
    case 'stage':
    case 'agent':
    case 'model':
    case 'cause':
    case 'system':
      return grouping.kind
    default:
      return null
  }
}

/** A `VALUES` list as a derived table, or an empty table of the same columns. */
/**
 * A small inline table. PostgreSQL types an untyped NULL (and an untyped parameter) as text, so a
 * column compared with numbers must say so: give its type in `types` (used for the empty table)
 * and its values as `int(...)` literals.
 */
export function valuesTable(
  columns: readonly string[],
  rows: readonly (readonly SQL[])[],
  types: Readonly<Record<string, 'INTEGER' | 'TEXT'>> = {},
): SQL {
  if (rows.length === 0) {
    const nulls = columns.map((column) =>
      sql.raw(`CAST(NULL AS ${types[column] ?? 'TEXT'}) AS ${column}`),
    )
    return sql`(SELECT ${joinSql(nulls, ', ')} WHERE 1 = 0)`
  }
  const selects = rows.map(
    (row) =>
      sql`SELECT ${joinSql(
        row.map((value, index) => sql`${value} AS ${sql.raw(columns[index]!)}`),
        ', ',
      )}`,
  )
  return sql`(${joinSql(selects, ' UNION ALL ')})`
}
