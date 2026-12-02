// RFC-633 §8.3 — the workgroup statistics in SQL: what `kinds/workgroup.ts` adds up unit by unit
// (`workgroupMetrics`, `roundRows`, `memberRows`, `actorSlices`, the budget, the assignment sources
// and the people's share of the work), over every projected unit of a scope, from the `wg-*` rows
// the assembler writes (`application/statistics/workgroupQueriesPort.ts`) and the generic rows of
// executions, gate rounds and call slices. Every fact row is read in the viewer's view (design
// §2.2 #7): the rows both views have alike, and the viewer's own (`windowConditions`).

import { PROCESS_UNATTRIBUTED_STAGE, type WorkgroupMode } from '@agent-workflow/shared'
import { sql, type SQL } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { EMPTY_QUANTILE, type QuantileAggregate } from '../../domain/process/measureAggregates'
import { LEADER_STAGE } from '../../domain/process/workgroupStages'
import type { StatisticsScope } from '../../application/statistics/ports'
import {
  WG_CAPPED,
  WG_MEMBER,
  WG_MEMBER_ROW_PREFIX,
  WG_ROOM,
  WG_ROOM_ROW,
  WG_ROSTER,
  WG_ROUND,
  WG_SOURCE,
  WG_SOURCE_ROW_PREFIX,
  WG_UNIT,
  WG_UNIT_ROW,
  factColumn,
  type WorkgroupActor,
  type WorkgroupMemberSums,
  type WorkgroupQueries,
  type WorkgroupRosterRead,
  type WorkgroupRoundSums,
  type WorkgroupStageOccurrence,
  type WorkgroupUnitSums,
} from '../../application/statistics/workgroupQueriesPort'
import {
  int,
  liveCallsCte,
  quantilesSql,
  scopeConditions,
  sliceSourceSql,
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
const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value)

const parseJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

/** A column of a fact row alias, by its `FactValues` property (`workgroupQueriesPort.ts`). */
const at = (alias: string, property: Parameters<typeof factColumn>[0]): SQL =>
  sql.raw(`${alias}.${factColumn(property)}`)

async function rowsOf(db: PersistenceDb, query: SQL): Promise<Record<string, unknown>[]> {
  return await statsRows(db, query)
}

const ENDED = sql`u.status IN ('succeeded', 'failed', 'canceled')`
/** A stage of platform work (`system:…`). */
const isSystem = (column: SQL): SQL => sql`SUBSTR(${column}, 1, 7) = 'system:'`

/**
 * `u`: the units of the scope, with the group they are summed in (`''`, or `type:capability`),
 * their rank newest first, and what the sums read of the unit row.
 */
function unitsCte(db: PersistenceDb, scope: StatisticsScope, by: 'none' | 'capability'): SQL {
  const t = tablesOf(db)
  const group = by === 'none' ? sql`''` : sql`(o.type || ':' || o.capability)`
  return sql`u AS MATERIALIZED (
    SELECT o.unit_id AS unit_id, ${group} AS g, o.status AS status, o.started_at AS started_at,
      o.token_sample AS token_sample, o.workgroup_mode AS mode,
      (o.tok_input + o.tok_cache_read + o.tok_cache_write + o.tok_output) AS tokens,
      ROW_NUMBER() OVER (ORDER BY o.started_at DESC, o.unit_id DESC) AS r
    FROM ${t.observationUnits} o WHERE ${scopeConditions(db, scope)}
  )`
}

const quantileOfRow = (row: Record<string, unknown> | undefined): QuantileAggregate => {
  const n = num(row?.n)
  if (row === undefined || n === 0) return EMPTY_QUANTILE
  return { n, p50: numOrNull(row.p50), p90: numOrNull(row.p90), sum: num(row.total) }
}

const EMPTY_SUMS: WorkgroupUnitSums = {
  units: 0,
  ended: 0,
  roundsSum: 0,
  roundsUnits: 0,
  capped: 0,
  assignments: 0,
  ledLeaderTokens: 0,
  ledTokens: 0,
  ledUnits: 0,
  protocolRetries: 0,
  hostRuns: 0,
  sources: { leader: 0, human: 0, self: 0 },
  humanMessages: 0,
  configChanges: 0,
  freeCollab: { units: 0, usedRuns: 0, limitSum: 0, limitUnits: 0 },
  clarify: { leader: 0, member: 0 },
  newestMode: null,
}

export function createWorkgroupQueries(db: PersistenceDb): WorkgroupQueries {
  const factsTable = () => tablesOf(db).observationUnitFacts

  return {
    async roster(scope): Promise<WorkgroupRosterRead> {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const ctes = sql`WITH ${unitsCte(db, scope, 'none')}`
      const memberRow = sql`f.kind = 'wg-roster' AND SUBSTR(f.row_key, 1, ${int(WG_MEMBER_ROW_PREFIX.length)}) = ${WG_MEMBER_ROW_PREFIX}`
      // Roster members before the stages the same unit's facts refer to, as the loader meets them.
      const [occurrences, leader] = await Promise.all([
        rowsOf(
          db,
          sql`${ctes}
          SELECT x.stage AS stage, x.r AS r, x.part AS part, x.pos AS pos, x.member_id AS member_id,
            x.member_type AS member_type, x.display_name AS display_name, x.extra AS extra
          FROM (
            SELECT y.stage AS stage, y.r AS r, y.part AS part, y.pos AS pos, y.member_id AS member_id,
              y.member_type AS member_type, y.display_name AS display_name, y.extra AS extra,
              ROW_NUMBER() OVER (PARTITION BY y.stage ORDER BY y.r, y.part, y.pos) AS pick
            FROM (
              SELECT ${at('f', WG_ROSTER.stage)} AS stage, u.r AS r, 0 AS part,
                ${at('f', WG_ROSTER.position)} AS pos, ${at('f', WG_ROSTER.memberId)} AS member_id,
                ${at('f', WG_ROSTER.memberType)} AS member_type,
                ${at('f', WG_ROSTER.displayName)} AS display_name, ${at('f', WG_ROSTER.extra)} AS extra
              FROM ${facts} f JOIN u ON u.unit_id = f.unit_id
              WHERE ${memberRow} AND ${windowConditions('f', window)}
              UNION ALL
              SELECT f.k_stage, u.r,
                (CASE f.kind WHEN 'execution' THEN 1 WHEN 'call-slice' THEN 2 WHEN 'gate-round' THEN 3
                  WHEN 'wrapper' THEN 4 ELSE 5 END),
                f.seq, NULL, NULL, NULL, NULL
              FROM ${facts} f JOIN u ON u.unit_id = f.unit_id
              WHERE f.kind IN ('execution', 'call-slice', 'gate-round', 'wrapper', 'invoked')
                AND f.k_stage IS NOT NULL AND ${windowConditions('f', window)}
            ) y
          ) x WHERE x.pick = 1`,
        ),
        rowsOf(
          db,
          sql`${ctes}
          SELECT ${at('f', WG_ROSTER.displayName)} AS name
          FROM ${facts} f JOIN u ON u.unit_id = f.unit_id
          WHERE ${memberRow} AND ${windowConditions('f', window)}
            AND ${at('f', WG_ROSTER.stage)} = ${LEADER_STAGE}
            AND ${at('f', WG_ROSTER.displayName)} IS NOT NULL
            AND ${at('f', WG_ROSTER.displayName)} <> ''
            AND ${at('f', WG_ROSTER.displayName)} <> ${LEADER_STAGE}
          ORDER BY u.r, ${at('f', WG_ROSTER.position)}
          LIMIT 1`,
        ),
      ])
      return {
        occurrences: occurrences.map((row): WorkgroupStageOccurrence => {
          const extra = parseJson(row.extra) as {
            readonly agentName?: unknown
            readonly roleNote?: unknown
          } | null
          const memberType = textOrNull(row.member_type)
          return {
            stage: text(row.stage),
            unitRank: num(row.r),
            part: num(row.part),
            position: num(row.pos),
            memberId: textOrNull(row.member_id),
            memberType: memberType === 'agent' || memberType === 'human' ? memberType : null,
            displayName: textOrNull(row.display_name),
            agentName: typeof extra?.agentName === 'string' ? extra.agentName : null,
            roleNote: typeof extra?.roleNote === 'string' ? extra.roleNote : null,
          }
        }),
        leaderName: leader[0] === undefined ? null : textOrNull(leader[0].name),
      }
    },

    async unitSums(scope, by) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const ctes = sql`WITH ${unitsCte(db, scope, by)}`
      const unitRow = sql`w.unit_id = u.unit_id AND w.kind = 'wg-round' AND w.row_key = ${WG_UNIT_ROW} AND ${windowConditions('w', window)}`
      const roomRow = sql`c.unit_id = u.unit_id AND c.kind = 'wg-roster' AND c.row_key = ${WG_ROOM_ROW} AND ${windowConditions('c', window)}`
      const freeCollab = sql`${ENDED} AND u.mode = 'free_collab'`
      const led = sql`u.mode = 'leader_worker'`
      const [units, executions, sources, clarify, modes] = await Promise.all([
        rowsOf(
          db,
          sql`${ctes}
          SELECT u.g AS g, COUNT(*) AS units,
            SUM(CASE WHEN ${ENDED} THEN 1 ELSE 0 END) AS ended,
            SUM(CASE WHEN ${ENDED} AND ${at('w', WG_UNIT.rounds)} IS NOT NULL THEN ${at('w', WG_UNIT.rounds)} ELSE 0 END) AS rounds_sum,
            SUM(CASE WHEN ${ENDED} AND ${at('w', WG_UNIT.rounds)} IS NOT NULL THEN 1 ELSE 0 END) AS rounds_units,
            SUM(CASE WHEN ${ENDED} AND ${at('w', WG_UNIT.capped)} = ${WG_CAPPED} THEN 1 ELSE 0 END) AS capped,
            SUM(CASE WHEN ${ENDED} THEN COALESCE(${at('w', WG_UNIT.assignments)}, 0) ELSE 0 END) AS assignments,
            SUM(CASE WHEN u.token_sample = TRUE AND ${led} THEN COALESCE(${at('w', WG_UNIT.leaderTokens)}, 0) ELSE 0 END) AS led_leader_tokens,
            SUM(CASE WHEN u.token_sample = TRUE AND ${led} THEN u.tokens ELSE 0 END) AS led_tokens,
            SUM(CASE WHEN ${led} THEN 1 ELSE 0 END) AS led_units,
            SUM(COALESCE(${at('w', WG_UNIT.protocolRetries)}, 0)) AS protocol_retries,
            SUM(CASE WHEN ${ENDED} THEN COALESCE(${at('c', WG_ROOM.humanMessages)}, 0) ELSE 0 END) AS messages,
            SUM(CASE WHEN ${ENDED} THEN COALESCE(${at('c', WG_ROOM.configChanges)}, 0) ELSE 0 END) AS config_changes,
            SUM(CASE WHEN ${freeCollab} THEN 1 ELSE 0 END) AS free_units,
            SUM(CASE WHEN ${freeCollab} AND ${at('c', WG_ROOM.maxRounds)} IS NOT NULL THEN ${at('c', WG_ROOM.maxRounds)} ELSE 0 END) AS limit_sum,
            SUM(CASE WHEN ${freeCollab} AND ${at('c', WG_ROOM.maxRounds)} IS NOT NULL THEN 1 ELSE 0 END) AS limit_units
          FROM u
            LEFT JOIN ${facts} w ON ${unitRow}
            LEFT JOIN ${facts} c ON ${roomRow}
          GROUP BY u.g`,
        ),
        // Every run of the group itself, platform work aside; and the member runs a free
        // collaboration used against its limit (not the leader's, not automatic retries).
        rowsOf(
          db,
          sql`${ctes}
          SELECT u.g AS g,
            SUM(CASE WHEN ${isSystem(sql`e.k_stage`)} THEN 0 ELSE e.n_runs END) AS host_runs,
            SUM(CASE WHEN ${freeCollab} AND e.k_stage <> ${LEADER_STAGE} AND NOT ${isSystem(sql`e.k_stage`)}
              AND e.k_cause <> 'auto-retry' THEN e.n_runs ELSE 0 END) AS free_used
          FROM ${facts} e JOIN u ON u.unit_id = e.unit_id
          WHERE e.kind = 'execution' AND ${windowConditions('e', window)}
          GROUP BY u.g`,
        ),
        rowsOf(
          db,
          sql`${ctes}
          SELECT u.g AS g, ${at('s', WG_SOURCE.source)} AS source,
            SUM(${at('s', WG_SOURCE.assignments)}) AS assignments
          FROM ${facts} s JOIN u ON u.unit_id = s.unit_id
          WHERE s.kind = 'wg-round'
            AND SUBSTR(s.row_key, 1, ${int(WG_SOURCE_ROW_PREFIX.length)}) = ${WG_SOURCE_ROW_PREFIX}
            AND ${ENDED} AND ${windowConditions('s', window)}
          GROUP BY u.g, ${at('s', WG_SOURCE.source)}`,
        ),
        rowsOf(
          db,
          sql`${ctes}
          SELECT u.g AS g,
            SUM(CASE WHEN ${at('m', WG_MEMBER.stage)} = ${LEADER_STAGE} THEN ${at('m', WG_MEMBER.clarifyRounds)} ELSE 0 END) AS leader,
            SUM(CASE WHEN ${at('m', WG_MEMBER.stage)} = ${LEADER_STAGE} THEN 0 ELSE ${at('m', WG_MEMBER.clarifyRounds)} END) AS member
          FROM ${facts} m JOIN u ON u.unit_id = m.unit_id
          WHERE m.kind = 'wg-member' AND ${ENDED} AND ${windowConditions('m', window)}
          GROUP BY u.g`,
        ),
        // The mode of the newest unit that has one (`workgroupSummary`: rows are newest first).
        rowsOf(
          db,
          sql`${ctes}
          SELECT x.g AS g, x.mode AS mode FROM (
            SELECT u.g AS g, u.mode AS mode,
              ROW_NUMBER() OVER (PARTITION BY u.g ORDER BY u.started_at DESC, u.unit_id DESC) AS pick
            FROM u WHERE u.mode IS NOT NULL
          ) x WHERE x.pick = 1`,
        ),
      ])
      const byGroup = (list: readonly Record<string, unknown>[]) =>
        new Map(list.map((row) => [text(row.g), row]))
      const executionsOf = byGroup(executions)
      const clarifyOf = byGroup(clarify)
      const modeOf = byGroup(modes)
      const sourcesOf = new Map<string, { leader: number; human: number; self: number }>()
      for (const row of sources) {
        const entry = sourcesOf.get(text(row.g)) ?? { leader: 0, human: 0, self: 0 }
        const source = text(row.source)
        if (source === 'leader' || source === 'human' || source === 'self')
          entry[source] += num(row.assignments)
        sourcesOf.set(text(row.g), entry)
      }
      const out = new Map<string, WorkgroupUnitSums>()
      for (const row of units) {
        const key = text(row.g)
        const execution = executionsOf.get(key)
        const asked = clarifyOf.get(key)
        const mode = textOrNull(modeOf.get(key)?.mode)
        out.set(key, {
          units: num(row.units),
          ended: num(row.ended),
          roundsSum: num(row.rounds_sum),
          roundsUnits: num(row.rounds_units),
          capped: num(row.capped),
          assignments: num(row.assignments),
          ledLeaderTokens: num(row.led_leader_tokens),
          ledTokens: num(row.led_tokens),
          ledUnits: num(row.led_units),
          protocolRetries: num(row.protocol_retries),
          hostRuns: num(execution?.host_runs),
          sources: sourcesOf.get(key) ?? { leader: 0, human: 0, self: 0 },
          humanMessages: num(row.messages),
          configChanges: num(row.config_changes),
          freeCollab: {
            units: num(row.free_units),
            usedRuns: num(execution?.free_used),
            limitSum: num(row.limit_sum),
            limitUnits: num(row.limit_units),
          },
          clarify: { leader: num(asked?.leader), member: num(asked?.member) },
          newestMode: mode === null ? null : (mode as WorkgroupMode),
        })
      }
      if (by === 'none' && !out.has('')) out.set('', EMPTY_SUMS)
      return out
    },

    async rounds(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const ctes = sql`WITH ${unitsCte(db, scope, 'none')}`
      // Ended units of leader dispatch that ran rounds (`roundRows`).
      const eligible = sql`${ENDED} AND u.mode = 'leader_worker' AND ${at('w', WG_UNIT.rounds)} > 0`
      const unitRow = sql`w.unit_id = u.unit_id AND w.kind = 'wg-round' AND w.row_key = ${WG_UNIT_ROW} AND ${windowConditions('w', window)}`
      const span = sql`(CASE WHEN ${at('rr', WG_ROUND.finishedAt)} > ${at('rr', WG_ROUND.startedAt)}
        THEN ${at('rr', WG_ROUND.finishedAt)} - ${at('rr', WG_ROUND.startedAt)} ELSE 0 END)`
      const timed = sql`${at('rr', WG_ROUND.startedAt)} IS NOT NULL AND ${at('rr', WG_ROUND.finishedAt)} IS NOT NULL`
      const [distribution, rounds] = await Promise.all([
        rowsOf(
          db,
          sql`${ctes}
          SELECT ${at('w', WG_UNIT.rounds)} AS rounds, COUNT(*) AS units
          FROM u JOIN ${facts} w ON ${unitRow}
          WHERE ${eligible}
          GROUP BY ${at('w', WG_UNIT.rounds)}`,
        ),
        rowsOf(
          db,
          sql`${ctes}
          SELECT rr.k_round AS round,
            SUM(COALESCE(${at('rr', WG_ROUND.assignments)}, 0)) AS assignments,
            SUM(COALESCE(${at('rr', WG_ROUND.tokens)}, 0)) AS tokens,
            SUM(COALESCE(${at('rr', WG_ROUND.leaderTokens)}, 0)) AS leader_tokens,
            SUM(CASE WHEN ${timed} THEN ${span} ELSE 0 END) AS duration_sum,
            SUM(CASE WHEN ${timed} THEN 1 ELSE 0 END) AS duration_units
          FROM u JOIN ${facts} w ON ${unitRow}
            JOIN ${facts} rr ON rr.unit_id = u.unit_id AND rr.kind = 'wg-round'
              AND rr.k_round IS NOT NULL AND ${windowConditions('rr', window)}
          WHERE ${eligible} AND rr.k_round >= 1 AND rr.k_round <= ${at('w', WG_UNIT.rounds)}
          GROUP BY rr.k_round`,
        ),
      ])
      return {
        unitsByRounds: new Map(distribution.map((row) => [num(row.rounds), num(row.units)])),
        rounds: new Map(
          rounds.map((row): [number, WorkgroupRoundSums] => [
            num(row.round),
            {
              round: num(row.round),
              assignments: num(row.assignments),
              tokens: num(row.tokens),
              leaderTokens: num(row.leader_tokens),
              durationSum: num(row.duration_sum),
              durationUnits: num(row.duration_units),
            },
          ]),
        ),
      }
    },

    async members(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const present = sql`${at('m', WG_MEMBER.rosterPosition)} IS NOT NULL`
      const found = await rowsOf(
        db,
        sql`WITH ${unitsCte(db, scope, 'none')}
        SELECT ${at('m', WG_MEMBER.stage)} AS stage,
          SUM(CASE WHEN ${present} THEN 1 ELSE 0 END) AS present,
          SUM(CASE WHEN ${present} THEN COALESCE(${at('m', WG_MEMBER.assignments)}, 0) ELSE 0 END) AS assignments,
          SUM(CASE WHEN ${present} THEN COALESCE(${at('m', WG_MEMBER.clarifyRounds)}, 0) ELSE 0 END) AS clarify,
          SUM(COALESCE(${at('m', WG_MEMBER.protocolRetries)}, 0)) AS protocol
        FROM ${facts} m JOIN u ON u.unit_id = m.unit_id
        WHERE m.kind = 'wg-member' AND ${windowConditions('m', window)}
        GROUP BY ${at('m', WG_MEMBER.stage)}`,
      )
      return new Map(
        found.map((row): [string, WorkgroupMemberSums] => [
          text(row.stage),
          {
            present: num(row.present),
            assignments: num(row.assignments),
            clarifyRounds: num(row.clarify),
            protocolRetries: num(row.protocol),
          },
        ]),
      )
    },

    async deliveries(scope) {
      const facts = factsTable()
      const window = sliceWindowOf(scope)
      const ctes = sql`WITH ${unitsCte(db, scope, 'none')}`
      const rounds = (group: SQL) => sql`SELECT ${group} AS g, g0.n_wait_ms AS v
        FROM ${facts} g0 JOIN u ON u.unit_id = g0.unit_id
        WHERE g0.kind = 'gate-round' AND g0.k_gate_kind = 'delivery' AND ${windowConditions('g0', window)}
          AND COALESCE(g0.b_inherited, FALSE) = FALSE AND COALESCE(g0.b_void, FALSE) = FALSE
          AND g0.b_closed = TRUE`
      const [all, byStage] = await Promise.all([
        rowsOf(db, sql`${ctes} ${quantilesSql(db, rounds(sql`''`))}`),
        rowsOf(db, sql`${ctes} ${quantilesSql(db, rounds(sql`g0.k_stage`))}`),
      ])
      return {
        all: quantileOfRow(all[0]),
        byStage: new Map(byStage.map((row) => [text(row.g), quantileOfRow(row)])),
      }
    },

    async actors(scope, asOf) {
      const window = sliceWindowOf(scope)
      const found = await rowsOf(
        db,
        sql`WITH ${unitsCte(db, scope, 'none')}, ${liveCallsCte(db, asOf, window)}, cs AS (${sliceSourceSql(db, 'call', asOf, window)})
        SELECT x.actor AS actor, SUM(x.tokens) AS tokens, SUM(x.cost) AS cost FROM (
          SELECT (CASE WHEN s.k_cause = 'system' OR ${isSystem(sql`s.k_stage`)} THEN 'system'
              WHEN s.k_stage = ${LEADER_STAGE} THEN 'leader'
              WHEN s.k_stage = ${PROCESS_UNATTRIBUTED_STAGE} THEN 'unattributed'
              ELSE 'member' END) AS actor,
            s.n_tokens AS tokens, s.n_cost_nano AS cost
          FROM cs s
        ) x GROUP BY x.actor`,
      )
      const out = new Map<WorkgroupActor, { tokens: number; costNano: number }>()
      for (const row of found) {
        const actor = text(row.actor)
        if (
          actor === 'leader' ||
          actor === 'member' ||
          actor === 'system' ||
          actor === 'unattributed'
        ) {
          out.set(actor, { tokens: num(row.tokens), costNano: num(row.cost) })
        }
      }
      return out
    },
  }
}
