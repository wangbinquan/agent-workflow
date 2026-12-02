// RFC-633 §8.3 — the digital-employee statistics in SQL: what `kinds/employee.ts` adds up case by
// case (`employeeMetrics`, `outcomesOf`, `cycleOf`, the work items' rounds, approvals and blocks),
// over every projected case of a scope, from the `de-*` rows the assembler writes
// (`application/statistics/employeeQueriesPort.ts`) and the generic rows of executions. Each case
// was judged by its own type revision when it was projected (design §2.2 #1); nothing here reads a
// manifest.

import { sql, type SQL } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { EMPTY_QUANTILE, type QuantileAggregate } from '../../domain/process/measureAggregates'
import type { StatisticsScope } from '../../application/statistics/ports'
import {
  DE_APPROVAL,
  DE_BLOCK,
  DE_BLOCK_CURRENT,
  DE_BLOCK_OPERATIONS,
  DE_BLOCK_SPAN,
  DE_CASE,
  DE_CASE_ROW,
  DE_ROUND,
  type EmployeeCaseSums,
  type EmployeeQueries,
} from '../../application/statistics/employeeQueriesPort'
import { factColumn } from '../../application/statistics/workgroupQueriesPort'
import {
  quantilesSql,
  scopeConditions,
  sliceWindowOf,
  statsRows,
  windowConditions,
} from './sqlParts'

const num = (value: unknown): number => {
  if (value === null || value === undefined) return 0
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : num(value)
const text = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value)

const parseJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

/** A column of a fact row alias, by its `FactValues` property (`employeeQueriesPort.ts`). */
const at = (alias: string, property: Parameters<typeof factColumn>[0]): SQL =>
  sql.raw(`${alias}.${factColumn(property)}`)

async function rowsOf(db: PersistenceDb, query: SQL): Promise<Record<string, unknown>[]> {
  return await statsRows(db, query)
}

const ENDED = sql`u.status IN ('succeeded', 'failed', 'canceled')`

/** `u`: the cases of the scope, with the group they are summed in and their rank newest first. */
function unitsCte(db: PersistenceDb, scope: StatisticsScope, by: 'none' | 'capability'): SQL {
  const t = tablesOf(db)
  const group = by === 'none' ? sql`''` : sql`(o.type || ':' || o.capability)`
  return sql`u AS MATERIALIZED (
    SELECT o.unit_id AS unit_id, ${group} AS g, o.status AS status, o.started_at AS started_at,
      o.ended_at AS ended_at, o.wait_ms AS wait_ms,
      ROW_NUMBER() OVER (ORDER BY o.started_at DESC, o.unit_id DESC) AS r
    FROM ${t.observationUnits} o WHERE ${scopeConditions(db, scope)}
  )`
}

const quantileOfRow = (row: Record<string, unknown> | undefined): QuantileAggregate => {
  const n = num(row?.n)
  if (row === undefined || n === 0) return EMPTY_QUANTILE
  return { n, p50: numOrNull(row.p50), p90: numOrNull(row.p90), sum: num(row.total) }
}

const EMPTY_SUMS: EmployeeCaseSums = {
  units: 0,
  ended: 0,
  outcomes: { merged: 0, noChange: 0, otherFinished: 0, failed: 0 },
  mergedEnded: 0,
  blockedUnits: 0,
  blockedSpans: 0,
  feedbackSum: 0,
  feedbackUnits: 0,
  resumes: 0,
  terminations: 0,
  reworkDeclared: 0,
}

export function createEmployeeQueries(db: PersistenceDb): EmployeeQueries {
  const tables = () => tablesOf(db)
  const factsTable = () => tables().observationUnitFacts
  /** The case's own `de-round` row, joined to `u` as `c`. */
  const caseRow = (window: ReturnType<typeof sliceWindowOf>) =>
    sql`c.unit_id = u.unit_id AND c.kind = 'de-round' AND c.row_key = ${DE_CASE_ROW} AND ${windowConditions('c', window)}`
  const merged = sql`${at('c', DE_CASE.bucket)} = 'merged'`

  return {
    async newestCase(scope) {
      const t = tables()
      const [row] = await rowsOf(
        db,
        sql`SELECT o.unit_id AS unit_id, o.type_json AS type_json FROM ${t.observationUnits} o
          WHERE ${scopeConditions(db, scope)}
          ORDER BY o.started_at DESC, o.unit_id DESC LIMIT 1`,
      )
      return row === undefined
        ? null
        : { unitId: text(row.unit_id), typeJson: parseJson(row.type_json) }
    },

    async executedItems(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const found = await rowsOf(
        db,
        sql`WITH ${unitsCte(db, scope, 'none')}
        SELECT x.stage AS stage, x.r AS r, x.seq AS seq FROM (
          SELECT e.k_stage AS stage, u.r AS r, e.seq AS seq,
            ROW_NUMBER() OVER (PARTITION BY e.k_stage ORDER BY u.r, e.seq) AS pick
          FROM ${facts} e JOIN u ON u.unit_id = e.unit_id
          WHERE e.kind = 'execution' AND e.k_stage IS NOT NULL AND ${windowConditions('e', window)}
        ) x WHERE x.pick = 1`,
      )
      return found
        .map((row) => ({ stage: text(row.stage), r: num(row.r), seq: num(row.seq) }))
        .sort((a, b) => a.r - b.r || a.seq - b.seq)
        .map((row) => row.stage)
    },

    async caseSums(scope, by) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const ctes = sql`WITH ${unitsCte(db, scope, by)}`
      const bucket = (name: string) =>
        sql`SUM(CASE WHEN ${at('c', DE_CASE.bucket)} = ${name} THEN 1 ELSE 0 END)`
      const blockRow = (row: string) =>
        sql`b.kind = 'de-block' AND ${at('b', DE_BLOCK.row)} = ${row} AND ${windowConditions('b', window)}`
      const [cases, blocked, operations] = await Promise.all([
        rowsOf(
          db,
          sql`${ctes}
          SELECT u.g AS g, COUNT(*) AS units,
            SUM(CASE WHEN ${ENDED} THEN 1 ELSE 0 END) AS ended,
            ${bucket('merged')} AS merged, ${bucket('noChange')} AS no_change,
            ${bucket('otherFinished')} AS other_finished, ${bucket('failed')} AS failed,
            SUM(CASE WHEN ${ENDED} AND ${merged} THEN 1 ELSE 0 END) AS merged_ended,
            SUM(CASE WHEN ${ENDED} AND ${at('c', DE_CASE.feedback)} IS NOT NULL THEN ${at('c', DE_CASE.feedback)} ELSE 0 END) AS feedback_sum,
            SUM(CASE WHEN ${ENDED} AND ${at('c', DE_CASE.feedback)} IS NOT NULL THEN 1 ELSE 0 END) AS feedback_units,
            SUM(CASE WHEN ${at('c', DE_CASE.reworkDeclared)} = TRUE THEN 1 ELSE 0 END) AS rework_declared
          FROM u LEFT JOIN ${facts} c ON ${caseRow(window)}
          GROUP BY u.g`,
        ),
        rowsOf(
          db,
          sql`${ctes}
          SELECT u.g AS g, COUNT(DISTINCT b.unit_id) AS units, COUNT(*) AS spans
          FROM ${facts} b JOIN u ON u.unit_id = b.unit_id
          WHERE ${blockRow(DE_BLOCK_SPAN)}
          GROUP BY u.g`,
        ),
        rowsOf(
          db,
          sql`${ctes}
          SELECT u.g AS g, SUM(COALESCE(${at('b', DE_BLOCK.resumes)}, 0)) AS resumes,
            SUM(COALESCE(${at('b', DE_BLOCK.terminations)}, 0)) AS terminations
          FROM ${facts} b JOIN u ON u.unit_id = b.unit_id
          WHERE ${blockRow(DE_BLOCK_OPERATIONS)}
          GROUP BY u.g`,
        ),
      ])
      const blockedOf = new Map(blocked.map((row) => [text(row.g), row]))
      const operationsOf = new Map(operations.map((row) => [text(row.g), row]))
      const out = new Map<string, EmployeeCaseSums>()
      for (const row of cases) {
        const key = text(row.g)
        const block = blockedOf.get(key)
        const operation = operationsOf.get(key)
        out.set(key, {
          units: num(row.units),
          ended: num(row.ended),
          outcomes: {
            merged: num(row.merged),
            noChange: num(row.no_change),
            otherFinished: num(row.other_finished),
            failed: num(row.failed),
          },
          mergedEnded: num(row.merged_ended),
          blockedUnits: num(block?.units),
          blockedSpans: num(block?.spans),
          feedbackSum: num(row.feedback_sum),
          feedbackUnits: num(row.feedback_units),
          resumes: num(operation?.resumes),
          terminations: num(operation?.terminations),
          reworkDeclared: num(row.rework_declared),
        })
      }
      if (by === 'none' && !out.has('')) out.set('', EMPTY_SUMS)
      return out
    },

    async blockReasons(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const found = await rowsOf(
        db,
        sql`WITH ${unitsCte(db, scope, 'none')}
        SELECT ${at('b', DE_BLOCK.reason)} AS reason, COUNT(*) AS units
        FROM ${facts} b JOIN u ON u.unit_id = b.unit_id
        WHERE b.kind = 'de-block' AND ${at('b', DE_BLOCK.row)} = ${DE_BLOCK_CURRENT}
          AND ${at('b', DE_BLOCK.reason)} IS NOT NULL AND ${at('b', DE_BLOCK.reason)} <> ''
          AND ${windowConditions('b', window)}
        GROUP BY ${at('b', DE_BLOCK.reason)}`,
      )
      return found.map((row) => ({ reason: text(row.reason), units: num(row.units) }))
    },

    async blockedDurations(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const [row] = await rowsOf(
        db,
        sql`WITH ${unitsCte(db, scope, 'none')} ${quantilesSql(
          db,
          sql`SELECT '' AS g, ${at('b', DE_BLOCK.waitMs)} AS v
            FROM ${facts} b JOIN u ON u.unit_id = b.unit_id
            WHERE b.kind = 'de-block' AND ${at('b', DE_BLOCK.row)} = ${DE_BLOCK_SPAN}
              AND COALESCE(${at('b', DE_BLOCK.void)}, FALSE) = FALSE
              AND ${at('b', DE_BLOCK.closedAt)} IS NOT NULL AND ${windowConditions('b', window)}`,
        )}`,
      )
      return quantileOfRow(row)
    },

    async approvals(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const ctes = sql`WITH ${unitsCte(db, scope, 'none')}`
      const settled = sql`a.kind = 'de-approval' AND ${at('a', DE_APPROVAL.settledAt)} IS NOT NULL AND ${windowConditions('a', window)}`
      const [counts, waits] = await Promise.all([
        rowsOf(
          db,
          sql`${ctes}
          SELECT SUM(CASE WHEN ${ENDED} THEN 1 ELSE 0 END) AS ended_settled
          FROM ${facts} a JOIN u ON u.unit_id = a.unit_id WHERE ${settled}`,
        ),
        rowsOf(
          db,
          sql`${ctes} ${quantilesSql(
            db,
            sql`SELECT '' AS g, ${at('a', DE_APPROVAL.waitMs)} AS v
              FROM ${facts} a JOIN u ON u.unit_id = a.unit_id WHERE ${settled}`,
          )}`,
        ),
      ])
      return { endedSettled: num(counts[0]?.ended_settled), waits: quantileOfRow(waits[0]) }
    },

    async roundDurations(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const found = await rowsOf(
        db,
        sql`WITH ${unitsCte(db, scope, 'none')} ${quantilesSql(
          db,
          sql`SELECT ${at('r0', DE_ROUND.workItem)} AS g, ${at('r0', DE_ROUND.durationMs)} AS v
            FROM ${facts} r0 JOIN u ON u.unit_id = r0.unit_id
            WHERE r0.kind = 'de-round' AND ${at('r0', DE_ROUND.workItem)} IS NOT NULL
              AND ${windowConditions('r0', window)}`,
        )}`,
      )
      return new Map(found.map((row) => [text(row.g), quantileOfRow(row)]))
    },

    async roundsByItem(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const found = await rowsOf(
        db,
        sql`WITH ${unitsCte(db, scope, 'none')}
        SELECT e.k_stage AS stage,
          SUM(CASE WHEN e.k_cause = 'first' THEN e.n_runs ELSE 0 END) AS rounds,
          SUM(CASE WHEN e.k_cause = 'first' THEN 0 ELSE e.n_runs END) AS attempts
        FROM ${facts} e JOIN u ON u.unit_id = e.unit_id
        WHERE e.kind = 'execution' AND ${windowConditions('e', window)}
        GROUP BY e.k_stage`,
      )
      return new Map(
        found.map((row) => [
          text(row.stage),
          { rounds: num(row.rounds), attempts: num(row.attempts) },
        ]),
      )
    },

    async cycle(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const ctes = sql`WITH ${unitsCte(db, scope, 'none')}`
      const boundary = at('c', DE_CASE.boundaryAt)
      // Merged cases (they have ended); `split`: those whose first region's spine finished.
      const mergedCases = sql`FROM u JOIN ${facts} c ON ${caseRow(window)}
        WHERE ${merged} AND u.ended_at IS NOT NULL`
      const [counts, before, after, wait] = await Promise.all([
        rowsOf(
          db,
          sql`${ctes} SELECT COUNT(*) AS merged,
            SUM(CASE WHEN ${boundary} IS NOT NULL THEN 1 ELSE 0 END) AS split ${mergedCases}`,
        ),
        rowsOf(
          db,
          sql`${ctes} ${quantilesSql(
            db,
            sql`SELECT '' AS g, (CASE WHEN ${boundary} > u.started_at THEN ${boundary} - u.started_at ELSE 0 END) AS v
              ${mergedCases} AND ${boundary} IS NOT NULL`,
          )}`,
        ),
        rowsOf(
          db,
          sql`${ctes} ${quantilesSql(
            db,
            sql`SELECT '' AS g, (CASE WHEN u.ended_at > ${boundary} THEN u.ended_at - ${boundary} ELSE 0 END) AS v
              ${mergedCases} AND ${boundary} IS NOT NULL`,
          )}`,
        ),
        rowsOf(
          db,
          sql`${ctes} ${quantilesSql(db, sql`SELECT '' AS g, u.wait_ms AS v ${mergedCases}`)}`,
        ),
      ])
      return {
        merged: num(counts[0]?.merged),
        split: num(counts[0]?.split),
        beforeBoundary: quantileOfRow(before[0]),
        afterBoundary: quantileOfRow(after[0]),
        wait: quantileOfRow(wait[0]),
      }
    },
  }
}
