// RFC-633 §3.5 / §9 — the table of statistic jobs. A job row is claimed under a lease by the
// instance that runs it (PostgreSQL skips rows another runner holds); every write of a running
// job checks it is still that runner's, so a canceled or taken-over job is never overwritten.

import { and, asc, desc, eq, inArray, isNotNull, lte, or, sql } from 'drizzle-orm'
import type { ObservationJobResult } from '@agent-workflow/shared'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { stableJson } from '../../domain/projection/rowDiff'
import {
  STATISTIC_JOB_RETENTION_MS,
  type StatisticJobRecord,
  type StatisticJobStore,
} from '../../application/statistics/statisticJobs'

const parseJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)

/** The row of `observation_projection_state` a job's admission is serialized on. */
const JOB_ADMISSION_KEY = 'statistic-job-admission'

interface StoredRequest {
  readonly request: StatisticJobRecord['request']
  readonly viewer: StatisticJobRecord['viewer']
}

function recordOf(row: Record<string, unknown>): StatisticJobRecord {
  const stored = parseJson(row.requestJson) as StoredRequest
  const watchers = parseJson(row.watchersJson)
  return {
    jobId: String(row.jobId),
    shareKey: String(row.shareKey),
    viewerKey: String(row.viewerKey),
    request: stored.request,
    viewer: stored.viewer,
    state: row.state as StatisticJobRecord['state'],
    claimedBy: row.claimedBy === null || row.claimedBy === undefined ? null : String(row.claimedBy),
    claimedUntil: numOrNull(row.claimedUntil),
    progress: {
      done: Number(row.progressDone ?? 0),
      total: Number(row.progressTotal ?? 0),
      step:
        row.progressLabel === null || row.progressLabel === undefined
          ? null
          : String(row.progressLabel),
    },
    result: (parseJson(row.resultJson) as ObservationJobResult | null) ?? null,
    watchers: Array.isArray(watchers) ? watchers.map(String) : [],
    createdBy: String(row.createdBy),
    createdAt: Number(row.createdAt),
    startedAt: numOrNull(row.startedAt),
    finishedAt: numOrNull(row.finishedAt),
    expiresAt: numOrNull(row.expiresAt),
    error: row.error === null || row.error === undefined ? null : String(row.error),
  }
}

export function createStatisticJobStore(db: PersistenceDb): StatisticJobStore {
  const session = () => databaseSessionFor(db)
  const table = (handle: PersistenceDb | PersistenceTx) => tablesOf(handle).observationStatisticJobs

  async function getWith(handle: PersistenceDb | PersistenceTx, jobId: string) {
    const j = table(handle)
    const [row] = await handle.select().from(j).where(eq(j.jobId, jobId))
    return row === undefined ? null : recordOf(row as Record<string, unknown>)
  }

  async function insertWith(handle: PersistenceDb | PersistenceTx, record: StatisticJobRecord) {
    const j = table(handle)
    await handle.insert(j).values({
      jobId: record.jobId,
      shareKey: record.shareKey,
      viewerKey: record.viewerKey,
      requestJson: stableJson({ request: record.request, viewer: record.viewer }),
      state: record.state,
      claimedBy: null,
      claimedUntil: null,
      progressDone: record.progress.done,
      progressTotal: record.progress.total,
      progressLabel: record.progress.step,
      resultJson: null,
      watchersJson: stableJson(record.watchers),
      createdBy: record.createdBy,
      createdAt: record.createdAt,
      startedAt: null,
      finishedAt: null,
      expiresAt: null,
      error: null,
    })
  }

  return {
    async shared(shareKey, now) {
      const j = table(db)
      const rows = await db
        .select()
        .from(j)
        .where(
          and(
            eq(j.shareKey, shareKey),
            or(
              inArray(j.state, ['pending', 'running']),
              and(eq(j.state, 'done'), sql`${j.expiresAt} > ${now}`),
            ),
          ),
        )
        .orderBy(desc(j.createdAt), desc(j.jobId))
        .limit(1)
      return rows[0] === undefined ? null : recordOf(rows[0] as Record<string, unknown>)
    },

    async insert(record) {
      await insertWith(db, record)
    },

    async insertUnlessActive(record, now) {
      return await session().transaction(async (tx) => {
        // One request of a share key at a time: two that arrive together must not both find
        // nothing and both start a job (PostgreSQL: the sentinel row is locked FOR UPDATE; SQLite
        // has one writer).
        const s = tablesOf(tx).observationProjectionState
        await tx
          .insert(s)
          .values({ key: JOB_ADMISSION_KEY, valueJson: 'null', updatedAt: now })
          .onConflictDoNothing()
        await engineOf(tx).lockAggregateRoot(tx, s, s.key, JOB_ADMISSION_KEY)
        const j = table(tx)
        const active = await tx
          .select()
          .from(j)
          .where(and(eq(j.shareKey, record.shareKey), inArray(j.state, ['pending', 'running'])))
          .orderBy(desc(j.createdAt), desc(j.jobId))
          .limit(1)
        if (active[0] !== undefined) return recordOf(active[0] as Record<string, unknown>)
        await insertWith(tx, record)
        return null
      })
    },

    get: (jobId) => getWith(db, jobId),

    async watch(jobId, userId, on) {
      return await session().transaction(async (tx) => {
        const j = table(tx)
        await engineOf(tx).lockAggregateRoot(tx, j, j.jobId, jobId)
        const current = await getWith(tx, jobId)
        if (current === null) return null
        const next = on
          ? [...new Set([...current.watchers, userId])]
          : current.watchers.filter((watcher) => watcher !== userId)
        if (next.length !== current.watchers.length || on)
          await tx
            .update(j)
            .set({ watchersJson: stableJson(next) })
            .where(eq(j.jobId, jobId))
        return next
      })
    },

    async cancel(jobId, now) {
      const j = table(db)
      const rows = await db
        .update(j)
        .set({ state: 'canceled', finishedAt: now, claimedBy: null, claimedUntil: null })
        .where(and(eq(j.jobId, jobId), inArray(j.state, ['pending', 'running'])))
        .returning({ jobId: j.jobId })
      return rows.length > 0
    },

    async claim(owner, now, leaseMs, limit) {
      if (limit <= 0) return []
      return await session().transaction(async (tx) => {
        const j = table(tx)
        const engine = engineOf(tx)
        const candidates = (await Promise.resolve(
          rawRows(
            tx,
            sql`SELECT ${j.jobId} AS job_id FROM ${j}
              WHERE ${j.state} = 'pending'
              ORDER BY ${j.createdAt}, ${j.jobId}
              LIMIT ${Math.trunc(limit)} ${engine.claimLockClause()}`,
          ),
        )) as Record<string, unknown>[]
        const ids = candidates.map((row) => String(row.job_id))
        if (ids.length === 0) return []
        await tx
          .update(j)
          .set({ state: 'running', claimedBy: owner, claimedUntil: now + leaseMs, startedAt: now })
          .where(and(inArray(j.jobId, ids), eq(j.state, 'pending')))
        const rows = await tx
          .select()
          .from(j)
          .where(and(inArray(j.jobId, ids), eq(j.claimedBy, owner), eq(j.state, 'running')))
          .orderBy(asc(j.createdAt), asc(j.jobId))
        return rows.map((row) => recordOf(row as Record<string, unknown>))
      })
    },

    async progress(jobId, owner, progress, now, leaseMs) {
      const j = table(db)
      const rows = await db
        .update(j)
        .set({
          progressDone: progress.done,
          progressTotal: progress.total,
          progressLabel: progress.step,
          claimedUntil: now + leaseMs,
        })
        .where(and(eq(j.jobId, jobId), eq(j.claimedBy, owner), eq(j.state, 'running')))
        .returning({ jobId: j.jobId })
      return rows.length > 0
    },

    async finish(jobId, owner, result, now, expiresAt) {
      const j = table(db)
      const rows = await db
        .update(j)
        .set({
          state: 'done',
          resultJson: stableJson(result),
          progressDone: sql`CASE WHEN ${j.progressTotal} > 0 THEN ${j.progressTotal} ELSE 7 END`,
          progressTotal: sql`CASE WHEN ${j.progressTotal} > 0 THEN ${j.progressTotal} ELSE 7 END`,
          progressLabel: null,
          finishedAt: now,
          expiresAt,
          claimedBy: null,
          claimedUntil: null,
        })
        .where(and(eq(j.jobId, jobId), eq(j.claimedBy, owner), eq(j.state, 'running')))
        .returning({ jobId: j.jobId })
      return rows.length > 0
    },

    async fail(jobId, owner, error, now) {
      const j = table(db)
      await db
        .update(j)
        .set({ state: 'failed', error, finishedAt: now, claimedBy: null, claimedUntil: null })
        .where(and(eq(j.jobId, jobId), eq(j.claimedBy, owner), eq(j.state, 'running')))
    },

    async release(jobIds, owner) {
      if (jobIds.length === 0) return 0
      const j = table(db)
      const rows = await db
        .update(j)
        .set({
          state: 'pending',
          claimedBy: null,
          claimedUntil: null,
          startedAt: null,
          progressDone: 0,
          progressLabel: null,
        })
        .where(and(inArray(j.jobId, [...jobIds]), eq(j.claimedBy, owner), eq(j.state, 'running')))
        .returning({ jobId: j.jobId })
      return rows.length
    },

    async failAbandoned(now) {
      const j = table(db)
      const rows = await db
        .update(j)
        .set({
          state: 'failed',
          error: 'restarted',
          finishedAt: now,
          claimedBy: null,
          claimedUntil: null,
        })
        .where(eq(j.state, 'running'))
        .returning({ jobId: j.jobId })
      return rows.length
    },

    async purge(now) {
      const j = table(db)
      const rows = await db
        .delete(j)
        .where(
          or(
            and(isNotNull(j.expiresAt), lte(j.expiresAt, now)),
            and(
              inArray(j.state, ['failed', 'canceled']),
              lte(j.createdAt, now - STATISTIC_JOB_RETENTION_MS),
            ),
          ),
        )
        .returning({ jobId: j.jobId })
      return rows.length
    },

    async recent(since) {
      const j = table(db)
      const rows = await db
        .select()
        .from(j)
        .where(
          or(
            inArray(j.state, ['pending', 'running']),
            and(isNotNull(j.finishedAt), sql`${j.finishedAt} >= ${since}`),
          ),
        )
      // The result stays out of the frames: only state and progress travel.
      return rows.map((row) => ({
        ...recordOf({ ...(row as Record<string, unknown>), resultJson: null }),
      }))
    },
  }
}
