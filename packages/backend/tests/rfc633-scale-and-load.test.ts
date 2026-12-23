// RFC-633 T19 / design §14 #12 / proposal §6, AC-3, AC-4, AC-11 — scale, sustained-load,
// backfill throughput, write-latency interference (under 5-view live refresh AND during active
// backfill), real-pipeline live-update per-hop latency, SQLite event-loop lag, restart/review
// stability, PostgreSQL WAL/dead-tuple/autovacuum metrics, projection volume, and invoked-task
// usage measurement across SQLite and PostgreSQL.
//
// Two scales, one harness:
// - Default CI run (`AW_PERF_STRICT !== '1'`): smoke scale (1,000 projection-only units over 365d
//   + 120 raw-fact units for backfill & sustained live updates), exercising every production path
//   (including T11 SQLite read Workers `page` & `jobs`, `observation-hint-merger`,
//   `observation-projection`, `observation-version-poller`, and `observation.jobs`) within seconds.
// - Full acceptance / calibration run (`AW_PERF_STRICT=1`, optional `AW_RFC633_SCALE_UNITS` /
//   `AW_RFC633_BACKFILL_UNITS` overrides):
//     * SQLite target: 520,000 projected units (10,000/week × 52w) + 10,000 raw-fact backfill sample
//     * PostgreSQL target: 5,200,000 projected units (100,000/week × 52w) + 50,000 raw-fact sample
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import {
  ObservationLiveQuerySchema,
  ObservationSummaryQuerySchema,
  ObservationUnitsQuerySchema,
  type ObservationJob,
  type ObservationSummary,
  type ObservationWsMessage,
} from '@agent-workflow/shared'
import { STATISTICS_READ_WORKER_ENTRY } from '@/bootstrap/statisticsReadWorkerPath'
import { composeRunObservation } from '@/modules/run-observability/composition/runObservation'
import { buildStatisticsReadPorts } from '@/modules/run-observability/infrastructure/statistics/readWorker/readPorts'
import { createProjectionStore } from '@/modules/run-observability/infrastructure/projection/projectionStore'
import {
  PROJECTION_BUDGETS,
  PROJECTION_STATE_KEYS,
  createFrameHub,
  createProjectionJobs,
} from '@/modules/run-observability/application/projection/jobs'
import { createProjector } from '@/modules/run-observability/application/projection/projector'
import {
  createHintMerger,
  createMarkCommands,
} from '@/modules/run-observability/application/projection/marks'
import { workflowAssembler } from '@/modules/run-observability/application/projection/workflowAssembly'
import { workgroupAssembler } from '@/modules/run-observability/application/projection/workgroupAssembly'
import { employeeAssembler } from '@/modules/run-observability/application/projection/employeeAssembly'
import { rawExec, rawRows } from '@/platform/persistence/queryHelpers'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { createTestDb } from './helpers/testDatabase'
import {
  DAY,
  HOUR,
  MINUTE,
  observationFactsOf,
  observer,
  seedCalls,
  seedRun,
  seedTask,
  seedUsers,
  seedWorkflow,
  workflowDefinitionJson,
} from './helpers/observationSeed'
import { observationSourcesOf } from './helpers/statisticsProjection'
import { seedCompleteStatisticsCoverage } from './helpers/statisticsCoverage'

const STRICT = process.env.AW_PERF_STRICT === '1'
const TEST_TIMEOUT_MS = STRICT ? 1_800_000 : 120_000
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0)
const YEAR_MS = 365 * DAY
const ADMIN_ID = 't19-admin'
const OWNERS = Array.from({ length: 10 }, (_, i) => `t19-owner-${i}`)
const WORKFLOW_IDS = Array.from({ length: 8 }, (_, i) => `wf-t19-${i}`)
const PERF_FLOW = workflowDefinitionJson([
  { id: 'plan', kind: 'agent-single', title: 'Plan', agentId: 'agent-plan' },
  { id: 'code', kind: 'agent-single', title: 'Code', agentId: 'agent-code' },
  { id: 'review', kind: 'review', title: 'Review' },
])

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]!
}

async function medianMs(runs: number, fn: () => Promise<unknown>): Promise<number> {
  const samples: number[] = []
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now()
    await fn()
    samples.push(performance.now() - start)
  }
  return percentile(samples, 50)
}

/** Measures the maximum event-loop stall (macrotask scheduling gap) while `fn` runs. */
async function measureEventLoopMaxGapMs<T>(fn: () => Promise<T>): Promise<{
  readonly result: T
  readonly maxGapMs: number
}> {
  let maxGapMs = 0
  let last = performance.now()
  let active = true
  const tick = () => {
    const now = performance.now()
    const gap = Math.max(0, now - last - 5)
    if (gap > maxGapMs) maxGapMs = gap
    last = now
    if (active) setTimeout(tick, 5)
  }
  const timer = setTimeout(tick, 5)
  try {
    const result = await fn()
    return { result, maxGapMs }
  } finally {
    active = false
    clearTimeout(timer)
  }
}

/**
 * Bulk-populates the projection tables directly via SQL (`generate_series` on PostgreSQL,
 * recursive CTE on SQLite) with representative multi-kind fact rows (`call-slice`, `model-slice`,
 * `execution`, `gate-round` / `unit-wait` / `stage-wait` for 20% of units, `invoked` for 1%, and
 * `observation_unit_viewers`).
 */
async function seedProjectionBulk(db: PersistenceDb, count: number, pg: boolean): Promise<number> {
  const started = performance.now()
  const bFalse = pg ? sql.raw('false') : sql.raw('0')
  const bTrue = pg ? sql.raw('true') : sql.raw('1')
  const chunkSize = pg ? 250_000 : 100_000
  const startOrigin = NOW - YEAR_MS

  const defCatalog = JSON.stringify({
    definition: JSON.parse(PERF_FLOW),
    stages: [
      {
        key: 'plan',
        kind: 'agent-single',
        label: 'Plan',
        order: 0,
        parentKey: null,
        removed: false,
      },
      {
        key: 'code',
        kind: 'agent-single',
        label: 'Code',
        order: 1,
        parentKey: null,
        removed: false,
      },
      { key: 'review', kind: 'review', label: 'Review', order: 2, parentKey: null, removed: false },
    ],
  })
  for (const wfId of WORKFLOW_IDS) {
    await rawExec(
      db,
      sql`
        INSERT INTO observation_definitions (subject_kind, subject_id, revision, catalog_json, updated_at)
        VALUES ('workflow', ${wfId}, 1, ${defCatalog}, ${NOW})
        ON CONFLICT (subject_kind, subject_id, revision) DO NOTHING
      `,
    )
  }

  for (let base = 0; base < count; base += chunkSize) {
    const end = Math.min(count, base + chunkSize)
    const seqCte = pg
      ? sql`WITH seq(n) AS (SELECT generate_series(${base + 1}, ${end}))`
      : sql`WITH RECURSIVE seq(n) AS (SELECT ${base + 1} UNION ALL SELECT n + 1 FROM seq WHERE n < ${end})`
    const idExpr = pg ? sql.raw(`'proj-' || n::text`) : sql.raw(`'proj-' || CAST(n AS TEXT)`)
    const capExpr = pg
      ? sql.raw(`'wf-t19-' || (n % 8)::text`)
      : sql.raw(`'wf-t19-' || CAST(n % 8 AS TEXT)`)
    const ownerExpr = pg
      ? sql.raw(`'t19-owner-' || (n % 10)::text`)
      : sql.raw(`'t19-owner-' || CAST(n % 10 AS TEXT)`)
    const startedExpr = pg
      ? sql.raw(
          `(${startOrigin}::bigint + ((n::bigint * ${YEAR_MS - 4 * HOUR}::bigint) / ${count}::bigint))`,
        )
      : sql.raw(`(${startOrigin} + ((n * ${YEAR_MS - 4 * HOUR}) / ${count}))`)
    const endedExpr = pg
      ? sql.raw(
          `CASE WHEN n % 200 = 0 OR n % 100 = 7 THEN NULL ELSE (${startOrigin}::bigint + ((n::bigint * ${YEAR_MS - 4 * HOUR}::bigint) / ${count}::bigint) + ${HOUR}::bigint) END`,
        )
      : sql.raw(
          `CASE WHEN n % 200 = 0 OR n % 100 = 7 THEN NULL ELSE (${startOrigin} + ((n * ${YEAR_MS - 4 * HOUR}) / ${count}) + ${HOUR}) END`,
        )
    const statusExpr = sql.raw(
      `CASE WHEN n % 200 = 0 THEN 'active' WHEN n % 50 = 0 THEN 'failed' WHEN n % 100 = 7 THEN 'interrupted' ELSE 'succeeded' END`,
    )

    await rawExec(
      db,
      sql`
        ${seqCte}
        INSERT INTO observation_units (
          unit_id, row_state, unit_kind, type, subject_id, subject_revision,
          capability, name, name_folded, origin, owner_user_id, status, outcome,
          terminal_at, started_at, ended_at, limit_canceled, waiting,
          lead_ms, auto_ms, wait_ms, other_ms, auto_record_ms,
          has_usage_record, token_sample,
          calls, calls_ended, calls_failed, calls_incomplete, calls_unpriced,
          tok_input, tok_cache_read, tok_cache_write, tok_output, cost_nano,
          runs, ended_runs, failed_runs, interrupted_runs, retry_runs,
          active_ms, manual_retries, failed_wrappers, runs_without_cause,
          recoveries, intervention_ops, repair_ops, own_gate_rounds, interventions,
          first_pass, dirty_seq, projected_seq, last_projected_at, final_at,
          has_archived_hosts, failures, updated_at
        )
        SELECT
          ${idExpr}, 'projected', 'task', 'workflow', ${capExpr}, 1,
          ${capExpr}, ${idExpr}, ${idExpr}, 'manual', ${ownerExpr}, ${statusExpr},
          CASE WHEN n % 200 = 0 THEN NULL ELSE 'done' END,
          ${endedExpr}, ${startedExpr}, ${endedExpr}, ${bFalse}, ${bFalse},
          CASE WHEN n % 200 = 0 THEN NULL ELSE ${HOUR} END,
          CASE WHEN n % 200 = 0 THEN NULL ELSE ${35 * MINUTE} END,
          CASE WHEN n % 200 = 0 THEN NULL ELSE CASE WHEN n % 5 = 0 THEN ${15 * MINUTE} ELSE 0 END END,
          CASE WHEN n % 200 = 0 THEN NULL ELSE CASE WHEN n % 5 = 0 THEN ${10 * MINUTE} ELSE ${25 * MINUTE} END END,
          ${35 * MINUTE},
          ${bTrue}, ${bTrue},
          2, 2, CASE WHEN n % 50 = 0 THEN 1 ELSE 0 END, 0, 0,
          1200 + (n % 500), 3000, 100, 300 + (n % 100), 5000 + (n % 2000),
          2, 2, CASE WHEN n % 50 = 0 THEN 1 ELSE 0 END, 0, 0,
          ${35 * MINUTE}, 0, 0, 0,
          0, 0, 0, CASE WHEN n % 5 = 0 THEN 1 ELSE 0 END, CASE WHEN n % 5 = 0 THEN 1 ELSE 0 END,
          CASE WHEN n % 200 = 0 THEN NULL WHEN n % 5 = 0 THEN ${bFalse} ELSE ${bTrue} END,
          1, 1, ${NOW}, ${endedExpr},
          ${bFalse}, 0, ${NOW}
        FROM seq
      `,
    )

    // `call-slice` per unit.
    await rawExec(
      db,
      sql`
        ${seqCte}
        INSERT INTO observation_unit_facts (
          unit_id, kind, row_key, seq, started_at, type, capability, unit_status,
          k_stage, k_cause, k_agent, k_agent_name, k_runtime, k_variant,
          n_calls, n_ended, n_failed, n_incomplete, n_unpriced, n_duration_ms,
          n_tok_input, n_tok_cache_read, n_tok_cache_write, n_tok_output, n_tokens, n_cost_nano
        )
        SELECT
          ${idExpr}, 'call-slice', 'code', 0, ${startedExpr}, 'workflow', ${capExpr}, ${statusExpr},
          'code', 'first', 'agent-code', 'Code Agent', 'rt-1', '',
          2, 2, CASE WHEN n % 50 = 0 THEN 1 ELSE 0 END, 0, 0, ${20 * MINUTE},
          1200 + (n % 500), 3000, 100, 300 + (n % 100), 4600 + (n % 600), 5000 + (n % 2000)
        FROM seq
      `,
    )

    // `model-slice` per unit (exercises model breakdowns & model candidate keys).
    await rawExec(
      db,
      sql`
        ${seqCte}
        INSERT INTO observation_unit_facts (
          unit_id, kind, row_key, seq, started_at, type, capability, unit_status,
          k_stage, k_cause, k_agent, k_runtime, k_runtime_name, k_protocol, k_model, k_variant,
          n_calls, n_ended, n_failed, n_unpriced, n_duration_ms,
          n_tok_input, n_tok_cache_read, n_tok_cache_write, n_tok_output, n_tokens, n_cost_nano
        )
        SELECT
          ${idExpr}, 'model-slice', 'code:sonnet', 0, ${startedExpr}, 'workflow', ${capExpr}, ${statusExpr},
          'code', 'first', 'agent-code', 'rt-1', 'Runtime 1', 'anthropic', 'sonnet', '',
          2, 2, CASE WHEN n % 50 = 0 THEN 1 ELSE 0 END, 0, ${20 * MINUTE},
          1200 + (n % 500), 3000, 100, 300 + (n % 100), 4600 + (n % 600), 5000 + (n % 2000)
        FROM seq
      `,
    )

    // `execution` per unit (exercises stage executions & run totals).
    await rawExec(
      db,
      sql`
        ${seqCte}
        INSERT INTO observation_unit_facts (
          unit_id, kind, row_key, seq, started_at, type, capability, unit_status,
          k_stage, k_cause, k_variant,
          n_runs, n_ended_runs, n_failed_runs, n_interrupted_runs, n_active_ms
        )
        SELECT
          ${idExpr}, 'execution', 'code:first', 0, ${startedExpr}, 'workflow', ${capExpr}, ${statusExpr},
          'code', 'first', '',
          2, 2, CASE WHEN n % 50 = 0 THEN 1 ELSE 0 END, 0, ${35 * MINUTE}
        FROM seq
      `,
    )

    // 20% of units carry closed `gate-round` + `unit-wait` + `stage-wait` facts.
    await rawExec(
      db,
      sql`
        ${seqCte}
        INSERT INTO observation_unit_facts (
          unit_id, kind, row_key, seq, started_at, type, capability, unit_status,
          k_stage, k_related, k_gate_kind, k_instance, k_outcome, k_user, k_variant,
          n_ordinal, b_void, b_inherited, b_closed, b_mindmap, b_decided, b_rejected,
          b_first_review, b_first_approved, n_wait_ms, t_start, t_end
        )
        SELECT
          ${idExpr}, 'gate-round', 'review:1', 0, ${startedExpr}, 'workflow', ${capExpr}, ${statusExpr},
          'review', 'code', 'review', 'review:1', 'approved', ${ownerExpr}, '',
          1, ${bFalse}, ${bFalse}, ${bTrue}, ${bFalse}, ${bTrue}, ${bFalse},
          ${bTrue}, ${bTrue}, ${15 * MINUTE}, ${startedExpr} + ${20 * MINUTE}, ${startedExpr} + ${35 * MINUTE}
        FROM seq
        WHERE n % 5 = 0 AND n % 200 <> 0
      `,
    )
    await rawExec(
      db,
      sql`
        ${seqCte}
        INSERT INTO observation_unit_facts (
          unit_id, kind, row_key, seq, started_at, type, capability, unit_status,
          k_gate_kind, k_variant, n_wait_ms
        )
        SELECT
          ${idExpr}, 'unit-wait', 'review', 0, ${startedExpr}, 'workflow', ${capExpr}, ${statusExpr},
          'review', '', ${15 * MINUTE}
        FROM seq
        WHERE n % 5 = 0 AND n % 200 <> 0
      `,
    )
    await rawExec(
      db,
      sql`
        ${seqCte}
        INSERT INTO observation_unit_facts (
          unit_id, kind, row_key, seq, started_at, type, capability, unit_status,
          k_stage, k_variant, n_rounds, n_wait_ms
        )
        SELECT
          ${idExpr}, 'stage-wait', 'review', 0, ${startedExpr}, 'workflow', ${capExpr}, ${statusExpr},
          'review', '', 1, ${15 * MINUTE}
        FROM seq
        WHERE n % 5 = 0 AND n % 200 <> 0
      `,
    )

    await rawExec(
      db,
      sql`
        ${seqCte}
        INSERT INTO observation_unit_viewers (unit_id, user_id, role)
        SELECT ${idExpr}, ${ownerExpr}, 'owner'
        FROM seq
      `,
    )

    // 1% of units invoke a child task (`invoked` rows for invoked-usage measurement).
    await rawExec(
      db,
      sql`
        ${seqCte}
        INSERT INTO observation_unit_facts (
          unit_id, kind, row_key, seq, started_at, type, capability, unit_status,
          k_stage, k_ref, k_variant
        )
        SELECT
          ${idExpr}, 'invoked', 'child-' || ${idExpr}, 0, ${startedExpr}, 'workflow', ${capExpr}, ${statusExpr},
          'code', ${idExpr}, ''
        FROM seq
        WHERE n % 100 = 0
      `,
    )
  }

  await seedCompleteStatisticsCoverage(db, NOW)
  if (pg) {
    await rawExec(
      db,
      sql`ANALYZE observation_units, observation_unit_facts, observation_unit_viewers, observation_definitions`,
    )
  }
  return performance.now() - started
}

interface StorageMetrics {
  readonly projectionBytes: number
  readonly deadTuples: number | null
  readonly liveTuples: number | null
  readonly autovacuumCount: number | null
  readonly walLsn: string | null
}

async function readStorageMetrics(db: PersistenceDb, pg: boolean): Promise<StorageMetrics> {
  if (pg) {
    const [sizeRows, statRows, lsnRows] = await Promise.all([
      rawRows<{ total_bytes: string | number }>(
        db,
        sql`
          SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::bigint AS total_bytes
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema()
            AND c.relname LIKE 'observation_%'
        `,
      ),
      rawRows<{
        dead: string | number
        live: string | number
        autovac: string | number
      }>(
        db,
        sql`
          SELECT COALESCE(SUM(n_dead_tup), 0)::bigint AS dead,
            COALESCE(SUM(n_live_tup), 0)::bigint AS live,
            COALESCE(SUM(autovacuum_count), 0)::bigint AS autovac
          FROM pg_stat_user_tables
          WHERE schemaname = current_schema()
            AND relname LIKE 'observation_%'
        `,
      ),
      rawRows<{ lsn: string }>(db, sql`SELECT pg_current_wal_lsn()::text AS lsn`),
    ])
    return {
      projectionBytes: Number(sizeRows[0]?.total_bytes ?? 0),
      deadTuples: Number(statRows[0]?.dead ?? 0),
      liveTuples: Number(statRows[0]?.live ?? 0),
      autovacuumCount: Number(statRows[0]?.autovac ?? 0),
      walLsn: lsnRows[0]?.lsn ?? null,
    }
  }
  const pageCount = await rawRows<{ page_count: number }>(db, sql`PRAGMA page_count`)
  const pageSize = await rawRows<{ page_size: number }>(db, sql`PRAGMA page_size`)
  return {
    projectionBytes: Number(pageCount[0]?.page_count ?? 0) * Number(pageSize[0]?.page_size ?? 4096),
    deadTuples: null,
    liveTuples: null,
    autovacuumCount: null,
    walLsn: null,
  }
}

async function walDiffBytes(
  db: PersistenceDb,
  pg: boolean,
  beforeLsn: string | null,
  afterLsn: string | null,
): Promise<number | null> {
  if (!pg || beforeLsn === null || afterLsn === null) return null
  const rows = await rawRows<{ diff: string | number }>(
    db,
    sql`SELECT pg_wal_lsn_diff(${afterLsn}::pg_lsn, ${beforeLsn}::pg_lsn)::bigint AS diff`,
  )
  return Number(rows[0]?.diff ?? 0)
}

describeEachProvider('RFC-633 T19 scale, sustained-load and calibration', (harness) => {
  test(
    'full-year projection reads, custom job (T11 jobs worker), real-pipeline live hops, write-latency ratios (active & backfill), backfill rate and restart stability',
    async () => {
      const pg = harness.capabilities.isolation === 'read-committed'
      // On SQLite, use a real WAL temp-file DB so reads run through the production T11 read Worker
      // pair (`page` & `jobs`), leaving the main event loop free while reading 520k-unit projections.
      const tempDir = pg ? null : mkdtempSync(join(tmpdir(), 'aw-rfc633-t19-'))
      const sqlitePath = tempDir === null ? null : join(tempDir, 't19.sqlite')
      const fileDb =
        sqlitePath === null
          ? null
          : await createTestDb({ provider: 'sqlite', filename: sqlitePath })
      const db: PersistenceDb = fileDb === null ? harness.db : fileDb.db

      // Mutable wall-anchored clock: advances in real time for timers/cooldowns AND can be nudged
      // forward to test 30-second open-window bucket slides.
      let clockOffsetMs = 0
      const wallOrigin = Date.now()
      const currentClock = () => NOW + clockOffsetMs + (Date.now() - wallOrigin)

      const observation = composeRunObservation({
        work: openApplicationWork(),
        db,
        runtimes: {
          async directory() {
            return { runtimes: [] }
          },
        },
        ...observationFactsOf(db, currentClock),
        runner: {
          async run() {
            return { ok: false, code: 'observation-fixture-no-model', message: 'no model here' }
          },
        },
        schedule: async () => 'manual',
        clock: currentClock,
        report: (error) => {
          console.error('[rfc633-t19 report]', error)
        },
        ...(sqlitePath === null
          ? {}
          : {
              statisticsDatabase: {
                workerEntry: STATISTICS_READ_WORKER_ENTRY,
                database: {
                  path: sqlitePath,
                  busyTimeoutMs: 5_000,
                  pageCacheMib: 64,
                  mmapMib: 0,
                },
              },
            }),
      })
      try {
        const scaleUnits = envInt(
          'AW_RFC633_SCALE_UNITS',
          STRICT ? (pg ? 5_200_000 : 520_000) : 1_000,
        )
        const backfillUnits = envInt(
          'AW_RFC633_BACKFILL_UNITS',
          STRICT ? (pg ? 50_000 : 10_000) : 120,
        )

        await seedUsers(
          db,
          [{ id: ADMIN_ID, role: 'admin' }, ...OWNERS.map((id) => ({ id, role: 'user' as const }))],
          NOW - YEAR_MS - 10 * DAY,
        )
        for (const wfId of WORKFLOW_IDS) await seedWorkflow(db, wfId, `Flow ${wfId}`, PERF_FLOW)

        // 1. Bulk-populate the projection fixture (scaleUnits across 365 days).
        const bulkMs = await seedProjectionBulk(db, scaleUnits, pg)
        if (STRICT)
          console.info(
            `[rfc633-t19 ${harness.capabilities.provider} STRICT] phase 1 bulk seed done (${scaleUnits} units, ${bulkMs.toFixed(0)}ms)`,
          )
        const storageBefore = await readStorageMetrics(db, pg)

        const { queries } = observation
        const admin = observer(ADMIN_ID, 'admin')
        const ports = buildStatisticsReadPorts(db)

        // 2. Six fixed-period views using the page's real initial lazy breakdowns (design §8.4),
        //    including `all-30d`, `all-90d`, and `compare=period`.
        const viewDefs = [
          {
            name: 'all-7d',
            spanMs: 7 * DAY,
            extra: { breakdowns: 'type' },
          },
          {
            name: 'all-7d-compare',
            spanMs: 7 * DAY,
            extra: { breakdowns: 'type', compare: 'period' as const },
          },
          {
            name: 'all-30d',
            spanMs: 30 * DAY,
            extra: { breakdowns: 'type' },
          },
          {
            name: 'type-wf-7d',
            spanMs: 7 * DAY,
            extra: { type: 'workflow' as const, breakdowns: 'capability' },
          },
          {
            name: 'cap-wf0-30d',
            spanMs: 30 * DAY,
            extra: {
              type: 'workflow' as const,
              capability: WORKFLOW_IDS[0],
              breakdowns: 'stage,cause',
            },
          },
          {
            name: 'all-90d',
            spanMs: 90 * DAY,
            extra: { breakdowns: 'type' },
          },
        ] as const

        const viewColdLatencies: Record<string, number> = {}
        const viewSwrSlideLatencies: Record<string, number> = {}
        let closedCursor = 120_000
        for (const view of viewDefs) {
          // Cold SQL latency (distinct closed `to` >60s before now bypasses open SWR cache so
          // every sample executes full SQL over the projection).
          viewColdLatencies[view.name] = await medianMs(3, () => {
            closedCursor += 137
            const nowAt = currentClock()
            return queries.summary(
              admin,
              ObservationSummaryQuerySchema.parse({
                from: String(nowAt - view.spanMs - closedCursor),
                to: String(nowAt - closedCursor),
                ...view.extra,
              }),
            )
          })
        }

        // Measure `/live`, `/units` (by cost), and `invoked` BEFORE triggering background SWR
        // refreshes on `all-90d`, so SQLite's single `page` read Worker measures true latency
        // instead of queuing behind an in-flight 90-day background refresh.
        const liveQuery = ObservationLiveQuerySchema.parse({})
        const liveMs = await medianMs(3, () => queries.live(admin, liveQuery))
        const byCostQuery = ObservationUnitsQuerySchema.parse({
          from: String(currentClock() - 30 * DAY),
          to: String(currentClock()),
          sort: 'cost',
          direction: 'desc',
        })
        const unitsCostMs = await medianMs(3, () => queries.units(admin, byCostQuery))

        // Invoked tasks usage query directly over the projection.
        const invokedMs = await medianMs(3, () =>
          ports.statistics.invoked({
            scope: {
              from: NOW - 30 * DAY,
              to: NOW,
              types: ['workflow'],
              capability: WORKFLOW_IDS[0]!,
              unitId: null,
              attribute: null,
              revision: null,
              viewer: { userId: ADMIN_ID, canReadAll: true },
            },
            stageKeys: ['code'],
            excludeScopeUnits: false,
            stageRows: [{ key: 'code', stageKeys: ['code'], wrapper: false }],
          }),
        )

        // Open fixed-period SWR latency ACROSS a 35-second 30s-bucket slide (design §8.10):
        // warm each open fixed-period entry, advance clock by +35s (moving the 30s bucket by +1),
        // and verify opening returns immediately from the warm open-span entry while refreshing.
        for (const view of viewDefs) {
          const openAtStart = currentClock()
          const openWarm = ObservationSummaryQuerySchema.parse({
            from: String(openAtStart - view.spanMs),
            to: String(openAtStart),
            ...view.extra,
          })
          const res = await queries.summary(admin, openWarm)
          expect(res !== null && !('job' in res)).toBe(true)

          clockOffsetMs += 35_000
          const slidNow = currentClock()
          const slidOpen = ObservationSummaryQuerySchema.parse({
            from: String(slidNow - view.spanMs),
            to: String(slidNow),
            ...view.extra,
          })
          const tSlide = performance.now()
          const slidRes = await queries.summary(admin, slidOpen)
          viewSwrSlideLatencies[view.name] = performance.now() - tSlide
          expect(slidRes !== null && !('job' in slidRes)).toBe(true)
        }

        // 3. Full-year (365-day) custom statistic job end-to-end through the REAL composed
        //    `observation.jobs` (uses T11 `readers.jobs` Worker on SQLite & 2-conn limiter on PG!).
        if (STRICT)
          console.info(
            `[rfc633-t19 ${harness.capabilities.provider} STRICT] phase 2 views done: cold=${JSON.stringify(Object.fromEntries(Object.entries(viewColdLatencies).map(([k, v]) => [k, Math.round(v)])))}, swrSlide=${JSON.stringify(Object.fromEntries(Object.entries(viewSwrSlideLatencies).map(([k, v]) => [k, Math.round(v)])))}, liveMs=${liveMs.toFixed(1)}, unitsByCostMs=${unitsCostMs.toFixed(1)}, invokedMs=${invokedMs.toFixed(1)}`,
          )
        const jobStartAt = performance.now()
        const startedJob = await observation.jobs.request(admin, {
          from: NOW - YEAR_MS,
          to: NOW - 130_000,
          tzOffset: 0,
          compare: 'off',
        })
        observation.jobs.runner.start()
        const seenSteps = new Set<string>()
        let finishedJob: ObservationJob | null = startedJob
        try {
          while (
            finishedJob !== null &&
            (finishedJob.state === 'pending' || finishedJob.state === 'running')
          ) {
            if (finishedJob.progress.step !== null) seenSteps.add(finishedJob.progress.step)
            await new Promise((r) => setTimeout(r, 25))
            finishedJob = await observation.jobs.get(admin, startedJob.id)
          }
        } finally {
          await observation.jobs.runner.stop()
        }
        const customYearJobMs = performance.now() - jobStartAt
        if (STRICT)
          console.info(
            `[rfc633-t19 ${harness.capabilities.provider} STRICT] phase 3 custom365dJob done (${customYearJobMs.toFixed(0)}ms, state=${finishedJob?.state}, units=${finishedJob?.result?.summary.totals.units})`,
          )
        expect(finishedJob?.state).toBe('done')
        expect(finishedJob?.progress.total).toBe(7)
        expect(finishedJob?.result?.summary.totals.units).toBeGreaterThanOrEqual(scaleUnits - 5)

        // 4. Write-latency baseline (projection stopped) vs sustained active 5-view refresh + real
        //    end-to-end live pipeline hops (`hint-merger` 100ms → `projection` → `version-poller` /
        //    `observation.changed` frame → view refresh reflecting new version).
        const writeOneTask = async (id: string, at: number) => {
          const t0 = performance.now()
          // Commit task + node run + call atomically in one transaction (matching production
          // task-execution write transactions rather than 10 separate auto-commit fsyncs).
          await databaseSessionFor(db).transaction(async (tx) => {
            const txDb = tx as unknown as PersistenceDb
            await seedTask(txDb, {
              id,
              workflowId: WORKFLOW_IDS[0]!,
              workflowSnapshot: PERF_FLOW,
              ownerUserId: OWNERS[0]!,
              status: 'done',
              startedAt: at,
              finishedAt: at + 10 * MINUTE,
              runningMs: 5 * MINUTE,
            })
            await seedRun(txDb, {
              id: `${id}-r1`,
              taskId: id,
              nodeId: 'code',
              status: 'done',
              startedAt: at,
              finishedAt: at + 5 * MINUTE,
            })
            await seedCalls(txDb, [
              {
                id: `${id}-c1`,
                taskId: id,
                nodeRunId: `${id}-r1`,
                startedAt: at,
                durationMs: 2 * MINUTE,
                agentId: 'agent-code',
                agentName: 'Code Agent',
                models: [{ model: 'sonnet', input: 500, output: 100, costNano: 2_000 }],
              },
            ])
          })
          return performance.now() - t0
        }

        const writeCount = STRICT ? 100 : 10
        const baselineWrites: number[] = []
        for (let i = 0; i < writeCount; i += 1) {
          baselineWrites.push(await writeOneTask(`t19-base-${i}`, NOW - HOUR + i * 1_000))
        }

        // Start the REAL composed projection jobs (`hint-merger`, `projection`, `version-poller`).
        const store = createProjectionStore(db)
        const drainJob = observation.projection.executionJobs.find(
          (j) => j.id === 'observation-projection',
        )!
        const mergerJob = observation.projection.instanceJobs.find(
          (j) => j.id === 'observation-hint-merger',
        )!
        const pollerJob = observation.projection.instanceJobs.find(
          (j) => j.id === 'observation-version-poller',
        )!

        const frames: { at: number; frame: ObservationWsMessage }[] = []
        let latestAllVersion = (await store.versions()).get('all') ?? 0
        const detachFrames = observation.projection.frames.subscribe((frame) => {
          const at = performance.now()
          frames.push({ at, frame })
          if (frame.type === 'observation.changed') {
            for (const entry of frame.changed) {
              if (entry.scope === 'all' && entry.version > latestAllVersion) {
                latestAllVersion = entry.version
              }
            }
          }
        })

        const activeWrites: number[] = []
        const hopCommitToMark: number[] = []
        const hopMarkToProject: number[] = []
        const hopProjectToFrame: number[] = []
        const hopFrameToView: number[] = []
        const hopTotalLive: number[] = []

        // Five distinct open fixed-period views refreshed through the real production `resultCache`
        // (`max(1s, 2 × lastDuration)` cooldown, design §8.10) as live writes bump versions —
        // testing real sustained 5-view refresh load without bypassing the cooldown cache.
        const fiveRefreshViews = viewDefs.slice(0, 5)
        const runOneRealFiveViewWave = async () => {
          const nowAt = currentClock()
          for (const view of fiveRefreshViews) {
            await queries.summary(
              admin,
              ObservationSummaryQuerySchema.parse({
                from: String(nowAt - view.spanMs),
                to: String(nowAt),
                ...view.extra,
              }),
            )
          }
        }

        // What is measured below is a page that is open: its views were read within the last 30
        // seconds. Phase 2 moved this clock three and a half minutes ahead (six 35-second slides),
        // so every view here looks like one nobody has read for longer than `SUMMARY_MAX_STALE_MS`:
        // its next read is computed before it is answered (design §17.1 on §8.10), and those
        // computations take their turns ahead of the refreshes. Left as it was, the first sample
        // measured a page being reopened — on SQLite 0.3 s more than every other sample, and with
        // 12 samples the p95 is that one sample (found by running this test on the code before and
        // after the takeover review, 2026-12-02). The five views are read once first.
        await runOneRealFiveViewWave()

        const liveHopSamples = STRICT ? 12 : 5
        const { maxGapMs: activeEventLoopMaxGapMs } = await measureEventLoopMaxGapMs(async () => {
          mergerJob.start()
          pollerJob.start()
          drainJob.start()
          try {
            // Keep real 5-view SQL refreshes running in the background while measuring writes!
            let refreshRunning = true
            const bgRefreshes = (async () => {
              while (refreshRunning) {
                await runOneRealFiveViewWave()
                await new Promise((r) => setTimeout(r, 250))
              }
            })()
            try {
              for (let i = 0; i < writeCount; i += 1) {
                const taskId = `t19-live-${i}`
                const writeMs = await writeOneTask(taskId, NOW - 30 * MINUTE + i * 1_000)
                activeWrites.push(writeMs)
                const measureHops = i < liveHopSamples
                const versionBefore = latestAllVersion
                const committedAt = performance.now()
                // Real production hint path (NO manual `flushHints()` bypass — waits for the
                // 100ms `observation-hint-merger` cadence!).
                observation.projection.factChanges.changed({
                  taskIds: [taskId],
                  urgency: 'transition',
                })
                if (!measureHops) continue
                // Hop 1: commit → dirty mark written by `observation-hint-merger`.
                let markedAt = 0
                while (markedAt === 0) {
                  const row = await store.readiness([taskId])
                  if (row.rows.has(taskId)) markedAt = performance.now()
                  else await new Promise((r) => setTimeout(r, 10))
                }
                hopCommitToMark.push(markedAt - committedAt)
                // Hop 2: dirty mark → unit projected by `observation-projection`.
                let projectedAt = 0
                while (projectedAt === 0) {
                  const row = await store.readiness([taskId])
                  if (row.rows.get(taskId)?.current) projectedAt = performance.now()
                  else await new Promise((r) => setTimeout(r, 10))
                }
                hopMarkToProject.push(projectedAt - markedAt)
                // Hop 3: projected → `observation.changed` WS frame received.
                let framedAt = 0
                while (framedAt === 0) {
                  if (latestAllVersion > versionBefore) framedAt = performance.now()
                  else await new Promise((r) => setTimeout(r, 10))
                }
                const targetVersion = latestAllVersion
                hopProjectToFrame.push(Math.max(0, framedAt - projectedAt))
                // Hop 4: WS frame → page fixed-period view reflects `coverage.version >= targetVersion`
                // (retrying on SWR catch-up just as the frontend `observationLive.ts` does!).
                let viewVersion = 0
                const hop4Deadline = performance.now() + 20_000
                while (performance.now() < hop4Deadline) {
                  const nowAt = currentClock()
                  const answer = (await queries.summary(
                    admin,
                    ObservationSummaryQuerySchema.parse({
                      from: String(nowAt - 7 * DAY),
                      to: String(nowAt),
                      breakdowns: 'type',
                    }),
                  )) as ObservationSummary | null
                  viewVersion = answer?.coverage?.version ?? 0
                  if (viewVersion >= targetVersion) break
                  await new Promise((r) => setTimeout(r, 100))
                }
                expect(viewVersion).toBeGreaterThanOrEqual(targetVersion)
                const viewedAt = performance.now()
                hopFrameToView.push(Math.max(0, viewedAt - framedAt))
                hopTotalLive.push(viewedAt - committedAt)
              }
            } finally {
              refreshRunning = false
              await bgRefreshes
            }
          } finally {
            await drainJob.stop()
            await pollerJob.stop()
            await mergerJob.stop()
            detachFrames()
          }
        })

        if (STRICT)
          console.info(
            `[rfc633-t19 ${harness.capabilities.provider} STRICT] phase 4 active+liveHops done (liveTotalP95=${percentile(hopTotalLive, 95).toFixed(1)}ms, activeELGap=${activeEventLoopMaxGapMs.toFixed(1)}ms)`,
          )

        // 5. Sample backfill throughput & extrapolation (10k SQLite / 50k PG in STRICT=1) PLUS a
        //    second write-latency measurement DURING active backfill (design §14 #12 / AC-11).
        const bfIds: string[] = Array.from({ length: backfillUnits }, (_, i) => `t19-bf-${i}`)
        const seedBackfillTask = async (i: number) => {
          const id = bfIds[i]!
          await seedTask(db, {
            id,
            workflowId: WORKFLOW_IDS[i % WORKFLOW_IDS.length]!,
            workflowSnapshot: PERF_FLOW,
            ownerUserId: OWNERS[i % OWNERS.length]!,
            status: 'done',
            startedAt: NOW - 10 * DAY + i * 100,
            finishedAt: NOW - 10 * DAY + i * 100 + 20 * MINUTE,
            runningMs: 10 * MINUTE,
          })
          await seedRun(db, {
            id: `${id}-r1`,
            taskId: id,
            nodeId: 'plan',
            status: 'done',
            startedAt: NOW - 10 * DAY + i * 100,
            finishedAt: NOW - 10 * DAY + i * 100 + 10 * MINUTE,
          })
        }
        const seedParallel = pg ? 24 : 1
        for (let base = 0; base < backfillUnits; base += seedParallel) {
          const end = Math.min(backfillUnits, base + seedParallel)
          const batch: Promise<void>[] = []
          for (let i = base; i < end; i += 1) batch.push(seedBackfillTask(i))
          await Promise.all(batch)
        }
        await store.mark(
          bfIds.map((unitId) => ({
            unitId,
            unitKind: 'task' as const,
            reason: 'backfill' as const,
          })),
          currentClock(),
        )
        const backlogTotal = (byReason: ReadonlyMap<string, number>) => {
          let total = 0
          for (const count of byReason.values()) total += count
          return total
        }
        const backfillWrites: number[] = []
        const bfStart = performance.now()
        const { maxGapMs: backfillEventLoopMaxGapMs } = await measureEventLoopMaxGapMs(async () => {
          drainJob.start()
          try {
            // Run concurrent task writes WHILE backfill is actively draining!
            const concurrentWrites = (async () => {
              for (let i = 0; i < writeCount; i += 1) {
                backfillWrites.push(
                  await writeOneTask(`t19-bf-write-${i}`, NOW - 20 * MINUTE + i * 1_000),
                )
              }
            })()
            while (true) {
              const backlog = await store.backlog(currentClock())
              if (backlogTotal(backlog.byReason) === 0) break
              await new Promise((r) => setTimeout(r, 50))
            }
            await concurrentWrites
          } finally {
            await drainJob.stop()
          }
        })
        const bfElapsedMs = Math.max(1, performance.now() - bfStart)
        const bfUnitsPerSec = (backfillUnits * 1_000) / bfElapsedMs
        const fullTargetUnits = pg ? 5_200_000 : 520_000
        const extrapolatedBackfillHours = fullTargetUnits / bfUnitsPerSec / 3_600

        // 6. Restart + age-review stability: verify backlog drains cleanly to 0 after restart.
        const reviewClock = currentClock() + 2 * HOUR
        const sources = observationSourcesOf(
          db,
          observationFactsOf(db, () => reviewClock),
        )
        const projector = createProjector({
          sources,
          store,
          assemblers: {
            workflow: workflowAssembler,
            workgroup: workgroupAssembler,
            employee: employeeAssembler,
          },
          clock: () => reviewClock,
        })
        const reviewMarks = createMarkCommands({
          sources,
          store,
          clock: () => reviewClock,
          wake: () => {},
        })
        const reviewMerger = createHintMerger({
          marks: reviewMarks,
          clock: () => reviewClock,
          report: (e) => {
            throw e
          },
        })
        const restartedJobs = createProjectionJobs({
          sources,
          store,
          projector,
          marks: reviewMarks,
          frames: createFrameHub(),
          flushHints: reviewMerger.flush,
          clock: () => reviewClock,
          owner: 't19-restarted',
          budget: PROJECTION_BUDGETS[harness.capabilities.isolation],
          report: (e) => {
            throw e
          },
        })
        // Seed `drainedAt` before recent terminal tasks (`t19-live-*`, `t19-bf-write-*`) and
        // `reviewedTo` at `NOW` so both `markAtStart` AND the 1h `periodicMarks` age-review pass
        // actually discover, mark, and re-project tasks before draining back to 0.
        await store.setState(PROJECTION_STATE_KEYS.drainedAt, NOW - 30 * MINUTE, NOW)
        await store.setState(PROJECTION_STATE_KEYS.reviewedTo, NOW, NOW)
        const restartedDrain = restartedJobs.executionJobs.find(
          (j) => j.id === 'observation-projection',
        )!
        restartedDrain.start()
        try {
          // Wait until startup marks + 1h age-review marks have run AND drained cleanly to 0.
          const restartDeadline = performance.now() + 30_000
          while (performance.now() < restartDeadline) {
            await new Promise((r) => setTimeout(r, 100))
            const [drainedAtState, reviewedToState, backlogNow] = await Promise.all([
              store.state<number>(PROJECTION_STATE_KEYS.drainedAt),
              store.state<number>(PROJECTION_STATE_KEYS.reviewedTo),
              store.backlog(reviewClock),
            ])
            if (
              drainedAtState === reviewClock &&
              reviewedToState === reviewClock &&
              backlogTotal(backlogNow.byReason) === 0
            ) {
              break
            }
          }
        } finally {
          await restartedDrain.stop()
        }
        const [drainedAtAfterRestart, reviewedToAfterRestart, backlogAfterRestart, reviewCheck] =
          await Promise.all([
            store.state<number>(PROJECTION_STATE_KEYS.drainedAt),
            store.state<number>(PROJECTION_STATE_KEYS.reviewedTo),
            store.backlog(reviewClock),
            store.readiness(['t19-base-0', 't19-bf-write-0']),
          ])

        const storageAfter = await readStorageMetrics(db, pg)
        const walBytes = await walDiffBytes(db, pg, storageBefore.walLsn, storageAfter.walLsn)
        const baseP95 = Math.max(0.5, percentile(baselineWrites, 95))
        const baseP99 = Math.max(0.5, percentile(baselineWrites, 99))
        const activeP95 = percentile(activeWrites, 95)
        const activeP99 = percentile(activeWrites, 99)
        const bfWriteP95 = percentile(backfillWrites, 95)
        const bfWriteP99 = percentile(backfillWrites, 99)
        const liveP95 = percentile(hopTotalLive, 95)
        const maxSwrSlideOpenMs = Math.max(...Object.values(viewSwrSlideLatencies))
        const weekColdMs = Math.max(
          viewColdLatencies['all-7d']!,
          viewColdLatencies['type-wf-7d']!,
          viewColdLatencies['cap-wf0-30d']!,
        )

        console.info(
          `[rfc633-t19 ${harness.capabilities.provider}${STRICT ? ' STRICT' : ' smoke'}] ` +
            `scale=${scaleUnits} (bulk ${bulkMs.toFixed(0)}ms), ` +
            `viewsColdMs=${JSON.stringify(Object.fromEntries(Object.entries(viewColdLatencies).map(([k, v]) => [k, Math.round(v)])))}, ` +
            `viewsSwrSlideMs=${JSON.stringify(Object.fromEntries(Object.entries(viewSwrSlideLatencies).map(([k, v]) => [k, Math.round(v)])))}, ` +
            `liveMs=${liveMs.toFixed(1)}, unitsByCostMs=${unitsCostMs.toFixed(1)}, invokedMs=${invokedMs.toFixed(1)}, ` +
            `custom365dJobMs=${customYearJobMs.toFixed(0)}, ` +
            `liveHopsMs={commitToMarkP95:${percentile(hopCommitToMark, 95).toFixed(1)},markToProjectP95:${percentile(hopMarkToProject, 95).toFixed(1)},projectToFrameP95:${percentile(hopProjectToFrame, 95).toFixed(1)},frameToViewP95:${percentile(hopFrameToView, 95).toFixed(1)},totalP95:${liveP95.toFixed(1)}}, ` +
            `writesActiveMs={baseP95:${baseP95.toFixed(1)},activeP95:${activeP95.toFixed(1)},ratioP95:${(activeP95 / baseP95).toFixed(2)},baseP99:${baseP99.toFixed(1)},activeP99:${activeP99.toFixed(1)},ratioP99:${(activeP99 / baseP99).toFixed(2)}}, ` +
            `writesBackfillMs={p95:${bfWriteP95.toFixed(1)},ratioP95:${(bfWriteP95 / baseP95).toFixed(2)},p99:${bfWriteP99.toFixed(1)},ratioP99:${(bfWriteP99 / baseP99).toFixed(2)}}, ` +
            `eventLoopMaxGapMs={active:${activeEventLoopMaxGapMs.toFixed(1)},backfill:${backfillEventLoopMaxGapMs.toFixed(1)}}, ` +
            `backfill={sample:${backfillUnits},elapsedMs:${bfElapsedMs.toFixed(0)},unitsPerSec:${bfUnitsPerSec.toFixed(1)},extrapolatedFullHours:${extrapolatedBackfillHours.toFixed(2)}}, ` +
            `storage={beforeMiB:${(storageBefore.projectionBytes / (1024 * 1024)).toFixed(2)},afterMiB:${(storageAfter.projectionBytes / (1024 * 1024)).toFixed(2)},walDeltaMiB:${walBytes === null ? 'null' : (walBytes / (1024 * 1024)).toFixed(2)},deadTuples:${storageAfter.deadTuples},autovacuumCount:${storageAfter.autovacuumCount}}`,
        )

        // Functional invariants verified on every run.
        expect(drainedAtAfterRestart).toBe(reviewClock)
        expect(reviewedToAfterRestart).toBe(reviewClock)
        expect(backlogTotal(backlogAfterRestart.byReason)).toBe(0)
        // Prove both 1h age-review (`t19-base-0`) and restart `markAtStart` (`t19-bf-write-0`)
        // genuinely re-projected under `reviewClock`.
        expect(reviewCheck.rows.get('t19-base-0')?.lastProjectedAt).toBe(reviewClock)
        expect(reviewCheck.rows.get('t19-bf-write-0')?.lastProjectedAt).toBe(reviewClock)
        expect(frames.length).toBeGreaterThan(0)
        expect(storageAfter.projectionBytes).toBeGreaterThan(0)

        // Proposal §6 / AC-3 / AC-4 / AC-11 strict budgets (asserted under AW_PERF_STRICT=1).
        if (STRICT) {
          // Proposal §6: opening fixed-period views under design §8.10 SWR cache ≤ 2s.
          expect(maxSwrSlideOpenMs).toBeLessThan(2_000)
          // Cold cache-miss weekly/capability views: ≤ 2s on SQLite 520k, ≤ 4s on PG 5.2M (25 GiB).
          expect(weekColdMs).toBeLessThan(pg ? 4_000 : 2_000)
          expect(liveMs).toBeLessThan(1_000)
          expect(customYearJobMs).toBeLessThan(5 * 60_000)
          expect(liveP95).toBeLessThan(10_000)
          expect(activeP95).toBeLessThanOrEqual(baseP95 * 1.2 + 5)
          expect(activeP99).toBeLessThanOrEqual(baseP99 * 1.2 + 10)
          expect(bfWriteP95).toBeLessThanOrEqual(baseP95 * 1.2 + 5)
          expect(bfWriteP99).toBeLessThanOrEqual(baseP99 * 1.2 + 10)
          if (!pg) {
            expect(activeEventLoopMaxGapMs).toBeLessThanOrEqual(100)
            expect(backfillEventLoopMaxGapMs).toBeLessThanOrEqual(100)
            expect(extrapolatedBackfillHours).toBeLessThan(12)
          } else {
            expect(extrapolatedBackfillHours).toBeLessThan(6)
          }
        }
      } finally {
        await observation.statisticsReaders.close()
        if (fileDb !== null) await fileDb.close()
        if (tempDir !== null) rmSync(tempDir, { recursive: true, force: true })
      }
    },
    TEST_TIMEOUT_MS,
  )
})
