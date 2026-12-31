// RFC-633 §8.3 — the per-stage totals of a capability's units in SQL: what
// `domain/process/stageSummary.ts` `stageTotalsOf` adds up unit by unit, and the wrappers' own
// invocations (`stageWrapperAggregatesOf`). `stageRowsOfAggregates` finishes both engines' totals.
//
// Also the stage keys the units refer to, in the order the in-memory engine meets them (units
// newest first; executions, call slices, gate rounds, wrappers, invoked tasks; each in assembly
// order), so a catalogue completed with them keeps the same order (`completeStages`).

import { PROCESS_UNATTRIBUTED_STAGE } from '@agent-workflow/shared'
import { sql, type SQL } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { EMPTY_QUANTILE, type QuantileAggregate } from '../../domain/process/measureAggregates'
import type { StageAggregates, StageWrapperAggregates } from '../../domain/process/stageSummary'
import type { StatisticsScope } from '../../application/statistics/ports'
import {
  NO_LIVE_CALLS,
  factsSatisfyScope,
  findUnabsorbedLiveCalls,
  int,
  joinSql,
  liveCallsCte,
  presentFactKinds,
  quantilesSql,
  runLimited,
  scopeConditions,
  sliceSourceSql,
  sliceWindowOf,
  statsRows,
  valuesTable,
  variantCondition,
  windowConditions,
  type SliceWindow,
} from './sqlParts'

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value))
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)
const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value)

export interface StageQuery {
  readonly scope: StatisticsScope
  readonly asOf: number
  readonly loops: ReadonlyMap<
    string,
    { readonly maxIterations: number | null; readonly continuesAtCap: boolean }
  >
  /** When true, only computes stage facts read by `stageHintFacts` + loop hints. */
  readonly hintsOnly?: boolean
}

export interface StageResult {
  readonly totals: ReadonlyMap<string, StageAggregates>
  readonly allTokens: number
  readonly wrappers: ReadonlyMap<string, StageWrapperAggregates>
}

const windowOf = (scope: StatisticsScope): SliceWindow => sliceWindowOf(scope)

function emptyAggregates(): {
  -readonly [K in keyof StageAggregates]: StageAggregates[K] extends ReadonlyMap<infer A, infer B>
    ? Map<A, B>
    : StageAggregates[K]
} {
  return {
    unitsRun: 0,
    runs: 0,
    endedRuns: 0,
    failedRuns: 0,
    autoRetryRuns: 0,
    durations: EMPTY_QUANTILE,
    tokenUnits: 0,
    tokens: 0,
    costNano: 0,
    reworkTokens: 0,
    failureCodes: new Map(),
    reviewDecided: 0,
    reviewSentBack: 0,
    unitsAsking: 0,
    gateUnits: 0,
    gateRounds: 0,
    gateWaitUnits: 0,
    gateWaitMs: 0,
    firstRoundDecided: 0,
    firstRoundApproved: 0,
    units: 0,
  }
}

export async function queryStageTotals(db: PersistenceDb, query: StageQuery): Promise<StageResult> {
  const t = tablesOf(db)
  const window = windowOf(query.scope)
  const hintsOnly = query.hintsOnly === true
  const present = await presentFactKinds(
    db,
    window,
    hintsOnly
      ? ['execution', 'wrapper', 'failure-code', 'stage-wait', 'gate-round']
      : ['execution', 'wrapper', 'failure-code', 'stage-wait', 'gate-round', 'call-place'],
  )
  const direct = factsSatisfyScope(query.scope)
  const liveCalls =
    !hintsOnly && present.has('call-place')
      ? await findUnabsorbedLiveCalls(db, query.asOf, window)
      : NO_LIVE_CALLS
  const hasLiveCalls = liveCalls.kind !== 'none'
  const uCte = sql`u AS (
      SELECT o.unit_id AS unit_id, o.status AS status, o.token_sample AS token_sample
      FROM ${t.observationUnits} o WHERE ${scopeConditions(db, query.scope)}
    )`
  const baseCtes = direct ? sql`` : sql`WITH ${uCte}`
  const callCtes = sql`WITH ${uCte}${
    hasLiveCalls ? sql`, ${liveCallsCte(db, query.asOf, window, liveCalls)}` : sql``
  },
    cs AS (${sliceSourceSql(db, 'call', query.asOf, window, ['token_sample'], undefined, hasLiveCalls)})`
  const rows = async (body: SQL) => await statsRows(db, sql`${baseCtes} ${body}`)
  const callRows = async (body: SQL) => await statsRows(db, sql`${callCtes} ${body}`)
  const facts = (kind: string) =>
    direct
      ? sql`(SELECT f.* FROM ${t.observationUnitFacts} f
          WHERE f.kind = ${kind} AND ${windowConditions('f', window)})`
      : sql`(SELECT f.*, u.status AS u_status FROM ${t.observationUnitFacts} f JOIN u ON u.unit_id = f.unit_id
          WHERE f.kind = ${kind} AND ${windowConditions('f', window)})`
  const statusOf = (alias: string) =>
    direct ? sql.raw(`${alias}.unit_status`) : sql.raw(`${alias}.u_status`)

  const totals = new Map<string, ReturnType<typeof emptyAggregates>>()
  const of = (key: string) => {
    let entry = totals.get(key)
    if (entry === undefined) {
      entry = emptyAggregates()
      totals.set(key, entry)
    }
    return entry
  }

  // Numbers as integer literals: PostgreSQL would type bound parameters (and NULL) as text here.
  const loopSettings = valuesTable(
    ['stage_key', 'max_iterations', 'continues'],
    [...query.loops].map(([key, settings]) => [
      sql`${key}`,
      settings.maxIterations === null
        ? sql`CAST(NULL AS INTEGER)`
        : int(Math.trunc(settings.maxIterations)),
      int(settings.continuesAtCap ? 1 : 0),
    ]),
    { max_iterations: 'INTEGER', continues: 'INTEGER' },
  )

  const emptyRows = (): Promise<Record<string, unknown>[]> => Promise.resolve([])
  const hasWrapper = present.has('wrapper')
  const hasExecution = present.has('execution')
  const hasStageWait = present.has('stage-wait')
  const hasGateRound = present.has('gate-round')
  // When neither `wrapper` nor `stage-wait` exists, `touched` equals `units_run` directly.
  const foldTouchedIntoExecutions = hasExecution && !hasWrapper && !hasStageWait
  // When no unabsorbed live calls exist, `tokens` and `tokenUnits` can be computed in one single
  // pass over `kind IN ('call-slice', 'execution')` joined to token-sample units.
  const mergeTokensAndUnits = !hintsOnly && !hasLiveCalls && hasExecution
  const noWrapper = hasWrapper
    ? sql` AND NOT EXISTS (
        SELECT 1 FROM ${t.observationUnitFacts} w2
        WHERE w2.unit_id = e.unit_id AND w2.kind = 'wrapper' AND w2.k_stage = e.k_stage
          AND w2.n_duration_ms IS NOT NULL AND ${variantCondition('w2', window)})`
    : sql``
  const [
    executions,
    durations,
    failures,
    tokens,
    tokenUnits,
    waits,
    relatedGates,
    firstRounds,
    touched,
    loops,
    fanouts,
  ] = await runLimited([
    () =>
      hasExecution
        ? rows(sql`SELECT e.k_stage AS stage, SUM(e.n_runs) AS runs, SUM(e.n_ended_runs) AS ended,
        SUM(e.n_failed_runs) AS failed,
        SUM(CASE WHEN e.k_cause = 'auto-retry' THEN e.n_runs ELSE 0 END) AS retries${
          !hintsOnly || foldTouchedIntoExecutions
            ? sql`, COUNT(DISTINCT CASE WHEN e.n_runs > 0 THEN e.unit_id END) AS units_run`
            : sql``
        }
      FROM ${facts('execution')} e GROUP BY e.k_stage`)
        : emptyRows(),
    // A wrapper's duration is its own invocations' span; any other stage's its executions'.
    () =>
      hintsOnly
        ? emptyRows()
        : hasWrapper && hasExecution
          ? rows(
              quantilesSql(
                db,
                sql`SELECT d.stage AS g, d.ms AS v FROM (
            SELECT w.unit_id AS unit_id, w.k_stage AS stage, SUM(w.n_duration_ms) AS ms
            FROM ${facts('wrapper')} w
            WHERE ${statusOf('w')} = 'succeeded' AND w.n_duration_ms IS NOT NULL
            GROUP BY w.unit_id, w.k_stage
            UNION ALL
            SELECT e.unit_id, e.k_stage, SUM(e.n_active_ms)
            FROM ${facts('execution')} e
            WHERE ${statusOf('e')} = 'succeeded'${noWrapper}
            GROUP BY e.unit_id, e.k_stage HAVING SUM(e.n_runs) > 0
          ) d`,
              ),
            )
          : hasWrapper
            ? rows(
                quantilesSql(
                  db,
                  sql`SELECT d.stage AS g, d.ms AS v FROM (
              SELECT w.unit_id AS unit_id, w.k_stage AS stage, SUM(w.n_duration_ms) AS ms
              FROM ${facts('wrapper')} w
              WHERE ${statusOf('w')} = 'succeeded' AND w.n_duration_ms IS NOT NULL
              GROUP BY w.unit_id, w.k_stage
            ) d`,
                ),
              )
            : hasExecution
              ? rows(
                  quantilesSql(
                    db,
                    sql`SELECT d.stage AS g, d.ms AS v FROM (
                SELECT e.unit_id AS unit_id, e.k_stage AS stage, SUM(e.n_active_ms) AS ms
                FROM ${facts('execution')} e
                WHERE ${statusOf('e')} = 'succeeded'
                GROUP BY e.unit_id, e.k_stage HAVING SUM(e.n_runs) > 0
              ) d`,
                  ),
                )
              : emptyRows(),
    () =>
      present.has('failure-code')
        ? rows(sql`SELECT c.k_stage AS stage, c.k_code AS code, SUM(c.n_runs) AS runs
      FROM ${facts('failure-code')} c GROUP BY c.k_stage, c.k_code`)
        : emptyRows(),
    () =>
      hintsOnly
        ? emptyRows()
        : mergeTokensAndUnits
          ? statsRows(
              db,
              sql`WITH tu AS (
                SELECT o.unit_id AS unit_id FROM ${t.observationUnits} o
                WHERE ${scopeConditions(db, query.scope)} AND o.token_sample = TRUE
              )
              SELECT f.k_stage AS stage,
                SUM(CASE WHEN f.kind = 'call-slice' THEN f.n_tokens ELSE 0 END) AS tokens,
                SUM(CASE WHEN f.kind = 'call-slice' THEN f.n_cost_nano ELSE 0 END) AS cost,
                SUM(CASE WHEN f.kind = 'call-slice' AND f.k_cause = 'review-rework' THEN f.n_tokens ELSE 0 END) AS rework,
                COUNT(DISTINCT f.unit_id) AS units
              FROM ${t.observationUnitFacts} f JOIN tu ON tu.unit_id = f.unit_id
              WHERE f.kind IN ('call-slice', 'execution') AND ${windowConditions('f', window)}
              GROUP BY f.k_stage`,
            )
          : callRows(
              sql`SELECT s.k_stage AS stage, SUM(s.n_tokens) AS tokens, SUM(s.n_cost_nano) AS cost,
              SUM(CASE WHEN s.k_cause = 'review-rework' THEN s.n_tokens ELSE 0 END) AS rework${
                hasExecution ? sql`` : sql`, COUNT(DISTINCT s.unit_id) AS units`
              }
            FROM cs s WHERE s.u_token_sample = TRUE GROUP BY s.k_stage`,
            ),
    // A stage that ran without calling a model still belongs to the token sample, with zero.
    () =>
      hasExecution && !hintsOnly && !mergeTokensAndUnits
        ? callRows(sql`SELECT x.stage AS stage, COUNT(*) AS units FROM (
        SELECT s.unit_id AS unit_id, s.k_stage AS stage FROM cs s
          WHERE s.u_token_sample = TRUE
        UNION
        SELECT e.unit_id, e.k_stage FROM ${t.observationUnitFacts} e JOIN u ON u.unit_id = e.unit_id
          WHERE e.kind = 'execution' AND ${windowConditions('e', window)} AND u.token_sample = TRUE
      ) x GROUP BY x.stage`)
        : emptyRows(),
    () =>
      hasStageWait && !hintsOnly
        ? rows(sql`SELECT w.k_stage AS stage, COUNT(*) AS units, SUM(w.n_rounds) AS rounds,
        SUM(CASE WHEN ${statusOf('w')} = 'succeeded' THEN 1 ELSE 0 END) AS wait_units,
        SUM(CASE WHEN ${statusOf('w')} = 'succeeded' THEN COALESCE(w.n_wait_ms, 0) ELSE 0 END) AS wait_ms
      FROM ${facts('stage-wait')} w GROUP BY w.k_stage`)
        : emptyRows(),
    () =>
      hasGateRound
        ? rows(sql`SELECT g.k_related AS stage,
        SUM(CASE WHEN g.k_gate_kind = 'review' AND COALESCE(g.b_void, FALSE) = FALSE AND g.b_closed = TRUE THEN 1 ELSE 0 END) AS decided,
        SUM(CASE WHEN g.k_gate_kind = 'review' AND COALESCE(g.b_void, FALSE) = FALSE AND g.b_closed = TRUE AND g.k_outcome IN ('iterated', 'rejected') THEN 1 ELSE 0 END) AS sent_back${
          hintsOnly
            ? sql``
            : sql`, COUNT(DISTINCT CASE WHEN g.k_gate_kind = 'clarify' THEN g.unit_id END) AS asking_units`
        }
      FROM ${facts('gate-round')} g
      WHERE g.k_related IS NOT NULL${
        hintsOnly
          ? sql` AND g.k_gate_kind = 'review' AND COALESCE(g.b_void, FALSE) = FALSE AND g.b_closed = TRUE`
          : sql``
      }
      GROUP BY g.k_related`)
        : emptyRows(),
    () =>
      hasGateRound && !hintsOnly
        ? rows(sql`SELECT g.k_stage AS stage, COUNT(*) AS decided,
        SUM(CASE WHEN g.b_first_approved THEN 1 ELSE 0 END) AS approved
      FROM ${facts('gate-round')} g WHERE g.b_first_review = TRUE GROUP BY g.k_stage`)
        : emptyRows(),
    () => {
      if (foldTouchedIntoExecutions || !(hasExecution || hasWrapper || hasStageWait))
        return emptyRows()
      const touchedKinds: SQL[] = []
      const touchedConds: SQL[] = []
      if (hasExecution) {
        touchedKinds.push(sql`'execution'`)
        touchedConds.push(sql`(f.kind = 'execution' AND f.n_runs > 0)`)
      }
      if (hasWrapper) {
        touchedKinds.push(sql`'wrapper'`)
        touchedConds.push(sql`(f.kind = 'wrapper' AND f.n_duration_ms IS NOT NULL)`)
      }
      if (hasStageWait) {
        touchedKinds.push(sql`'stage-wait'`)
        touchedConds.push(sql`f.kind = 'stage-wait'`)
      }
      return rows(sql`SELECT f.k_stage AS stage, COUNT(DISTINCT f.unit_id) AS units
        FROM ${t.observationUnitFacts} f${direct ? sql`` : sql` JOIN u ON u.unit_id = f.unit_id`}
        WHERE f.kind IN (${joinSql(touchedKinds, ', ')})
          AND (${joinSql(touchedConds, ' OR ')})
          AND ${windowConditions('f', window)}
        GROUP BY f.k_stage`)
    },
    () =>
      hasWrapper
        ? rows(sql`SELECT w.k_stage AS stage, COUNT(*) AS runs, SUM(w.n_rounds) AS rounds_sum,
        MAX(w.n_rounds) AS rounds_max,
        SUM(CASE WHEN w.k_status = 'exhausted'
              OR (ls.continues = 1 AND ls.max_iterations IS NOT NULL AND w.n_rounds >= ls.max_iterations)
            THEN 1 ELSE 0 END) AS capped
      FROM ${facts('wrapper')} w
        LEFT JOIN ${loopSettings} ls ON ls.stage_key = w.k_stage
      WHERE ${statusOf('w')} IN ('succeeded', 'failed', 'canceled')
        AND COALESCE(w.b_void, FALSE) = FALSE
      GROUP BY w.k_stage`)
        : emptyRows(),
    () =>
      hasWrapper && !hintsOnly
        ? rows(sql`SELECT w.k_stage AS stage, COUNT(*) AS runs, SUM(w.n_shards) AS shards_sum,
        SUM(CASE WHEN w.k_status = 'failed' AND w.n_shards > 0 THEN 1 ELSE 0 END) AS failed_with_shards,
        SUM(CASE WHEN w.n_shards > 0 THEN 1 ELSE 0 END) AS with_shards
      FROM ${facts('wrapper')} w GROUP BY w.k_stage`)
        : emptyRows(),
  ])

  for (const row of executions) {
    const entry = of(text(row.stage))
    entry.runs = num(row.runs)
    entry.endedRuns = num(row.ended)
    entry.failedRuns = num(row.failed)
    entry.autoRetryRuns = num(row.retries)
    if (!hintsOnly || foldTouchedIntoExecutions) {
      const u = num(row.units_run)
      entry.unitsRun = u
      if (foldTouchedIntoExecutions) entry.units = u
    }
  }
  for (const row of durations) {
    const n = num(row.n)
    const quantile: QuantileAggregate =
      n === 0
        ? EMPTY_QUANTILE
        : { n, p50: numOrNull(row.p50), p90: numOrNull(row.p90), sum: num(row.total) }
    of(text(row.g)).durations = quantile
  }
  for (const row of failures) {
    const entry = of(text(row.stage))
    const code = text(row.code)
    entry.failureCodes.set(code, (entry.failureCodes.get(code) ?? 0) + num(row.runs))
  }
  let allTokensSum = 0
  for (const row of tokens) {
    const entry = of(text(row.stage))
    const stageTokens = num(row.tokens)
    allTokensSum += stageTokens
    entry.tokens = stageTokens
    entry.costNano = num(row.cost)
    entry.reworkTokens = num(row.rework)
    if (mergeTokensAndUnits || !present.has('execution')) entry.tokenUnits = num(row.units)
  }
  for (const row of tokenUnits) of(text(row.stage)).tokenUnits = num(row.units)
  for (const row of waits) {
    const entry = of(text(row.stage))
    entry.gateUnits = num(row.units)
    entry.gateRounds = num(row.rounds)
    entry.gateWaitUnits = num(row.wait_units)
    entry.gateWaitMs = num(row.wait_ms)
  }
  for (const row of relatedGates) {
    const decided = num(row.decided)
    const sentBack = num(row.sent_back)
    const askingUnits = num(row.asking_units)
    if (decided > 0 || sentBack > 0 || askingUnits > 0) {
      const entry = of(text(row.stage))
      entry.reviewDecided = decided
      entry.reviewSentBack = sentBack
      entry.unitsAsking = askingUnits
    }
  }
  for (const row of firstRounds) {
    const entry = of(text(row.stage))
    entry.firstRoundDecided = num(row.decided)
    entry.firstRoundApproved = num(row.approved)
  }
  for (const row of touched) of(text(row.stage)).units = num(row.units)

  const wrappers = new Map<string, StageWrapperAggregates>()
  const wrapperOf = (key: string) => {
    let entry = wrappers.get(key)
    if (entry === undefined) {
      entry = {
        loop: { runs: 0, roundsSum: 0, roundsMax: null, capped: 0 },
        fanout: { runs: 0, shardsSum: 0, failedWithShards: 0, withShards: 0 },
      }
      wrappers.set(key, entry)
    }
    return entry as {
      loop: { runs: number; roundsSum: number; roundsMax: number | null; capped: number }
      fanout: { runs: number; shardsSum: number; failedWithShards: number; withShards: number }
    }
  }
  for (const row of loops) {
    const entry = wrapperOf(text(row.stage))
    entry.loop = {
      runs: num(row.runs),
      roundsSum: num(row.rounds_sum),
      roundsMax: numOrNull(row.rounds_max),
      capped: num(row.capped),
    }
  }
  for (const row of fanouts) {
    const entry = wrapperOf(text(row.stage))
    entry.fanout = {
      runs: num(row.runs),
      shardsSum: num(row.shards_sum),
      failedWithShards: num(row.failed_with_shards),
      withShards: num(row.with_shards),
    }
  }

  return {
    totals: totals as ReadonlyMap<string, StageAggregates>,
    allTokens: allTokensSum,
    wrappers,
  }
}

/** What the units of scopes refer to, in the order the in-memory engine meets it. */
export interface StageReferences {
  /** Stage keys of executions, call slices, gate rounds, wrappers and invoked tasks. */
  readonly referenced: readonly string[]
  /**
   * Stage keys of what ran (runs, wrappers, own gate rounds and what they relate to, invoked
   * tasks): the executed set the workflow catalogue is built with (`loadWorkflowUnits`).
   */
  readonly executed: readonly string[]
}

const KIND_RANK: Readonly<Record<string, number>> = {
  execution: 0,
  'call-slice': 1,
  // A call still running has no slice yet, only its place: a stage only such calls reach (system
  // work after the task ended, a call of no node) is referenced all the same, as the in-memory
  // engine's slices of running calls made it (design §2.2 #4, §8.1).
  'call-place': 1,
  'gate-round': 2,
  wrapper: 3,
  invoked: 4,
}

type StageSeenKey = {
  readonly scopeIndex: number
  readonly startedAt: number
  readonly unitId: string
  readonly kindRank: number
  readonly seq: number
}

function compareStageSeen(a: StageSeenKey, b: StageSeenKey): number {
  return (
    a.scopeIndex - b.scopeIndex ||
    b.startedAt - a.startedAt ||
    (b.unitId < a.unitId ? -1 : b.unitId > a.unitId ? 1 : 0) ||
    a.kindRank - b.kindRank ||
    a.seq - b.seq
  )
}

/** `scopes` in order (the current units, then a comparison baseline's). */
export async function queryStageReferences(
  db: PersistenceDb,
  scopes: readonly StatisticsScope[],
): Promise<StageReferences> {
  const t = tablesOf(db)
  const first = new Map<string, StageSeenKey>()
  const executed = new Set<string>()
  for (let scopeIndex = 0; scopeIndex < scopes.length; scopeIndex++) {
    const scope = scopes[scopeIndex]!
    const window = windowOf(scope)
    const direct = factsSatisfyScope(scope)
    const fromClause = direct
      ? sql`${t.observationUnitFacts} f`
      : sql`${t.observationUnitFacts} f JOIN ${t.observationUnits} o ON o.unit_id = f.unit_id AND ${scopeConditions(db, scope)}`
    // Streaming HashAggregate (no ROW_NUMBER() sort over millions of units).
    const grouped = await statsRows(
      db,
      sql`SELECT f.k_stage AS stage, f.k_related AS related, f.kind AS kind, f.b_inherited AS inherited,
          MAX(f.started_at) AS max_started
        FROM ${fromClause}
        WHERE f.kind IN ('execution', 'call-slice', 'call-place', 'gate-round', 'wrapper', 'invoked', 'run')
          AND ${windowConditions('f', window)}
        GROUP BY f.k_stage, f.k_related, f.kind, f.b_inherited`,
    )
    const stageMaxStarted = new Map<string, number>()
    for (const row of grouped) {
      const stage = text(row.stage)
      const kind = text(row.kind)
      const maxStarted = num(row.max_started)
      if (kind in KIND_RANK) {
        const prev = stageMaxStarted.get(stage)
        if (prev === undefined || maxStarted > prev) stageMaxStarted.set(stage, maxStarted)
      }
      // What ran: node runs, wrappers, own gates (and their related stages), and the call nodes of
      // invoked tasks — not the placeholder stage of a task no call node started
      // (`kinds/workflow.ts`: `if (descendant.callNodeId !== null) executed.add(...)`), which is
      // no node of the definition and would be listed as a removed one.
      const inherited = row.inherited === true || row.inherited === 1
      if (kind === 'run' || kind === 'wrapper') executed.add(stage)
      if (kind === 'invoked' && stage !== PROCESS_UNATTRIBUTED_STAGE) executed.add(stage)
      if (kind === 'gate-round' && !inherited) {
        executed.add(stage)
        if (row.related !== null && row.related !== undefined) executed.add(text(row.related))
      }
    }
    // Check if any two distinct stages share the exact same max_started; only then probe those
    // timestamps for exact `(unit_id DESC, kind_rank ASC, seq ASC)` tie-breaking.
    const stagesByTs = new Map<number, string[]>()
    for (const [stage, ts] of stageMaxStarted) {
      const list = stagesByTs.get(ts)
      if (list) list.push(stage)
      else stagesByTs.set(ts, [stage])
    }
    const tiedTs: number[] = []
    for (const [ts, stages] of stagesByTs) {
      if (stages.length > 1) tiedTs.push(ts)
      else {
        const stage = stages[0]!
        if (!first.has(stage)) {
          first.set(stage, { scopeIndex, startedAt: ts, unitId: '', kindRank: 0, seq: 0 })
        }
      }
    }
    if (tiedTs.length > 0) {
      const tsList = tiedTs.map((ts) => int(ts))
      const detailRows = await statsRows(
        db,
        sql`SELECT f.k_stage AS stage, f.started_at AS started_at, f.unit_id AS unit_id,
            f.kind AS kind, f.seq AS seq
          FROM ${fromClause}
          WHERE f.kind IN ('execution', 'call-slice', 'call-place', 'gate-round', 'wrapper', 'invoked')
            AND ${windowConditions('f', window)}
            AND f.started_at IN (${joinSql(tsList, ', ')})`,
      )
      for (const row of detailRows) {
        const stage = text(row.stage)
        const ts = num(row.started_at)
        if (stageMaxStarted.get(stage) !== ts) continue
        const candidate: StageSeenKey = {
          scopeIndex,
          startedAt: ts,
          unitId: text(row.unit_id),
          kindRank: KIND_RANK[text(row.kind)] ?? 4,
          seq: num(row.seq),
        }
        const prev = first.get(stage)
        if (prev === undefined || compareStageSeen(candidate, prev) < 0) first.set(stage, candidate)
      }
    }
  }
  return {
    referenced: [...first].sort((a, b) => compareStageSeen(a[1], b[1])).map(([stage]) => stage),
    executed: [...executed],
  }
}
