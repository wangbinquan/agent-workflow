// RFC-633 §8.3 — the details of the human gates in SQL: what `domain/process/gateSummary.ts`
// (reviews, questions, mind maps, completion and plan confirmations) and `gatePeople.ts` compute
// from the units' own rounds, over every projected unit in scope, under the "only" filter
// (`restrictToPart`: a stage keeps the rounds held there and reviews of its output; an agent the
// reviews and questions about the stages it worked on; any other part keeps none).
//
// Rates and means are finished in TypeScript from the sums SQL returns. A mean of per-round
// ratios (comments per commenter) is summed in the database, so it can differ from the in-memory
// order of addition in the last bits of a double; the oracle tests compare it to 1e-12.

import type {
  ObservationGateDetails,
  ProcessClarifySummary,
  ProcessDecisionGate,
  ProcessGateKind,
  ProcessMindmapSummary,
  ProcessPersonRow,
  ProcessReviewSummary,
  ProcessStat,
} from '@agent-workflow/shared'
import { sql, type SQL } from 'drizzle-orm'
import { rawRows } from '@/platform/persistence/queryHelpers'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { statOfQuantile } from '../../domain/process/measureAggregates'
import type { HintFacts } from '../../domain/process/hints'
import type { PartRestriction, StatisticsScope } from '../../application/statistics/ports'
import {
  KEY_SEPARATOR,
  keptKind,
  quantilesSql,
  restrictionOf,
  scopeConditions,
  sliceSourceSql,
  sliceWindowOf,
  variantCondition,
  windowConditions,
  type RestrictionContext,
  type SliceWindow,
} from './sqlParts'

const num = (value: unknown): number =>
  value === null || value === undefined ? 0 : Number(value)
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
const ratio = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null)

export interface GateQuery {
  readonly scope: StatisticsScope
  readonly parts: readonly PartRestriction[]
  readonly asOf: number
  /** The viewer may see per-person detail. */
  readonly people: boolean
  /**
   * The units the details are about (those that have something in the part): the denominator
   * of the clarify trigger rate.
   */
  readonly units: number
}

interface Plan {
  readonly db: PersistenceDb
  readonly window: SliceWindow
  readonly ctes: SQL
  /** The units' own rounds the parts keep, as a derived table `g` with the unit's rank `r`. */
  readonly rounds: SQL | null
}

function planOf(db: PersistenceDb, query: GateQuery): Plan {
  const t = tablesOf(db)
  const window: SliceWindow = sliceWindowOf(query.scope)
  const context: RestrictionContext = {
    db,
    parts: query.parts,
    sliceSource: (kind) => (kind === 'call' ? sql`SELECT * FROM cs` : sql`SELECT * FROM ms`),
  }
  const ctes = sql`WITH u AS (
      SELECT o.unit_id AS unit_id,
        ROW_NUMBER() OVER (ORDER BY o.started_at DESC, o.unit_id DESC) AS r
      FROM ${t.observationUnits} o WHERE ${scopeConditions(db, query.scope)}
    ),
    cs AS (${sliceSourceSql(db, 'call', query.asOf, window)}),
    ms AS (${sliceSourceSql(db, 'model', query.asOf, window)})`
  const kinds = query.parts.map((part) => part.kind)
  const rounds = keptKind(kinds, 'gate-round')
    ? sql`(SELECT f.*, u.r AS r FROM ${t.observationUnitFacts} f JOIN u ON u.unit_id = f.unit_id
        WHERE f.kind = 'gate-round' AND ${windowConditions('f', window)}
          AND COALESCE(f.b_inherited, FALSE) = FALSE AND ${restrictionOf(context, 'gate-round', 'f')})`
    : null
  return { db, window, ctes, rounds }
}

async function rowsOf(plan: Plan, body: SQL): Promise<Record<string, unknown>[]> {
  return (await Promise.resolve(rawRows(plan.db, sql`${plan.ctes} ${body}`))) as Record<
    string,
    unknown
  >[]
}

const quantile = (row: Record<string, unknown> | undefined): ProcessStat =>
  statOfQuantile(
    row === undefined || num(row.n) === 0
      ? { n: 0, p50: null, p90: null, sum: 0 }
      : { n: num(row.n), p50: numOrNull(row.p50), p90: numOrNull(row.p90), sum: num(row.total) },
  )

/** A round is valid when not void; answered/decided when valid and closed. */
const VALID = sql`COALESCE(g.b_void, FALSE) = FALSE`
const CLOSED = sql`g.b_closed = TRUE`

async function statOf(plan: Plan, values: SQL): Promise<ProcessStat> {
  const [row] = await rowsOf(plan, quantilesSql(sql`SELECT '' AS g, x.v AS v FROM (${values}) x`))
  return quantile(row)
}

/** Per-person rows of the rounds (`peopleOf` / `gatePeopleOf`), most involved first. */
async function peopleOf(plan: Plan, kinds: readonly ProcessGateKind[] | null): Promise<ProcessPersonRow[]> {
  const t = tablesOf(plan.db)
  if (plan.rounds === null) return []
  const kindFilter =
    kinds === null
      ? sql`1 = 1`
      : sql`g.k_gate_kind IN (${sql.join(
          kinds.map((kind) => sql`${kind}`),
          sql.raw(', '),
        )})`
  const persons = sql`(SELECT p.k_user AS user_id, p.b_decided AS decided, p.n_value AS comments,
      p.n_value2 AS answers, p.n_response_ms AS response
    FROM ${t.observationUnitFacts} p JOIN ${plan.rounds} g
      ON p.unit_id = g.unit_id AND p.kind = 'gate-person' AND p.k_ref = g.row_key
    WHERE ${VALID} AND ${CLOSED} AND ${kindFilter} AND ${variantCondition('p', plan.window)})`
  const [sums, medians] = await Promise.all([
    rowsOf(
      plan,
      sql`SELECT x.user_id AS user_id, SUM(CASE WHEN x.decided THEN 1 ELSE 0 END) AS decisions,
          SUM(x.comments) AS comments, SUM(x.answers) AS answers
        FROM ${persons} x GROUP BY x.user_id`,
    ),
    rowsOf(
      plan,
      quantilesSql(sql`SELECT x.user_id AS g, x.response AS v FROM ${persons} x`),
    ),
  ])
  const medianOf = new Map(medians.map((row) => [text(row.g), numOrNull(row.p50)]))
  return sums
    .map((row) => ({
      userId: text(row.user_id),
      decisions: num(row.decisions),
      comments: num(row.comments),
      answers: num(row.answers),
      responseP50: medianOf.get(text(row.user_id)) ?? null,
    }))
    .sort(
      (a, b) =>
        b.decisions + b.comments + b.answers - (a.decisions + a.comments + a.answers) ||
        a.userId.localeCompare(b.userId),
    )
}

async function reviewSummary(plan: Plan, people: boolean): Promise<ProcessReviewSummary | null> {
  if (plan.rounds === null) return null
  const review = sql`(SELECT * FROM ${plan.rounds} g0 WHERE g0.k_gate_kind = 'review')`
  const [counts] = await rowsOf(
    plan,
    sql`SELECT COUNT(*) AS all_rounds,
        SUM(CASE WHEN ${VALID} THEN 1 ELSE 0 END) AS valid,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} THEN 1 ELSE 0 END) AS closed,
        COUNT(DISTINCT CASE WHEN ${VALID} AND ${CLOSED} THEN g.unit_id END) AS closed_units,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} THEN COALESCE(g.m_comments, 0) ELSE 0 END) AS comments,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} AND COALESCE(g.m_comments, 0) > 0 THEN 1 ELSE 0 END) AS with_comments,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} AND COALESCE(g.m_comments, 0) > 0 THEN COALESCE(g.m_commenters, 0) ELSE 0 END) AS commenters,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} AND COALESCE(g.m_comments, 0) > 0 AND COALESCE(g.m_commenters, 0) > 0
          THEN 1.0 * g.m_comments / g.m_commenters ELSE 0 END) AS per_commenter_sum,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} AND COALESCE(g.m_comments, 0) > 0 AND COALESCE(g.m_commenters, 0) > 0
          THEN 1 ELSE 0 END) AS per_commenter_n,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} AND g.k_outcome = 'approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} AND g.k_outcome = 'iterated' THEN 1 ELSE 0 END) AS iterated,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} AND g.k_outcome = 'rejected' THEN 1 ELSE 0 END) AS rejected,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} THEN COALESCE(g.m_documents, 0) ELSE 0 END) AS documents,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} THEN COALESCE(g.m_documents_accepted, 0) ELSE 0 END) AS accepted,
        SUM(CASE WHEN g.b_first_review THEN 1 ELSE 0 END) AS first_rounds,
        SUM(CASE WHEN g.b_first_approved THEN 1 ELSE 0 END) AS first_passed
      FROM ${review} g`,
  )
  if (counts === undefined || num(counts.all_rounds) === 0) return null
  const closedValues = sql`SELECT g.n_wait_ms AS v FROM ${review} g WHERE ${VALID} AND ${CLOSED}`
  const [durationMs, responseMs, handlingMs, reworkMs, byOrdinal, stages, people_] =
    await Promise.all([
      statOf(plan, closedValues),
      statOf(plan, sql`SELECT g.n_response_ms AS v FROM ${review} g WHERE ${VALID} AND ${CLOSED}`),
      statOf(plan, sql`SELECT g.n_handling_ms AS v FROM ${review} g WHERE ${VALID} AND ${CLOSED}`),
      statOf(plan, sql`SELECT g.n_rework_ms AS v FROM ${review} g WHERE ${VALID}`),
      rowsOf(
        plan,
        sql`SELECT g.n_ordinal AS ordinal, COUNT(*) AS rounds, SUM(COALESCE(g.m_comments, 0)) AS comments
          FROM ${review} g WHERE ${VALID} AND ${CLOSED} GROUP BY g.n_ordinal`,
      ),
      reviewStages(plan, review),
      people ? peopleOf(plan, ['review']) : Promise.resolve(null),
    ])
  const closed = num(counts.closed)
  const withComments = num(counts.with_comments)
  const perCommenterN = num(counts.per_commenter_n)
  const documents = num(counts.documents)
  return {
    rounds: closed,
    voidRounds: num(counts.all_rounds) - num(counts.valid),
    durationMs,
    responseMs,
    handlingMs,
    roundsPerUnit: ratio(closed, num(counts.closed_units)),
    firstPassRate: ratio(num(counts.first_passed), num(counts.first_rounds)),
    commentsPerRound: ratio(num(counts.comments), closed),
    commentsPerCommenter: perCommenterN > 0 ? num(counts.per_commenter_sum) / perCommenterN : null,
    commentersPerRound: ratio(num(counts.commenters), withComments),
    reworkMs,
    decisions: {
      approved: num(counts.approved),
      iterated: num(counts.iterated),
      rejected: num(counts.rejected),
    },
    commentsByRound: byOrdinal
      .map((row) => ({ ordinal: num(row.ordinal), rounds: num(row.rounds), comments: num(row.comments) }))
      .sort((a, b) => a.ordinal - b.ordinal),
    documentAcceptRate: ratio(num(counts.accepted), documents),
    byStage: stages,
    people: people_,
  }
}

/** Review rows by stage, in the order the in-memory engine meets the stages. */
async function reviewStages(plan: Plan, review: SQL): Promise<ProcessReviewSummary['byStage']> {
  const [order, sums, durations] = await Promise.all([
    rowsOf(
      plan,
      sql`SELECT g.k_stage AS stage, MIN(g.r * 1000000 + g.seq) AS seen,
          MIN(CASE WHEN g.k_related IS NOT NULL AND g.k_related <> '' THEN g.r * 1000000 + g.seq END) AS related_seen
        FROM ${review} g WHERE ${VALID} GROUP BY g.k_stage`,
    ),
    rowsOf(
      plan,
      sql`SELECT g.k_stage AS stage, COUNT(*) AS rounds, COUNT(DISTINCT g.unit_id) AS units,
          SUM(COALESCE(g.m_comments, 0)) AS comments
        FROM ${review} g WHERE ${VALID} AND ${CLOSED} GROUP BY g.k_stage`,
    ),
    rowsOf(
      plan,
      quantilesSql(sql`SELECT g.k_stage AS g, g.n_wait_ms AS v FROM ${review} g WHERE ${VALID} AND ${CLOSED}`),
    ),
  ])
  const [firsts, related] = await Promise.all([
    rowsOf(
      plan,
      sql`SELECT g.k_stage AS stage, SUM(CASE WHEN g.b_first_review THEN 1 ELSE 0 END) AS decided,
          SUM(CASE WHEN g.b_first_approved THEN 1 ELSE 0 END) AS approved
        FROM ${review} g GROUP BY g.k_stage`,
    ),
    rowsOf(
      plan,
      sql`SELECT g.k_stage AS stage, g.k_related AS related, g.r * 1000000 + g.seq AS seen
        FROM ${review} g WHERE ${VALID} AND g.k_related IS NOT NULL AND g.k_related <> ''`,
    ),
  ])
  const firstRelated = new Map<string, { related: string; seen: number }>()
  for (const row of related) {
    const stage = text(row.stage)
    const seen = num(row.seen)
    const current = firstRelated.get(stage)
    if (current === undefined || seen < current.seen) firstRelated.set(stage, { related: text(row.related), seen })
  }
  const sumOf = new Map(sums.map((row) => [text(row.stage), row]))
  const durationOf = new Map(durations.map((row) => [text(row.g), row]))
  const firstOf = new Map(firsts.map((row) => [text(row.stage), row]))
  return order
    .sort((a, b) => num(a.seen) - num(b.seen))
    .map((row) => {
      const stage = text(row.stage)
      const sum = sumOf.get(stage)
      const first = firstOf.get(stage)
      return {
        stageKey: stage,
        relatedStageKey: firstRelated.get(stage)?.related ?? null,
        roundsPerUnit: ratio(num(sum?.rounds), num(sum?.units)),
        durationMs: quantile(durationOf.get(stage)),
        commentsPerRound: ratio(num(sum?.comments), num(sum?.rounds)),
        firstPassRate: ratio(num(first?.approved), num(first?.decided)),
      }
    })
}

async function clarifySummary(
  plan: Plan,
  people: boolean,
  units: number,
): Promise<ProcessClarifySummary | null> {
  if (plan.rounds === null) return null
  const clarify = sql`(SELECT * FROM ${plan.rounds} g0 WHERE g0.k_gate_kind = 'clarify')`
  const answered = sql`${VALID} AND ${CLOSED}`
  const [counts] = await rowsOf(
    plan,
    sql`SELECT COUNT(*) AS all_rounds, SUM(CASE WHEN ${VALID} THEN 1 ELSE 0 END) AS valid,
        COUNT(DISTINCT g.unit_id) AS asking,
        SUM(CASE WHEN ${answered} THEN 1 ELSE 0 END) AS answered,
        COUNT(DISTINCT CASE WHEN ${answered} THEN g.unit_id END) AS answered_units,
        SUM(CASE WHEN ${answered} THEN COALESCE(g.m_questions, 0) ELSE 0 END) AS questions,
        SUM(CASE WHEN ${answered} AND g.k_outcome = 'stop' THEN 1 ELSE 0 END) AS stops,
        SUM(CASE WHEN ${answered} THEN COALESCE(g.m_answers_recommended, 0) ELSE 0 END) AS recommended,
        SUM(CASE WHEN ${answered} THEN COALESCE(g.m_answers_other, 0) ELSE 0 END) AS other,
        SUM(CASE WHEN ${answered} THEN COALESCE(g.m_answers_custom, 0) ELSE 0 END) AS custom,
        SUM(CASE WHEN ${answered} THEN COALESCE(g.m_answers_skipped, 0) ELSE 0 END) AS skipped,
        SUM(CASE WHEN ${answered} THEN COALESCE(g.m_questions_with_recommendation, 0) ELSE 0 END) AS recommendable
      FROM ${clarify} g`,
  )
  if (counts === undefined || num(counts.all_rounds) === 0) return null
  const [answerMs, responseMs, handlingMs, stageOrder, stageSums, related, people_] =
    await Promise.all([
      statOf(plan, sql`SELECT g.n_wait_ms AS v FROM ${clarify} g WHERE ${answered}`),
      statOf(plan, sql`SELECT g.n_response_ms AS v FROM ${clarify} g WHERE ${answered}`),
      statOf(plan, sql`SELECT g.n_handling_ms AS v FROM ${clarify} g WHERE ${answered}`),
      rowsOf(
        plan,
        sql`SELECT g.k_stage AS stage, MIN(g.r * 1000000 + g.seq) AS seen FROM ${clarify} g
          WHERE ${answered} GROUP BY g.k_stage`,
      ),
      rowsOf(
        plan,
        sql`SELECT g.k_stage AS stage, COUNT(*) AS rounds, COUNT(DISTINCT g.unit_id) AS units
          FROM ${clarify} g WHERE ${answered} GROUP BY g.k_stage`,
      ),
      rowsOf(
        plan,
        sql`SELECT g.k_stage AS stage, g.k_related AS related, g.r * 1000000 + g.seq AS seen
          FROM ${clarify} g WHERE ${answered} AND g.k_related IS NOT NULL AND g.k_related <> ''`,
      ),
      people ? peopleOf(plan, ['clarify']) : Promise.resolve(null),
    ])
  const firstRelated = new Map<string, { related: string; seen: number }>()
  for (const row of related) {
    const stage = text(row.stage)
    const seen = num(row.seen)
    const current = firstRelated.get(stage)
    if (current === undefined || seen < current.seen) firstRelated.set(stage, { related: text(row.related), seen })
  }
  const sumOf = new Map(stageSums.map((row) => [text(row.stage), row]))
  const answeredCount = num(counts.answered)
  const recommendable = num(counts.recommendable)
  return {
    rounds: answeredCount,
    voidRounds: num(counts.all_rounds) - num(counts.valid),
    triggerRate: ratio(num(counts.asking), units),
    unitsAsking: num(counts.asking),
    roundsPerUnit: ratio(answeredCount, num(counts.answered_units)),
    questionsPerRound: ratio(num(counts.questions), answeredCount),
    answerMs,
    responseMs,
    handlingMs,
    stopRate: ratio(num(counts.stops), answeredCount),
    answers: {
      recommended: num(counts.recommended),
      other: num(counts.other),
      custom: num(counts.custom),
      skipped: num(counts.skipped),
    },
    answersWithRecommendation: recommendable,
    recommendedRate: ratio(num(counts.recommended), recommendable),
    byStage: stageOrder
      .sort((a, b) => num(a.seen) - num(b.seen))
      .map((row) => {
        const stage = text(row.stage)
        const sum = sumOf.get(stage)
        return {
          stageKey: stage,
          askingStageKey: firstRelated.get(stage)?.related ?? null,
          roundsPerUnit: ratio(num(sum?.rounds), num(sum?.units)),
        }
      }),
    people: people_,
  }
}

async function mindmapSummary(plan: Plan, partFiltered: boolean): Promise<ProcessMindmapSummary | null> {
  if (plan.rounds === null) return null
  const t = tablesOf(plan.db)
  const maps = sql`(SELECT * FROM ${plan.rounds} g0
    WHERE g0.k_gate_kind = 'clarify' AND g0.b_mindmap = TRUE
      AND COALESCE(g0.b_void, FALSE) = FALSE AND g0.b_closed = TRUE)`
  const [counts] = await rowsOf(
    plan,
    sql`SELECT COUNT(*) AS maps, COUNT(DISTINCT g.unit_id || ${KEY_SEPARATOR} || g.k_instance) AS askers,
        SUM(COALESCE(g.m_questions, 0)) AS questions, SUM(COALESCE(g.m_depth_sum, 0)) AS depth_sum,
        MAX(g.m_depth_max) AS depth_max, SUM(COALESCE(g.m_followup_requests, 0)) AS followups,
        SUM(COALESCE(g.m_questions_initial, 0)) AS initial,
        SUM(COALESCE(g.m_questions_followup, 0)) AS followup_questions,
        SUM(COALESCE(g.m_maturity_decided, 0)) AS decided,
        SUM(COALESCE(g.m_maturity_provisional, 0)) AS provisional,
        SUM(COALESCE(g.m_maturity_unmarked, 0)) AS unmarked,
        SUM(COALESCE(g.m_answers_skipped, 0)) AS skipped,
        SUM(CASE WHEN g.n_value2 IS NOT NULL THEN g.n_value ELSE 0 END) AS covered,
        SUM(COALESCE(g.n_value2, 0)) AS configured
      FROM ${maps} g`,
  )
  if (counts === undefined || num(counts.maps) === 0) return null
  // Follow-up generation calls of the units the maps belong to.
  const [durationMs, generation] = await Promise.all([
    statOf(plan, sql`SELECT g.n_wait_ms AS v FROM ${maps} g`),
    rowsOf(
      plan,
      sql`SELECT SUM(CASE WHEN c.n_duration_ms IS NOT NULL THEN c.n_duration_ms ELSE 0 END) AS duration_sum,
          SUM(CASE WHEN c.n_duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS timed,
          SUM(COALESCE(c.n_tokens, 0)) AS tokens, COUNT(*) AS calls
        FROM ${t.observationUnitFacts} c
        WHERE c.kind = 'mindmap-call' AND ${variantCondition('c', plan.window)} AND c.unit_id IN (${
          // Whole runs: every unit of the scope. Under a part filter, the units whose rounds the
          // part keeps stand for the units that have something in it.
          partFiltered ? sql`SELECT DISTINCT g.unit_id FROM ${plan.rounds} g` : sql`SELECT u.unit_id FROM u`
        })`,
    ),
  ])
  const mapsCount = num(counts.maps)
  const questions = num(counts.questions)
  const timed = num(generation[0]?.timed)
  const calls = num(generation[0]?.calls)
  return {
    maps: mapsCount,
    depthMean: ratio(num(counts.depth_sum), questions),
    depthMax: numOrNull(counts.depth_max),
    mapsPerNode: ratio(mapsCount, num(counts.askers)),
    followupsPerMap: ratio(num(counts.followups), mapsCount),
    questionsPerMap: ratio(questions, mapsCount),
    initialQuestionsPerMap: ratio(num(counts.initial), mapsCount),
    followupQuestionsPerMap: ratio(num(counts.followup_questions), mapsCount),
    durationMs,
    followupGenerationMs: timed > 0 ? Math.round(num(generation[0]?.duration_sum) / timed) : null,
    followupGenerationTokens: calls > 0 ? Math.round(num(generation[0]?.tokens) / calls) : null,
    maturity: {
      decided: num(counts.decided),
      provisional: num(counts.provisional),
      unmarked: num(counts.unmarked),
      skipped: num(counts.skipped),
    },
    categoryCoverage: ratio(num(counts.covered), num(counts.configured)),
  }
}

async function decisionGate(plan: Plan, kind: ProcessGateKind): Promise<ProcessDecisionGate | null> {
  if (plan.rounds === null) return null
  const rounds = sql`(SELECT * FROM ${plan.rounds} g0 WHERE g0.k_gate_kind = ${kind})`
  const [counts] = await rowsOf(
    plan,
    sql`SELECT COUNT(*) AS all_rounds,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} THEN 1 ELSE 0 END) AS closed,
        SUM(CASE WHEN ${VALID} AND ${CLOSED} AND g.k_outcome = 'rejected' THEN 1 ELSE 0 END) AS rejected
      FROM ${rounds} g`,
  )
  if (counts === undefined || num(counts.all_rounds) === 0) return null
  const [waitMs, extra] = await Promise.all([
    statOf(plan, sql`SELECT g.n_wait_ms AS v FROM ${rounds} g WHERE ${VALID} AND ${CLOSED}`),
    // The rounds after a rejection: the next valid round of the unit, by opening time.
    rowsOf(
      plan,
      sql`SELECT SUM(CASE WHEN x.next_round - x.k_round > 0 THEN x.next_round - x.k_round ELSE 0 END) AS extra_sum,
          COUNT(*) AS pairs
        FROM (
          SELECT g.k_outcome AS k_outcome, g.k_round AS k_round,
            LEAD(g.k_round) OVER (PARTITION BY g.unit_id ORDER BY g.t_start, g.seq) AS next_round,
            LEAD(g.unit_id) OVER (PARTITION BY g.unit_id ORDER BY g.t_start, g.seq) AS next_unit
          FROM ${rounds} g WHERE ${VALID}
        ) x
        WHERE x.k_outcome = 'rejected' AND x.next_unit IS NOT NULL
          AND x.k_round IS NOT NULL AND x.next_round IS NOT NULL`,
    ),
  ])
  const closed = num(counts.closed)
  const rejected = num(counts.rejected)
  const pairs = num(extra[0]?.pairs)
  return {
    rounds: closed,
    waitMs,
    rejections: rejected,
    rejectRate: ratio(rejected, closed),
    extraRoundsAfterReject: pairs > 0 ? num(extra[0]?.extra_sum) / pairs : null,
  }
}

/** The gate details of a summary (`observationSummary.ts` `gateDetailsOf`). */
export async function queryGateDetails(
  db: PersistenceDb,
  query: GateQuery,
): Promise<ObservationGateDetails> {
  const plan = planOf(db, query)
  const [review, clarify, mindmap, completion, planConfirm, people] = await Promise.all([
    reviewSummary(plan, query.people),
    clarifySummary(plan, query.people, query.units),
    mindmapSummary(plan, query.parts.length > 0),
    decisionGate(plan, 'completion'),
    decisionGate(plan, 'plan-confirm'),
    query.people ? peopleOf(plan, null) : Promise.resolve(null),
  ])
  return { review, clarify, mindmap, completion, planConfirm, people }
}

/** The gate facts the hint rules read (`summaryBase.ts` `gateHintFacts`), whole runs. */
export async function queryGateHintFacts(
  db: PersistenceDb,
  scope: StatisticsScope,
  asOf: number,
  kinds: readonly ProcessGateKind[],
): Promise<HintFacts['gates']> {
  const plan = planOf(db, { scope, parts: [], asOf, people: false, units: 0 })
  if (plan.rounds === null) return []
  const rows = await rowsOf(
    plan,
    sql`SELECT q.g AS kind, q.n AS n, q.p50 AS p50, q.p90 AS p90 FROM (${quantilesSql(
      sql`SELECT g.k_gate_kind AS g, g.n_wait_ms AS v FROM ${plan.rounds} g WHERE ${VALID} AND ${CLOSED}`,
    )}) q`,
  )
  const byKind = new Map(rows.map((row) => [text(row.kind), row]))
  return kinds.flatMap((kind) => {
    const row = byKind.get(kind)
    const n = num(row?.n)
    return n === 0 ? [] : [{ kind, rounds: n, p50: numOrNull(row?.p50), p90: numOrNull(row?.p90) }]
  })
}
