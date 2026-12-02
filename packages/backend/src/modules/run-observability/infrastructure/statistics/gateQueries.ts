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
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { statOfQuantile } from '../../domain/process/measureAggregates'
import type { HintFacts } from '../../domain/process/hints'
import type { PartRestriction, StatisticsScope } from '../../application/statistics/ports'
import {
  KEY_SEPARATOR,
  factsSatisfyScope,
  int,
  joinSql,
  keptKind,
  presentFactKinds,
  quantilesSql,
  restrictionOf,
  runLimited,
  scopeConditions,
  sliceWindowOf,
  statsRows,
  variantCondition,
  windowConditions,
  type RestrictionContext,
  type SliceWindow,
} from './sqlParts'

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value))
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)
const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value)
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
  /** Configured mindmap top-level categories per stage from the scope's newest workflow definitions. */
  readonly mindmapCategories?: Readonly<Record<string, readonly string[]>>
  /** When true, only computes `clarify` (used by `workflowStatistics.hints`). */
  readonly clarifyOnly?: boolean
}

interface Plan {
  readonly db: PersistenceDb
  readonly window: SliceWindow
  readonly direct: boolean
  readonly ctes: SQL
  /** The units' own rounds the parts keep, as a derived table `g`. */
  readonly rounds: SQL | null
}

function planOf(db: PersistenceDb, query: GateQuery): Plan {
  const t = tablesOf(db)
  const window: SliceWindow = sliceWindowOf(query.scope)
  const context: RestrictionContext = {
    db,
    parts: query.parts,
    sliceScope: { asOf: query.asOf, window },
  }
  const direct = factsSatisfyScope(query.scope)
  const ctes = direct
    ? sql``
    : sql`WITH u AS MATERIALIZED (
        SELECT o.unit_id AS unit_id
        FROM ${t.observationUnits} o WHERE ${scopeConditions(db, query.scope)}
      )`
  const kinds = query.parts.map((part) => part.kind)
  const rounds = !keptKind(kinds, 'gate-round')
    ? null
    : direct
      ? sql`(SELECT f.* FROM ${t.observationUnitFacts} f
          WHERE f.kind = 'gate-round' AND ${windowConditions('f', window)}
            AND COALESCE(f.b_inherited, FALSE) = FALSE AND ${restrictionOf(context, 'gate-round', 'f')})`
      : sql`(SELECT f.* FROM u CROSS JOIN ${t.observationUnitFacts} f
          WHERE f.unit_id = u.unit_id AND f.kind = 'gate-round' AND ${variantCondition('f', window)}
            AND COALESCE(f.b_inherited, FALSE) = FALSE AND ${restrictionOf(context, 'gate-round', 'f')})`
  return { db, window, direct, ctes, rounds }
}

async function rowsOf(plan: Plan, body: SQL): Promise<Record<string, unknown>[]> {
  return await statsRows(plan.db, sql`${plan.ctes} ${body}`)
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
  const [row] = await rowsOf(
    plan,
    quantilesSql(plan.db, sql`SELECT '' AS g, x.v AS v FROM (${values}) x`),
  )
  return quantile(row)
}

/** Per-person rows of the rounds (`peopleOf` / `gatePeopleOf`), most involved first. */
async function peopleOf(
  plan: Plan,
  kinds: readonly ProcessGateKind[] | null,
): Promise<ProcessPersonRow[]> {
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
    FROM ${plan.rounds} g CROSS JOIN ${t.observationUnitFacts} p
    WHERE p.unit_id = g.unit_id AND p.kind = 'gate-person' AND p.k_ref = g.row_key
      AND ${VALID} AND ${CLOSED} AND ${kindFilter} AND ${variantCondition('p', plan.window)})`
  const sums = await rowsOf(
    plan,
    sql`SELECT x.user_id AS user_id, SUM(CASE WHEN x.decided THEN 1 ELSE 0 END) AS decisions,
        SUM(x.comments) AS comments, SUM(x.answers) AS answers
      FROM ${persons} x GROUP BY x.user_id`,
  )
  const medians = await rowsOf(
    plan,
    quantilesSql(plan.db, sql`SELECT x.user_id AS g, x.response AS v FROM ${persons} x`),
  )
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

async function reviewSummary(
  plan: Plan,
  people: boolean,
  hasPeople: boolean,
): Promise<ProcessReviewSummary | null> {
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
        SUM(CASE WHEN g.b_first_approved THEN 1 ELSE 0 END) AS first_passed,
        COUNT(CASE WHEN ${VALID} AND ${CLOSED} THEN g.n_response_ms END) AS has_response,
        COUNT(CASE WHEN ${VALID} AND ${CLOSED} THEN g.n_handling_ms END) AS has_handling,
        COUNT(CASE WHEN ${VALID} THEN g.n_rework_ms END) AS has_rework
      FROM ${review} g`,
  )
  if (counts === undefined || num(counts.all_rounds) === 0) return null
  const emptyStat: ProcessStat = quantile(undefined)
  const closedValues = sql`SELECT g.n_wait_ms AS v FROM ${review} g WHERE ${VALID} AND ${CLOSED}`
  const [durationMs, responseMs, handlingMs, reworkMs, byOrdinal, stages, people_] =
    await runLimited([
      () => statOf(plan, closedValues),
      () =>
        num(counts.has_response) > 0
          ? statOf(
              plan,
              sql`SELECT g.n_response_ms AS v FROM ${review} g WHERE ${VALID} AND ${CLOSED}`,
            )
          : Promise.resolve(emptyStat),
      () =>
        num(counts.has_handling) > 0
          ? statOf(
              plan,
              sql`SELECT g.n_handling_ms AS v FROM ${review} g WHERE ${VALID} AND ${CLOSED}`,
            )
          : Promise.resolve(emptyStat),
      () =>
        num(counts.has_rework) > 0
          ? statOf(plan, sql`SELECT g.n_rework_ms AS v FROM ${review} g WHERE ${VALID}`)
          : Promise.resolve(emptyStat),
      () =>
        rowsOf(
          plan,
          sql`SELECT g.n_ordinal AS ordinal, COUNT(*) AS rounds, SUM(COALESCE(g.m_comments, 0)) AS comments
          FROM ${review} g WHERE ${VALID} AND ${CLOSED} GROUP BY g.n_ordinal`,
        ),
      () => reviewStages(plan, review),
      () =>
        people
          ? hasPeople
            ? peopleOf(plan, ['review'])
            : Promise.resolve([])
          : Promise.resolve(null),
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
      .map((row) => ({
        ordinal: num(row.ordinal),
        rounds: num(row.rounds),
        comments: num(row.comments),
      }))
      .sort((a, b) => a.ordinal - b.ordinal),
    documentAcceptRate: ratio(num(counts.accepted), documents),
    byStage: stages,
    people: people_,
  }
}

/** Review rows by stage, in the order the in-memory engine meets the stages. */
async function reviewStages(plan: Plan, review: SQL): Promise<ProcessReviewSummary['byStage']> {
  const [sums, durations] = await runLimited([
    () =>
      rowsOf(
        plan,
        sql`SELECT g.k_stage AS stage,
          SUM(CASE WHEN ${VALID} AND ${CLOSED} THEN 1 ELSE 0 END) AS rounds,
          COUNT(DISTINCT CASE WHEN ${VALID} AND ${CLOSED} THEN g.unit_id END) AS units,
          SUM(CASE WHEN ${VALID} AND ${CLOSED} THEN COALESCE(g.m_comments, 0) ELSE 0 END) AS comments,
          SUM(CASE WHEN g.b_first_review THEN 1 ELSE 0 END) AS decided,
          SUM(CASE WHEN g.b_first_approved THEN 1 ELSE 0 END) AS approved,
          MAX(CASE WHEN ${VALID} THEN g.started_at END) AS max_valid_started,
          MAX(CASE WHEN ${VALID} AND g.k_related IS NOT NULL AND g.k_related <> '' THEN g.started_at END) AS max_related_started
        FROM ${review} g GROUP BY g.k_stage`,
      ),
    () =>
      rowsOf(
        plan,
        quantilesSql(
          plan.db,
          sql`SELECT g.k_stage AS g, g.n_wait_ms AS v FROM ${review} g WHERE ${VALID} AND ${CLOSED}`,
        ),
      ),
  ])
  const validMaxByStage = new Map<string, number>()
  const relatedMaxByStage = new Map<string, number>()
  const timestamps = new Set<number>()
  for (const row of sums) {
    const stage = text(row.stage)
    const maxValid = numOrNull(row.max_valid_started)
    if (maxValid !== null) {
      validMaxByStage.set(stage, maxValid)
      timestamps.add(maxValid)
    }
    const maxRelated = numOrNull(row.max_related_started)
    if (maxRelated !== null) {
      relatedMaxByStage.set(stage, maxRelated)
      timestamps.add(maxRelated)
    }
  }
  if (validMaxByStage.size === 0) return []
  let orderedStages: string[]
  const firstRelated = new Map<string, string>()
  if (timestamps.size <= 200) {
    const tsList = [...timestamps].map((ts) => int(ts))
    const candidates = await rowsOf(
      plan,
      sql`SELECT g.k_stage AS stage, g.started_at AS started_at, g.unit_id AS unit_id,
          g.seq AS seq, g.k_related AS related
        FROM ${review} g
        WHERE ${VALID} AND g.started_at IN (${joinSql(tsList, ', ')})`,
    )
    candidates.sort(
      (a, b) =>
        num(b.started_at) - num(a.started_at) ||
        (text(b.unit_id) < text(a.unit_id) ? -1 : text(b.unit_id) > text(a.unit_id) ? 1 : 0) ||
        num(a.seq) - num(b.seq),
    )
    const seenValid = new Set<string>()
    orderedStages = []
    for (const row of candidates) {
      const stage = text(row.stage)
      const ts = num(row.started_at)
      if (!seenValid.has(stage) && validMaxByStage.get(stage) === ts) {
        seenValid.add(stage)
        orderedStages.push(stage)
      }
      const rel = row.related === null || row.related === undefined ? '' : text(row.related)
      if (rel !== '' && !firstRelated.has(stage) && relatedMaxByStage.get(stage) === ts) {
        firstRelated.set(stage, rel)
      }
    }
  } else {
    const [order, related] = await runLimited([
      () =>
        rowsOf(
          plan,
          sql`SELECT x.stage AS stage FROM (
            SELECT g.k_stage AS stage, g.started_at AS started_at, g.unit_id AS unit_id, g.seq AS seq,
              ROW_NUMBER() OVER (PARTITION BY g.k_stage ORDER BY g.started_at DESC, g.unit_id DESC, g.seq ASC) AS rn
            FROM ${review} g WHERE ${VALID}
          ) x WHERE x.rn = 1
          ORDER BY x.started_at DESC, x.unit_id DESC, x.seq ASC`,
        ),
      () =>
        rowsOf(
          plan,
          sql`SELECT x.stage AS stage, x.related AS related FROM (
            SELECT g.k_stage AS stage, g.k_related AS related,
              ROW_NUMBER() OVER (PARTITION BY g.k_stage ORDER BY g.started_at DESC, g.unit_id DESC, g.seq ASC) AS rn
            FROM ${review} g WHERE ${VALID} AND g.k_related IS NOT NULL AND g.k_related <> ''
          ) x WHERE x.rn = 1`,
        ),
    ])
    orderedStages = order.map((row) => text(row.stage))
    for (const row of related) firstRelated.set(text(row.stage), text(row.related))
  }
  const sumOf = new Map(sums.map((row) => [text(row.stage), row]))
  const durationOf = new Map(durations.map((row) => [text(row.g), row]))
  return orderedStages.map((stage) => {
    const sum = sumOf.get(stage)
    return {
      stageKey: stage,
      relatedStageKey: firstRelated.get(stage) ?? null,
      roundsPerUnit: ratio(num(sum?.rounds), num(sum?.units)),
      durationMs: quantile(durationOf.get(stage)),
      commentsPerRound: ratio(num(sum?.comments), num(sum?.rounds)),
      firstPassRate: ratio(num(sum?.approved), num(sum?.decided)),
    }
  })
}

async function clarifySummary(
  plan: Plan,
  people: boolean,
  hasPeople: boolean,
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
    await runLimited([
      () => statOf(plan, sql`SELECT g.n_wait_ms AS v FROM ${clarify} g WHERE ${answered}`),
      () => statOf(plan, sql`SELECT g.n_response_ms AS v FROM ${clarify} g WHERE ${answered}`),
      () => statOf(plan, sql`SELECT g.n_handling_ms AS v FROM ${clarify} g WHERE ${answered}`),
      () =>
        rowsOf(
          plan,
          sql`SELECT x.stage AS stage FROM (
            SELECT g.k_stage AS stage, g.started_at AS started_at, g.unit_id AS unit_id, g.seq AS seq,
              ROW_NUMBER() OVER (PARTITION BY g.k_stage ORDER BY g.started_at DESC, g.unit_id DESC, g.seq ASC) AS rn
            FROM ${clarify} g WHERE ${answered}
          ) x WHERE x.rn = 1
          ORDER BY x.started_at DESC, x.unit_id DESC, x.seq ASC`,
        ),
      () =>
        rowsOf(
          plan,
          sql`SELECT g.k_stage AS stage, COUNT(*) AS rounds, COUNT(DISTINCT g.unit_id) AS units
          FROM ${clarify} g WHERE ${answered} GROUP BY g.k_stage`,
        ),
      () =>
        rowsOf(
          plan,
          sql`SELECT x.stage AS stage, x.related AS related FROM (
            SELECT g.k_stage AS stage, g.k_related AS related,
              ROW_NUMBER() OVER (PARTITION BY g.k_stage ORDER BY g.started_at DESC, g.unit_id DESC, g.seq ASC) AS rn
            FROM ${clarify} g WHERE ${answered} AND g.k_related IS NOT NULL AND g.k_related <> ''
          ) x WHERE x.rn = 1`,
        ),
      () =>
        people
          ? hasPeople
            ? peopleOf(plan, ['clarify'])
            : Promise.resolve([])
          : Promise.resolve(null),
    ])
  const firstRelated = new Map(related.map((row) => [text(row.stage), text(row.related)]))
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
    byStage: stageOrder.map((row) => {
      const stage = text(row.stage)
      const sum = sumOf.get(stage)
      return {
        stageKey: stage,
        askingStageKey: firstRelated.get(stage) ?? null,
        roundsPerUnit: ratio(num(sum?.rounds), num(sum?.units)),
      }
    }),
    people: people_,
  }
}

async function mindmapSummary(
  plan: Plan,
  partFiltered: boolean,
  mindmapCategories?: Readonly<Record<string, readonly string[]>>,
): Promise<ProcessMindmapSummary | null> {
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
  // Follow-up generation calls of the units the maps belong to, plus category coverage against the
  // newest workflow definitions when supplied (design §2.2 #3, matching `gateSummary.ts:300-305`).
  const useNewestCategories = mindmapCategories !== undefined
  const [durationMs, generation, mapCategoryRows] = await runLimited([
    () => statOf(plan, sql`SELECT g.n_wait_ms AS v FROM ${maps} g`),
    () =>
      rowsOf(
        plan,
        sql`SELECT SUM(CASE WHEN c.n_duration_ms IS NOT NULL THEN c.n_duration_ms ELSE 0 END) AS duration_sum,
          SUM(CASE WHEN c.n_duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS timed,
          SUM(COALESCE(c.n_tokens, 0)) AS tokens, COUNT(*) AS calls
        FROM ${t.observationUnitFacts} c
        WHERE c.kind = 'mindmap-call' AND ${
          // Whole runs on direct-fact scopes read the indexed window directly; part filters or
          // restricted scopes filter by matching unit ids.
          partFiltered
            ? sql`${variantCondition('c', plan.window)} AND c.unit_id IN (SELECT DISTINCT g.unit_id FROM ${plan.rounds} g)`
            : plan.direct
              ? windowConditions('c', plan.window)
              : sql`${variantCondition('c', plan.window)} AND c.unit_id IN (SELECT u.unit_id FROM u)`
        }`,
      ),
    () =>
      useNewestCategories
        ? rowsOf(plan, sql`SELECT g.k_stage AS stage, g.j_extra AS extra FROM ${maps} g`)
        : Promise.resolve([] as Record<string, unknown>[]),
  ])
  let covered = num(counts.covered)
  let configured = num(counts.configured)
  if (useNewestCategories) {
    covered = 0
    configured = 0
    for (const row of mapCategoryRows) {
      const allowedList = mindmapCategories[text(row.stage)]
      if (allowedList === undefined || allowedList.length === 0) continue
      const allowed = new Set(allowedList)
      configured += allowed.size
      let parsed: unknown = row.extra
      if (typeof parsed === 'string') {
        try {
          parsed = JSON.parse(parsed)
        } catch {
          parsed = null
        }
      }
      const rawCats =
        parsed !== null && typeof parsed === 'object'
          ? (parsed as { readonly categories?: unknown }).categories
          : undefined
      if (Array.isArray(rawCats)) {
        const hit = new Set<string>()
        for (const name of rawCats) if (typeof name === 'string' && allowed.has(name)) hit.add(name)
        covered += hit.size
      }
    }
  }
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
    categoryCoverage: ratio(covered, configured),
  }
}

async function decisionGate(
  plan: Plan,
  kind: ProcessGateKind,
): Promise<ProcessDecisionGate | null> {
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
  const waitMs = await statOf(
    plan,
    sql`SELECT g.n_wait_ms AS v FROM ${rounds} g WHERE ${VALID} AND ${CLOSED}`,
  )
  // The rounds after a rejection: the next valid round of the unit, by opening time.
  const extra = await rowsOf(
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
  )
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
  const empty: ObservationGateDetails = {
    review: null,
    clarify: null,
    mindmap: null,
    completion: null,
    planConfirm: null,
    people: query.people ? [] : null,
  }
  const present = await presentFactKinds(db, sliceWindowOf(query.scope), [
    'gate-round',
    'gate-person',
  ])
  if (!present.has('gate-round')) return empty
  const plan = planOf(db, query)
  if (plan.rounds === null) return empty
  if (query.clarifyOnly === true) {
    const clarifyExists = await rowsOf(
      plan,
      sql`SELECT 1 AS hit FROM ${plan.rounds} g WHERE g.k_gate_kind = 'clarify' LIMIT 1`,
    )
    if (clarifyExists.length === 0) return empty
    const hasPeople = query.people && present.has('gate-person')
    const clarify = await clarifySummary(plan, query.people, hasPeople, query.units)
    return { ...empty, clarify }
  }
  const kindRows = await rowsOf(
    plan,
    sql`SELECT DISTINCT g.k_gate_kind AS kind,
        CASE WHEN g.b_mindmap = TRUE AND ${VALID} AND ${CLOSED} THEN 1 ELSE 0 END AS has_mindmap
      FROM ${plan.rounds} g`,
  )
  if (kindRows.length === 0) return empty
  const presentKinds = new Set<string>()
  let hasMindmap = false
  for (const row of kindRows) {
    const kind = text(row.kind)
    presentKinds.add(kind)
    if (kind === 'clarify' && num(row.has_mindmap) > 0) hasMindmap = true
  }
  const hasPeople = query.people && present.has('gate-person')
  const review = presentKinds.has('review')
    ? await reviewSummary(plan, query.people, hasPeople)
    : null
  const clarify = presentKinds.has('clarify')
    ? await clarifySummary(plan, query.people, hasPeople, query.units)
    : null
  const mindmap = hasMindmap
    ? await mindmapSummary(plan, query.parts.length > 0, query.mindmapCategories)
    : null
  const completion = presentKinds.has('completion') ? await decisionGate(plan, 'completion') : null
  const planConfirm = presentKinds.has('plan-confirm')
    ? await decisionGate(plan, 'plan-confirm')
    : null
  const people = query.people ? (hasPeople ? await peopleOf(plan, null) : []) : null
  return { review, clarify, mindmap, completion, planConfirm, people }
}

/** The gate facts the hint rules read (`summaryBase.ts` `gateHintFacts`), whole runs. */
export async function queryGateHintFacts(
  db: PersistenceDb,
  scope: StatisticsScope,
  asOf: number,
  kinds: readonly ProcessGateKind[],
): Promise<HintFacts['gates']> {
  const present = await presentFactKinds(db, sliceWindowOf(scope), ['gate-round'])
  if (!present.has('gate-round')) return []
  const plan = planOf(db, { scope, parts: [], asOf, people: false, units: 0 })
  if (plan.rounds === null) return []
  const rows = await rowsOf(
    plan,
    sql`SELECT q.g AS kind, q.n AS n, q.p50 AS p50, q.p90 AS p90 FROM (${quantilesSql(
      plan.db,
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
