// RFC-630 design §3.2 / §13.1 "事实" (design/RFC-630-observability-scope-aspect-navigation/design.md):
// the lifecycle alert facts task execution offers and the recovery event facts system operations offers to run
// observation (RFC-656: joined by bootstrap), on both providers.
//
// What this file locks:
//   · alerts(taskIds): open and resolved alerts of exactly those tasks, oldest first per task;
//   · openAlerts(limit): unresolved alerts only, newest first, at most `limit` rows, together with how many
//     unresolved alerts exist in all (the page lists the newest 50 and says how many there are);
//   · recoveryEvents(taskIds): the recovery actions taken on those tasks, oldest first per task, with the raw kind;
//   · no viewer is taken (run observation filters by task lineage), and every id list holds at most 500 ids.
import { describe, expect, test } from 'bun:test'
import { composeProcessAlertFacts } from '@/bootstrap/processAlertFacts'
import { PROCESS_FACT_ID_BATCH } from '@/platform/contracts/processFacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'
import { taskChildrenFixture } from './helpers/model/taskChildren'

const MINUTE = 60_000
const T0 = Date.UTC(2026, 10, 1)

async function seedTasks(db: PersistenceDb, ids: readonly string[]): Promise<void> {
  await taskChildrenFixture(
    db,
    ids.map((id) => ({
      id,
      status: 'running' as const,
      startedAt: T0,
      subjectKind: 'workflow' as const,
    })),
  )
}

async function seedAlert(
  db: PersistenceDb,
  alert: {
    readonly id: string
    readonly taskId: string
    readonly rule: string
    readonly severity?: string
    readonly detectedAt: number
    readonly resolvedAt?: number | null
  },
): Promise<void> {
  const { lifecycleAlerts } = tablesOf(db)
  await insertOne(db, lifecycleAlerts, {
    id: alert.id,
    taskId: alert.taskId,
    rule: alert.rule,
    severity: alert.severity ?? 'warn',
    detail: `detail of ${alert.id}`,
    detectedAt: alert.detectedAt,
    resolvedAt: alert.resolvedAt ?? null,
  })
}

async function seedRecovery(
  db: PersistenceDb,
  event: {
    readonly id: string
    readonly taskId: string | null
    readonly kind: string
    readonly at: number
    readonly nodeRunId?: string | null
    readonly actor?: string
    readonly reason?: string | null
  },
): Promise<void> {
  const { recoveryEvents } = tablesOf(db)
  await insertOne(db, recoveryEvents, {
    id: event.id,
    taskId: event.taskId,
    nodeRunId: event.nodeRunId ?? null,
    actor: event.actor ?? 'system',
    kind: event.kind,
    reason: event.reason ?? null,
    beforeJson: JSON.stringify({ status: 'running' }),
    afterJson: null,
    createdAt: event.at,
  })
}

describeEachProvider('RFC-630 process alert facts', (harness) => {
  describe('alerts of tasks', () => {
    test('open and resolved alerts of exactly the tasks asked about, oldest first per task', async () => {
      const db = harness.db
      await seedTasks(db, ['t-a', 't-b', 't-other'])
      await seedAlert(db, {
        id: 'al-a-late',
        taskId: 't-a',
        rule: 'stuck-running',
        severity: 'error',
        detectedAt: T0 + 3 * MINUTE,
      })
      await seedAlert(db, {
        id: 'al-a-early',
        taskId: 't-a',
        rule: 'orphan-run',
        detectedAt: T0 + 1 * MINUTE,
        resolvedAt: T0 + 2 * MINUTE,
      })
      await seedAlert(db, { id: 'al-b', taskId: 't-b', rule: 'stuck-running', detectedAt: T0 })
      await seedAlert(db, {
        id: 'al-other',
        taskId: 't-other',
        rule: 'stuck-running',
        detectedAt: T0,
      })

      const facts = composeProcessAlertFacts(db)
      expect(await facts.alerts(['t-a', 't-b', 't-missing'])).toEqual([
        {
          id: 'al-a-early',
          taskId: 't-a',
          rule: 'orphan-run',
          severity: 'warn',
          detectedAt: T0 + 1 * MINUTE,
          resolvedAt: T0 + 2 * MINUTE,
        },
        {
          id: 'al-a-late',
          taskId: 't-a',
          rule: 'stuck-running',
          severity: 'error',
          detectedAt: T0 + 3 * MINUTE,
          resolvedAt: null,
        },
        {
          id: 'al-b',
          taskId: 't-b',
          rule: 'stuck-running',
          severity: 'warn',
          detectedAt: T0,
          resolvedAt: null,
        },
      ])
      expect(await facts.alerts(['t-missing'])).toEqual([])
    })
  })

  describe('open alerts', () => {
    test('unresolved alerts newest first up to the limit, with how many there are in all', async () => {
      const db = harness.db
      await seedTasks(db, ['t-a', 't-b', 't-c'])
      await seedAlert(db, { id: 'open-1', taskId: 't-a', rule: 'r1', detectedAt: T0 + 1 * MINUTE })
      await seedAlert(db, { id: 'open-2', taskId: 't-b', rule: 'r1', detectedAt: T0 + 2 * MINUTE })
      await seedAlert(db, { id: 'open-3', taskId: 't-c', rule: 'r2', detectedAt: T0 + 3 * MINUTE })
      // Detected in the same millisecond: the id decides.
      await seedAlert(db, { id: 'open-4a', taskId: 't-a', rule: 'r2', detectedAt: T0 + 4 * MINUTE })
      await seedAlert(db, { id: 'open-4b', taskId: 't-b', rule: 'r2', detectedAt: T0 + 4 * MINUTE })
      // Resolved, however recent: never open.
      await seedAlert(db, {
        id: 'resolved',
        taskId: 't-c',
        rule: 'r1',
        detectedAt: T0 + 9 * MINUTE,
        resolvedAt: T0 + 10 * MINUTE,
      })

      const facts = composeProcessAlertFacts(db)
      const all = await facts.openAlerts(50)
      expect(all.total).toBe(5)
      expect(all.rows.map((row) => row.id)).toEqual([
        'open-4b',
        'open-4a',
        'open-3',
        'open-2',
        'open-1',
      ])
      expect(all.rows.every((row) => row.resolvedAt === null)).toBe(true)

      const cut = await facts.openAlerts(2)
      expect(cut).toEqual({
        rows: [
          {
            id: 'open-4b',
            taskId: 't-b',
            rule: 'r2',
            severity: 'warn',
            detectedAt: T0 + 4 * MINUTE,
            resolvedAt: null,
          },
          {
            id: 'open-4a',
            taskId: 't-a',
            rule: 'r2',
            severity: 'warn',
            detectedAt: T0 + 4 * MINUTE,
            resolvedAt: null,
          },
        ],
        total: 5,
      })
      // No rows asked for: the count alone.
      expect(await facts.openAlerts(0)).toEqual({ rows: [], total: 5 })
    })

    test('no unresolved alert: no rows and a total of zero', async () => {
      const db = harness.db
      await seedTasks(db, ['t-a'])
      await seedAlert(db, {
        id: 'resolved',
        taskId: 't-a',
        rule: 'r1',
        detectedAt: T0,
        resolvedAt: T0 + MINUTE,
      })
      expect(await composeProcessAlertFacts(db).openAlerts(50)).toEqual({ rows: [], total: 0 })
    })
  })

  describe('recovery events', () => {
    test('the recovery actions of the tasks asked about, oldest first per task, with the raw kind', async () => {
      const db = harness.db
      await seedTasks(db, ['t-a', 't-b'])
      await seedRecovery(db, {
        id: 'rec-a-2',
        taskId: 't-a',
        kind: 'limit-cancel',
        reason: 'task-time-limit-exceeded',
        at: T0 + 5 * MINUTE,
      })
      await seedRecovery(db, {
        id: 'rec-a-1',
        taskId: 't-a',
        kind: 'auto-resume',
        nodeRunId: 'nr-1',
        at: T0 + 1 * MINUTE,
      })
      await seedRecovery(db, {
        id: 'rec-b',
        taskId: 't-b',
        kind: 'heartbeat-kill',
        actor: 'u-admin',
        at: T0 + 2 * MINUTE,
      })
      // Recorded against no task, and against a task not asked about.
      await seedRecovery(db, { id: 'rec-none', taskId: null, kind: 'shutdown-flip', at: T0 })
      await seedRecovery(db, { id: 'rec-other', taskId: 't-other', kind: 'auto-repair', at: T0 })

      const facts = composeProcessAlertFacts(db)
      expect(await facts.recoveryEvents(['t-a', 't-b'])).toEqual([
        {
          id: 'rec-a-1',
          taskId: 't-a',
          nodeRunId: 'nr-1',
          kind: 'auto-resume',
          actor: 'system',
          reason: null,
          at: T0 + 1 * MINUTE,
        },
        {
          id: 'rec-a-2',
          taskId: 't-a',
          nodeRunId: null,
          kind: 'limit-cancel',
          actor: 'system',
          reason: 'task-time-limit-exceeded',
          at: T0 + 5 * MINUTE,
        },
        {
          id: 'rec-b',
          taskId: 't-b',
          nodeRunId: null,
          kind: 'heartbeat-kill',
          actor: 'u-admin',
          reason: null,
          at: T0 + 2 * MINUTE,
        },
      ])
      expect(await facts.recoveryEvents(['t-missing'])).toEqual([])
    })
  })

  describe('id lists', () => {
    test('more than 500 ids are refused, an empty list reads nothing, a repeated id is read once', async () => {
      const db = harness.db
      await seedTasks(db, ['t-a'])
      await seedAlert(db, { id: 'al-a', taskId: 't-a', rule: 'r1', detectedAt: T0 })
      await seedRecovery(db, { id: 'rec-a', taskId: 't-a', kind: 'auto-resume', at: T0 })

      const facts = composeProcessAlertFacts(db)
      const tooMany = Array.from({ length: PROCESS_FACT_ID_BATCH + 1 }, (_, index) => `id-${index}`)
      const readers: Record<string, (ids: readonly string[]) => Promise<readonly unknown[]>> = {
        alerts: (ids) => facts.alerts(ids),
        recoveryEvents: (ids) => facts.recoveryEvents(ids),
      }
      for (const [name, read] of Object.entries(readers)) {
        await expect(read(tooMany), name).rejects.toBeInstanceOf(RangeError)
        // Exactly at the limit is a legal batch.
        expect(await read(tooMany.slice(1)), name).toEqual([])
        expect(await read([]), name).toEqual([])
        expect(await read(['t-a', 't-a', 't-a']), name).toHaveLength(1)
      }
    })
  })
})
