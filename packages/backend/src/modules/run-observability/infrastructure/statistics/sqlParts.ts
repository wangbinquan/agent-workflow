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
import { engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  runWithQueryPriority,
  type PartRestriction,
  type SampleGrouping,
  type StatisticsScope,
} from '../../application/statistics/ports'

/**
 * Executes one statistics SQL read through the active live-summary priority gate when running
 * inside a PostgreSQL live-page summary (yielding between individual SQL statements so shorter
 * windows preempt longer windows while capping total concurrent PG SQL statements to 1).
 */
export function statsRows(db: PersistenceDb, query: SQL): Promise<Record<string, unknown>[]> {
  return runWithQueryPriority(
    async () => (await Promise.resolve(rawRows(db, query))) as Record<string, unknown>[],
  )
}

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
  if (!/^[A-Za-z0-9:_.-]*$/.test(value)) throw new RangeError(`not a vocabulary word: ${value}`)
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

/** The group key a unit dimension or a time bucket gives a unit row `alias`. */
export function unitGroupKey(grouping: SampleGrouping, alias = 'o'): SQL {
  const col = (column: string) => a(alias, column)
  switch (grouping.kind) {
    case 'unit':
      switch (grouping.dimension) {
        case 'type':
          return col('type')
        case 'capability':
          return sql`(${col('type')} || ':' || ${col('capability')})`
        case 'origin':
          return col('origin')
        case 'owner':
          return sql`COALESCE(${col('owner_user_id')}, '-')`
        case 'version':
          return sql`COALESCE(CAST(${col('subject_revision')} AS TEXT), '-')`
      }
      break
    case 'bucket':
      return bucketStartOf(col('started_at'), grouping.bucket, grouping.tzOffset)
    default:
      return sql`''`
  }
}

/**
 * True when every filter of `scope` is already carried on `observation_unit_facts`
 * (`started_at`, `type`, `capability`), and fact rows only ever exist for `row_state = 'projected'`
 * units — so fact queries do not need to join `observation_units`.
 */
export function factsSatisfyScope(scope: StatisticsScope): boolean {
  return (
    scope.viewer.canReadAll &&
    scope.attribute === null &&
    scope.revision === null &&
    scope.unitId === null &&
    scope.tokenSample !== true
  )
}

/** The group key computed directly from a fact row `alias`, or null when unit-only columns are needed. */
export function factGroupKey(grouping: SampleGrouping, alias = 'f'): SQL | null {
  switch (grouping.kind) {
    case 'unit':
      if (grouping.dimension === 'type') return a(alias, 'type')
      if (grouping.dimension === 'capability')
        return sql`(${a(alias, 'type')} || ':' || ${a(alias, 'capability')})`
      return null
    case 'bucket':
      return bucketStartOf(a(alias, 'started_at'), grouping.bucket, grouping.tzOffset)
    default:
      return sql`''`
  }
}

/** Conditions on `observation_units` (`alias`) for the scope. */
export function scopeConditions(db: object, scope: StatisticsScope, alias = 'o'): SQL {
  const t = tablesOf(db)
  const col = (column: string) => a(alias, column)
  const conditions: SQL[] = [
    sql`${col('row_state')} = 'projected'`,
    sql`${col('started_at')} >= ${scope.from}`,
    sql`${col('started_at')} < ${scope.to}`,
    inList(col('type'), scope.types),
  ]
  if (scope.capability !== null) conditions.push(sql`${col('capability')} = ${scope.capability}`)
  if (scope.unitId !== null) conditions.push(sql`${col('unit_id')} = ${scope.unitId}`)
  if (scope.attribute !== null) {
    const { kind, key } = scope.attribute
    if (kind === 'origin') conditions.push(sql`${col('origin')} = ${key}`)
    else if (kind === 'owner')
      conditions.push(
        key === '-' ? sql`${col('owner_user_id')} IS NULL` : sql`${col('owner_user_id')} = ${key}`,
      )
    else
      conditions.push(
        key === '-'
          ? sql`${col('subject_revision')} IS NULL`
          : /^(0|[1-9][0-9]{0,8})$/.test(key)
            ? sql`${col('subject_revision')} = ${Number(key)}`
            : // A key no revision has matches nothing (as the in-memory engine's string match).
              sql`1 = 0`,
      )
  }
  if (scope.revision !== null) {
    conditions.push(
      scope.revision.side === 'current'
        ? sql`(${col('subject_revision')} IS NOT NULL AND ${col('subject_revision')} >= ${scope.revision.split})`
        : sql`(${col('subject_revision')} IS NULL OR ${col('subject_revision')} < ${scope.revision.split})`,
    )
  }
  if (scope.tokenSample === true) conditions.push(sql`${col('token_sample')} = TRUE`)
  if (!scope.viewer.canReadAll) {
    conditions.push(
      sql`EXISTS (SELECT 1 FROM ${t.observationUnitViewers} v WHERE v.unit_id = ${col('unit_id')} AND v.user_id = ${scope.viewer.userId})`,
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
  /** Live-call horizon and scope window for indexed `EXISTS` checks over projected + live slices. */
  readonly sliceScope: { readonly asOf: number; readonly window: SliceWindow }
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
      if (atom === 'call-slice' || atom === 'model-slice')
        return sql`${col('k_agent')} = ${part.key}`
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
 *
 * Queries `observation_unit_facts` directly by `(unit_id, kind)` PK — separately for projected
 * slices and live `call-place` rows — so SQLite performs O(1) index probes per outer row instead
 * of rescanning a UNION ALL co-routine.
 */
function derivedExists(
  context: RestrictionContext,
  alias: string,
  use: SliceUse,
  before: readonly PartRestriction[],
  match: SQL,
  link: 'run' | 'stage',
): SQL {
  const t = tablesOf(context.db)
  const { asOf, window } = context.sliceScope
  const kinds: ('call' | 'model')[] = use === 'both' ? ['call', 'model'] : ['model']
  const agentKey = sql`(CASE WHEN c.agent_id IS NOT NULL AND c.agent_id <> '' THEN c.agent_id ELSE '~' || c.agent_name END)`
  const runtimeKey = sql`COALESCE(c.runtime_id, 'builtin:' || c.protocol)`
  const checks: SQL[] = []
  for (const kind of kinds) {
    const atom: AtomKind = kind === 'call' ? 'call-slice' : 'model-slice'
    // A part before that keeps no slices of this kind leaves nothing to derive from.
    if (!before.every((part) => KEEPS[part.kind].has(atom))) {
      checks.push(sql`1 = 0`)
      continue
    }
    const unitMatch = a(alias, 'unit_id')
    const linkCondition =
      link === 'run'
        ? sql`s.k_run = ${a(alias, 'k_run')}`
        : sql`s.k_stage = ${a(alias, 'k_related')}`
    const prior = restrictionOf(context, atom, 's', before)
    // Projected slices for this unit: PK lookup `(unit_id, kind)`.
    checks.push(
      sql`EXISTS (SELECT 1 FROM ${t.observationUnitFacts} s WHERE s.unit_id = ${unitMatch} AND s.kind = ${word(atom)} AND ${variantCondition('s', window)} AND ${match} AND ${linkCondition} AND ${prior})`,
    )
    // Live / unprojected calls for this unit: PK lookup `(unit_id, kind = 'call-place')`.
    const liveSelect =
      kind === 'call'
        ? sql`SELECT p.unit_id AS unit_id, p.k_stage AS k_stage, p.k_cause AS k_cause,
              p.k_system AS k_system, p.k_run AS k_run, ${agentKey} AS k_agent,
              ${runtimeKey} AS k_runtime, NULL AS k_model
            FROM ${t.observationUnitFacts} p
              JOIN ${t.observationCalls} c ON c.id = p.k_ref
              JOIN ${t.observationUnits} lo ON lo.unit_id = p.unit_id
            WHERE p.unit_id = ${unitMatch} AND p.kind = 'call-place' AND ${variantCondition('p', window)}
              AND (c.status = 'running' OR lo.last_projected_at IS NULL OR c.ended_at > lo.last_projected_at)
              AND c.started_at <= ${asOf}`
        : sql`SELECT p.unit_id AS unit_id, p.k_stage AS k_stage, p.k_cause AS k_cause,
              p.k_system AS k_system, p.k_run AS k_run, ${agentKey} AS k_agent,
              ${runtimeKey} AS k_runtime, COALESCE(cm.model, '') AS k_model
            FROM ${t.observationUnitFacts} p
              JOIN ${t.observationCalls} c ON c.id = p.k_ref
              JOIN ${t.observationUnits} lo ON lo.unit_id = p.unit_id
              LEFT JOIN ${t.observationCallModels} cm ON cm.call_id = c.id
            WHERE p.unit_id = ${unitMatch} AND p.kind = 'call-place' AND ${variantCondition('p', window)}
              AND (c.status = 'running' OR lo.last_projected_at IS NULL OR c.ended_at > lo.last_projected_at)
              AND c.started_at <= ${asOf}`
    checks.push(
      sql`EXISTS (SELECT 1 FROM (${liveSelect}) s WHERE ${match} AND ${linkCondition} AND ${prior})`,
    )
  }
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

/** Pre-resolved unabsorbed live calls for one query, avoiding repeated 3-branch CTE scans. */
export type LiveCallsSpec =
  | { readonly kind: 'none' }
  | { readonly kind: 'ids'; readonly ids: readonly string[] }
  | { readonly kind: 'full' }

export const NO_LIVE_CALLS: LiveCallsSpec = { kind: 'none' }
const MAX_INLINE_LIVE_CALL_IDS = 500

/**
 * Probes once whether any call in `window` is still unabsorbed by its projected unit (`running`,
 * `last_projected_at IS NULL`, or `ended_at > last_projected_at`). Returns `{ kind: 'none' }` when
 * all projected units have absorbed their calls (letting sub-queries omit `lc` and `UNION ALL live`
 * entirely), `{ kind: 'ids', ids }` for <= 500 active calls (O(1) PK lookup per statement), or
 * `{ kind: 'full' }` for huge bursts.
 */
export async function findUnabsorbedLiveCalls(
  db: PersistenceDb,
  asOf: number,
  window: SliceWindow,
): Promise<LiveCallsSpec> {
  const t = tablesOf(db)
  const horizon = asOf - LIVE_CALL_HORIZON_MS
  const found = await statsRows(
    db,
    sql`SELECT DISTINCT lc_probe.id AS id FROM (
        SELECT c.id AS id
          FROM ${t.observationCalls} c
          INNER JOIN ${t.observationUnitFacts} fp
            ON fp.kind = 'call-place' AND fp.k_ref IS NOT NULL AND fp.k_ref = c.id
          INNER JOIN ${t.observationUnits} lo
            ON lo.unit_id = fp.unit_id
          WHERE c.status = 'running' AND c.started_at <= ${asOf}
            AND lo.row_state = 'projected'
            AND ${windowConditions('lo', window, 'units')} AND ${variantCondition('fp', window)}
        UNION ALL
        SELECT c.id AS id
          FROM ${t.observationCalls} c
          INNER JOIN ${t.observationUnitFacts} fp
            ON fp.kind = 'call-place' AND fp.k_ref IS NOT NULL AND fp.k_ref = c.id
          INNER JOIN ${t.observationUnits} lo
            ON lo.unit_id = fp.unit_id
          WHERE c.status <> 'running' AND c.started_at >= ${horizon} AND c.started_at <= ${asOf}
            AND lo.row_state = 'projected'
            AND ${windowConditions('lo', window, 'units')} AND ${variantCondition('fp', window)}
            AND (lo.last_projected_at IS NULL OR c.ended_at > lo.last_projected_at)
        UNION ALL
        SELECT c.id AS id
          FROM ${t.observationUnitFacts} fp
          INNER JOIN ${t.observationUnits} pu
            ON pu.unit_id = fp.unit_id
          INNER JOIN ${t.observationCalls} c
            ON c.id = fp.k_ref
          WHERE fp.kind = 'call-place' AND fp.k_ref IS NOT NULL
            AND ${windowConditions('fp', window)}
            AND pu.row_state = 'projected'
            AND ${windowConditions('pu', window, 'units')}
            AND (pu.final_at IS NULL OR pu.dirty_seq > pu.projected_seq)
            AND c.status <> 'running' AND c.started_at < ${horizon} AND c.started_at <= ${asOf}
            AND (pu.last_projected_at IS NULL OR c.ended_at > pu.last_projected_at)
      ) lc_probe
      LIMIT ${MAX_INLINE_LIVE_CALL_IDS + 1}`,
  )
  if (found.length === 0) return NO_LIVE_CALLS
  if (found.length > MAX_INLINE_LIVE_CALL_IDS) return { kind: 'full' }
  return { kind: 'ids', ids: found.map((row) => String(row.id)) }
}

/**
 * Materialized CTE `lc`: calls that may still be absent from projected slices — currently running
 * (`observation_calls_status_idx`), non-running within the 6-hour live horizon
 * (`observation_calls_started_idx`), or unabsorbed >6h calls on unfinalized/dirty units.
 * When `liveCalls` is pre-resolved to `{ kind: 'ids', ids }`, uses an O(1) PK lookup instead of
 * repeating the 3-branch scan across every sub-query.
 */
export function liveCallsCte(
  db: object,
  asOf: number,
  window?: SliceWindow,
  liveCalls?: LiveCallsSpec,
): SQL {
  const t = tablesOf(db)
  const horizon = asOf - LIVE_CALL_HORIZON_MS
  const cols = sql`id, status, started_at, ended_at, agent_id, agent_name, runtime_id,
    runtime_name, protocol, usage_state, cost_state, input_tokens, cache_read_tokens,
    cache_write_tokens, output_tokens, cost_nano`
  if (liveCalls?.kind === 'ids') {
    return sql`lc AS MATERIALIZED (
      SELECT ${cols} FROM ${t.observationCalls}
        WHERE ${inList(sql`id`, liveCalls.ids)} AND started_at <= ${asOf}
    )`
  }
  const cCols = sql`c.id, c.status, c.started_at, c.ended_at, c.agent_id, c.agent_name,
    c.runtime_id, c.runtime_name, c.protocol, c.usage_state, c.cost_state, c.input_tokens,
    c.cache_read_tokens, c.cache_write_tokens, c.output_tokens, c.cost_nano`
  const factWindowFilter =
    window === undefined ? sql`` : sql` AND ${windowConditions('fp', window)}`
  const unitWindowFilter =
    window === undefined ? sql`` : sql` AND ${windowConditions('pu', window, 'units')}`
  // Three mutually disjoint branches (flat Branch 3 without a `UNION` optimization fence so the
  // planner can drive from `observation_unit_facts_kind_started_idx(kind='call-place', started_at)`
  // when `call-place` is sparse or from `observation_units_unfinal_idx`/`_dirty_idx` otherwise):
  return sql`lc AS MATERIALIZED (
    SELECT ${cols} FROM ${t.observationCalls}
      WHERE status = 'running' AND started_at <= ${asOf}
    UNION ALL
    SELECT ${cols} FROM ${t.observationCalls}
      WHERE status <> 'running' AND started_at >= ${horizon} AND started_at <= ${asOf}
    UNION ALL
    SELECT DISTINCT ${cCols}
      FROM ${t.observationUnitFacts} fp
      INNER JOIN ${t.observationUnits} pu
        ON pu.unit_id = fp.unit_id
      INNER JOIN ${t.observationCalls} c
        ON c.id = fp.k_ref
      WHERE fp.kind = 'call-place' AND fp.k_ref IS NOT NULL${factWindowFilter}
        AND pu.row_state = 'projected'${unitWindowFilter}
        AND (pu.final_at IS NULL OR pu.dirty_seq > pu.projected_seq)
        AND c.status <> 'running' AND c.started_at < ${horizon} AND c.started_at <= ${asOf}
        AND (pu.last_projected_at IS NULL OR c.ended_at > pu.last_projected_at)
  )`
}

/**
 * The projected slices of one kind, with every call not in them added as a slice of its own:
 * still running, or ended after its unit was last projected (design §8.1). A call is found
 * through the `call-place` row its unit's projection wrote; one made since has none yet and
 * joins at the next projection, a couple of seconds later (design §5.6).
 *
 * Requires CTEs `u` and `lc` (`liveCallsCte`) in the enclosing `WITH` clause. Joins `u` inside
 * each UNION ALL branch (carrying optional `u_<col>` columns) so callers read `cs` / `ms` directly
 * without an outer `JOIN u` that would trigger an O(N²) nested-loop scan of SQLite's UNION ALL
 * co-routine.
 */
export function sliceSourceSql(
  db: object,
  kind: 'call' | 'model',
  _asOf: number,
  scope: SliceWindow,
  unitColumns: readonly ('g' | 'status' | 'token_sample')[] = [],
  directFacts?: {
    readonly scope: StatisticsScope
    readonly grouping: SampleGrouping
  },
  includeLive = true,
): SQL {
  const t = tablesOf(db)
  const factKind = kind === 'call' ? 'call-slice' : 'model-slice'
  const directGroup = directFacts === undefined ? null : factGroupKey(directFacts.grouping, 'f')
  const direct =
    directFacts !== undefined &&
    factsSatisfyScope(directFacts.scope) &&
    !unitColumns.includes('token_sample') &&
    (!unitColumns.includes('g') || directGroup !== null)
  const projectedExtraCols =
    unitColumns.length === 0
      ? sql``
      : sql`, ${joinSql(
          unitColumns.map((col) => {
            if (!direct) return sql.raw(`u.${col} AS u_${col}`)
            if (col === 'g') return sql`${directGroup!} AS u_g`
            return sql`f.unit_status AS u_status`
          }),
          ', ',
        )}`
  const liveExtraCols =
    unitColumns.length === 0
      ? sql``
      : sql`, ${joinSql(
          unitColumns.map((col) => {
            if (!direct) return sql.raw(`u.${col} AS u_${col}`)
            if (col === 'g') return sql`${unitGroupKey(directFacts!.grouping, 'lo')} AS u_g`
            return sql`lo.status AS u_status`
          }),
          ', ',
        )}`
  const projected = sql`SELECT f.unit_id AS unit_id, f.k_stage AS k_stage, f.k_cause AS k_cause,
      f.k_system AS k_system, f.k_run AS k_run, f.k_node_run AS k_node_run, f.k_agent AS k_agent,
      f.k_agent_name AS k_agent_name, f.k_runtime AS k_runtime, f.k_runtime_name AS k_runtime_name,
      f.k_protocol AS k_protocol, f.k_model AS k_model, f.n_calls AS n_calls, f.n_ended AS n_ended,
      f.n_failed AS n_failed, COALESCE(f.n_incomplete, 0) AS n_incomplete, f.n_unpriced AS n_unpriced,
      f.n_duration_ms AS n_duration_ms, f.n_tok_input AS n_tok_input,
      f.n_tok_cache_read AS n_tok_cache_read, f.n_tok_cache_write AS n_tok_cache_write,
      f.n_tok_output AS n_tok_output, f.n_tokens AS n_tokens, f.n_cost_nano AS n_cost_nano,
      f.seq AS seq, f.started_at AS started_at${projectedExtraCols}
    FROM ${t.observationUnitFacts} f${direct ? sql`` : sql` JOIN u ON u.unit_id = f.unit_id`}
    WHERE f.kind = ${word(factKind)} AND ${windowConditions('f', scope)}`
  if (!includeLive) return projected
  const agentKey = sql`(CASE WHEN c.agent_id IS NOT NULL AND c.agent_id <> '' THEN c.agent_id ELSE '~' || c.agent_name END)`
  const runtimeKey = sql`COALESCE(c.runtime_id, 'builtin:' || c.protocol)`
  const ended = sql`(CASE WHEN c.ended_at IS NOT NULL THEN 1 ELSE 0 END)`
  const failed = sql`(CASE WHEN c.status IN ('failed', 'interrupted') THEN 1 ELSE 0 END)`
  const duration = sql`(CASE WHEN c.ended_at IS NOT NULL THEN c.ended_at - c.started_at ELSE 0 END)`
  const liveSelectColumns =
    kind === 'call'
      ? sql`SELECT p.unit_id AS unit_id, p.k_stage AS k_stage, p.k_cause AS k_cause,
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
          c.cost_nano AS n_cost_nano, 1000000000 + p.seq AS seq, lo.started_at AS started_at${liveExtraCols}`
      : (() => {
          const missing = sql`cm.call_id IS NULL`
          const part = (call: string, model: string) =>
            sql.raw(`(CASE WHEN cm.call_id IS NULL THEN c.${call} ELSE cm.${model} END)`)
          const modelTokens = sql`(cm.input_tokens + cm.cache_read_tokens + cm.cache_write_tokens + cm.output_tokens)`
          return sql`SELECT p.unit_id AS unit_id, p.k_stage AS k_stage, p.k_cause AS k_cause,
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
              1000000000 + p.seq AS seq, lo.started_at AS started_at${liveExtraCols}`
        })()
  const modelJoin =
    kind === 'model' ? sql` LEFT JOIN ${t.observationCallModels} cm ON cm.call_id = c.id` : sql``
  const live = sql`${liveSelectColumns}
    FROM lc c
      CROSS JOIN ${t.observationUnitFacts} p
      JOIN ${t.observationUnits} lo ON lo.unit_id = p.unit_id${direct ? sql`` : sql` JOIN u ON u.unit_id = p.unit_id`}${modelJoin}
    WHERE p.kind = 'call-place' AND p.k_ref IS NOT NULL AND p.k_ref = c.id
      AND (c.status = 'running' OR lo.last_projected_at IS NULL OR c.ended_at > lo.last_projected_at)
      ${direct ? sql`AND lo.row_state = 'projected'` : sql``}
      AND ${windowConditions('lo', scope, 'units')} AND ${variantCondition('p', scope)}`
  return sql`${projected} UNION ALL ${live}`
}

/**
 * The live part alone, per unit: what a unit's calls added since its projection. Whole-run
 * statistics read a unit's usage from its row; this is added to it. Requires `lc` (`liveCallsCte`)
 * in the enclosing `WITH` clause.
 */
export function liveUnitUsageSql(db: object, _asOf: number, scope: SliceWindow): SQL {
  const t = tablesOf(db)
  return sql`SELECT p.unit_id AS unit_id, COUNT(*) AS calls,
      SUM(CASE WHEN c.ended_at IS NOT NULL THEN 1 ELSE 0 END) AS calls_ended,
      SUM(CASE WHEN c.status IN ('failed', 'interrupted') THEN 1 ELSE 0 END) AS calls_failed,
      SUM(CASE WHEN c.usage_state <> 'complete' THEN 1 ELSE 0 END) AS calls_incomplete,
      SUM(CASE WHEN c.cost_state IN ('unpriced', 'partial') THEN 1 ELSE 0 END) AS calls_unpriced,
      SUM(c.input_tokens) AS tok_input, SUM(c.cache_read_tokens) AS tok_cache_read,
      SUM(c.cache_write_tokens) AS tok_cache_write, SUM(c.output_tokens) AS tok_output,
      SUM(c.cost_nano) AS cost_nano
    FROM lc c
      CROSS JOIN ${t.observationUnitFacts} p
      JOIN ${t.observationUnits} lo ON lo.unit_id = p.unit_id
    WHERE p.kind = 'call-place' AND p.k_ref IS NOT NULL AND p.k_ref = c.id
      AND (c.status = 'running' OR lo.last_projected_at IS NULL OR c.ended_at > lo.last_projected_at)
      AND ${windowConditions('lo', scope, 'units')} AND ${variantCondition('p', scope)}
    GROUP BY p.unit_id`
}

// --- quantiles --------------------------------------------------------------------------------

/** Standard P50 / P90 nearest-rank fractions (⌈n/2⌉ and ⌈9n/10⌉). */
export const P50_P90_RANKS = [
  { alias: 'p50', numerator: 1, denominator: 2 },
  { alias: 'p90', numerator: 9, denominator: 10 },
] as const

/**
 * Exact nearest-rank quantiles per group (design §8.2): ⌈n/2⌉ and ⌈9n/10⌉, the ranks
 * `nearestRank` reads (`domain/statistics.ts:6-10`), with the sample's size and sum. `values` is a
 * query with columns `g` and `v`; null values are left out, like a sample without them.
 */
export function quantilesSql(db: PersistenceDb, values: SQL): SQL {
  return engineOf(db).orderedRank({
    values,
    groupColumns: ['g'],
    ranks: P50_P90_RANKS,
  })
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
  // One VALUES list, not a chain of UNION ALL: SQLite caps a compound SELECT at 500 terms (the
  // stage map of a large workflow — every stage under each of its wrappers — passes it) but not
  // the rows of a VALUES clause. Both engines name its columns `column1`, `column2`, ….
  const tuples = rows.map((row) => sql`(${joinSql(row, ', ')})`)
  const named = columns.map((column, index) => sql.raw(`v.column${index + 1} AS ${column}`))
  return sql`(SELECT ${joinSql(named, ', ')} FROM (VALUES ${joinSql(tuples, ', ')}) v)`
}

/**
 * Runs independent read thunks with bounded concurrency (default 1) so outer callers
 * (`liveTaskGate(2)` on live pages, `readers.jobs(2)` on statistic jobs) run at most 2 parallel
 * PostgreSQL queries at once (<= 6 PG parallel workers, preserving CPU & pool headroom for writes).
 */
export async function runLimited<const T extends readonly (() => Promise<unknown>)[]>(
  thunks: T,
  limit = 1,
): Promise<{ -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const results = new Array<unknown>(thunks.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, thunks.length) }, async () => {
    while (cursor < thunks.length) {
      const index = cursor
      cursor += 1
      results[index] = await thunks[index]!()
    }
  })
  await Promise.all(workers)
  return results as { -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> }
}

/**
 * Checks which projected-only fact kinds exist in `(started_at, type, capability, k_variant)` via
 * single-row index probes on `observation_unit_facts_kind_started_idx`, letting statistics queries
 * skip multi-million-row joins for absent kinds (never used for `call-slice` / `model-slice`).
 */
export async function presentFactKinds<K extends string>(
  db: PersistenceDb,
  window: SliceWindow,
  kinds: readonly K[],
): Promise<ReadonlySet<K>> {
  if (kinds.length === 0) return new Set()
  const t = tablesOf(db)
  // Order by `started_at ASC LIMIT 1` inside each derived branch so PostgreSQL never picks a
  // full `Seq Scan` for common kinds (like `'execution'`) on chronologically ordered tables —
  // forcing a 0.02ms single-key index seek on `(kind, started_at)` / `(kind, type, capability, started_at)`.
  const selects = kinds.map(
    (kind, idx) =>
      sql`SELECT k FROM (
        SELECT ${word(kind)} AS k FROM ${t.observationUnitFacts} f
        WHERE f.kind = ${word(kind)} AND ${windowConditions('f', window)}
        ORDER BY f.started_at ASC
        LIMIT 1
      ) ${sql.raw(`pk_${idx}`)}`,
  )
  const rows = await statsRows(db, joinSql(selects, ' UNION ALL '))
  return new Set((rows as { k: unknown }[]).map((row) => String(row.k) as K))
}
