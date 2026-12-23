import { composeRetentionSweepPhases } from '@/bootstrap/retentionSweepPhases'
// RFC-311 PR-3 — retention sweeper for the unbounded ledger tables (proposal
// C6). The audit found the three node_run_events-shaped event streams plus
// webhook_trigger_fires / user_access_audit / mcp_probes had NO cleanup at all;
// production grows them at webhook-volume rates forever. This locks: expired
// rows go, in-window rows stay, per-MCP probe windows keep the newest N, and
// a 0 config disables each stage.

import { taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'
import { count, eq } from 'drizzle-orm'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  runRetentionSweepSlice,
  type RetentionConfig,
  type RetentionSweepResult,
} from '@/platform/persistence/sqlite/systemMaintenanceRetention'

const DAY = 86_400_000
const NOW = 1_788_278_400_000

type Db = ReturnType<typeof createInMemoryDb>

const OFF: RetentionConfig = {
  eventStreamRetentionDays: 0,
  webhookTriggerFiresRetentionDays: 0,
}

/** One hourly sweep as the maintenance worker runs it: slice after slice until the last phase is done. */
async function sweep(db: PersistenceDb, config: RetentionConfig): Promise<RetentionSweepResult> {
  const phases = composeRetentionSweepPhases(db)
  const totals: RetentionSweepResult = {
    distillEvents: 0,
    intentTurnEvents: 0,
    mcpRuntimeTestEvents: 0,
    webhookTriggerFires: 0,
    userAccessAudit: 0,
  }
  let cursor: unknown = null
  for (let slices = 0; slices < 100; slices += 1) {
    const slice = await runRetentionSweepSlice(phases, config, cursor, NOW)
    for (const counter of Object.keys(totals) as (keyof RetentionSweepResult)[])
      totals[counter] += slice.counters[counter]
    if (slice.done) return totals
    cursor = slice.cursor
  }
  throw new Error('the retention sweep did not end')
}

async function rowsIn(
  db: PersistenceDb,
  table:
    | PersistenceTables['userAccessAudit']
    | PersistenceTables['mcpProbes']
    | PersistenceTables['memoryDistillEvents'],
): Promise<number> {
  const r = await db.select({ n: count() }).from(table)
  return r[0]?.n ?? 0
}

async function seedUser(db: PersistenceDb, id: string): Promise<void> {
  const { users } = tablesOf(db)
  await db
    .insert(users)
    .values({ id, username: id, displayName: id, role: 'user', createdAt: NOW, updatedAt: NOW })
    .onConflictDoNothing()
}

async function seedAudit(db: Db, createdAt: number): Promise<void> {
  await seedUser(db, 'u1')
  await seedUser(db, 'admin')
  const { userAccessAudit } = tablesOf(db)
  await insertOne(db, userAccessAudit, {
    id: ulid(),
    targetUserId: 'u1',
    actorUserId: 'admin',
    actorKind: 'session',
    operationId: ulid(),
    beforeRole: 'user',
    afterRole: 'manager',
    addedPermissionsJson: '[]',
    removedPermissionsJson: '[]',
    accessRevision: 1,
    createdAt,
  })
}

describe('RFC-311 — retention sweep', () => {
  test('user_access_audit stays OUT of retention — its append-only trigger is a design guarantee', async () => {
    // 落地时发现该表带 user_access_audit_append_only 触发器（RFC-305 防篡改
    // 审计）：任何 DELETE 直接被拒。裁决=尊重安全设计,sweeper 不碰它;此用例
    // 锁双向——触发器仍在,且 sweep 结果恒 0。
    const db = createInMemoryDb()
    await seedAudit(db, NOW - 100 * DAY)
    const swept = await sweep(db, {
      eventStreamRetentionDays: 30,
      webhookTriggerFiresRetentionDays: 90,
    })
    expect(swept.userAccessAudit).toBe(0)
    const { userAccessAudit } = tablesOf(db)
    expect(await rowsIn(db, userAccessAudit)).toBe(1)
    expect(() => db.$client.exec('DELETE FROM user_access_audit')).toThrow(/append_only/)
  })
})

describeEachProvider('RFC-311 — retention sweep', (harness) => {
  test('mcp_probes is a per-MCP upsert row (UNIQUE mcp_id) — retention rightly skips it', async () => {
    const db = harness.db
    const { mcps, mcpProbes } = tablesOf(db)
    await insertOne(db, mcps, { id: 'm1', name: 'm1', type: 'local' })
    const probe = {
      id: ulid(),
      mcpId: 'm1',
      status: 'ok' as const,
      latencyMs: 5,
      startedAt: NOW,
      finishedAt: NOW + 5,
      createdAt: NOW,
    }
    await insertOne(db, mcpProbes, probe)
    let threw = false
    try {
      await insertOne(db, mcpProbes, { ...probe, id: ulid() })
    } catch {
      threw = true
    }
    expect(threw).toBe(true)
    expect(await rowsIn(db, mcpProbes)).toBe(1)
  })

  test('memory_distill_events (event-stream family): pure-timestamp expiry', async () => {
    const db = harness.db
    const jobId = ulid()
    const { memoryDistillJobs, memoryDistillEvents } = tablesOf(db)
    await insertOne(db, memoryDistillJobs, {
      id: jobId,
      debounceKey: 'k1',
      sourceKind: 'review',
      sourceEventId: ulid(),
      scopeResolvedJson: '{}',
      status: 'done',
      nextRunAt: NOW,
      createdAt: NOW - 40 * DAY,
    })
    const event = (ts: number) => ({
      distillJobId: jobId,
      attemptIndex: 0,
      sessionId: 's1',
      ts,
      kind: 'text',
      payload: 'x',
    })
    await db
      .insert(memoryDistillEvents)
      .values([event(NOW - 40 * DAY), event(NOW - 35 * DAY), event(NOW - 2 * DAY)])

    const swept = await sweep(db, { ...OFF, eventStreamRetentionDays: 30 })
    expect(swept.distillEvents).toBe(2)
    expect(await rowsIn(db, memoryDistillEvents)).toBe(1)
  })
})

// 实现门 P0-4(变异 #14:同时关掉 webhook_trigger_fires 与另两条事件腿,3 个用例
// 全绿)—— proposal §5 C6 承诺六张表,此前只有 memory_distill_events 有正向断言,
// 而 webhook_trigger_fires 恰恰是审计里增长最快的一张。
describeEachProvider('RFC-311 C6 — webhook_trigger_fires retention', (harness) => {
  async function seedFires(db: PersistenceDb, ages: readonly number[]): Promise<void> {
    const { webhookEndpoints, webhookTriggers, webhookTriggerFires } = tablesOf(db)
    await insertOne(db, webhookEndpoints, {
      id: 'ep1',
      name: 'ep',
      provider: 'gitlab',
      urlToken: 'tok',
      secretEnc: 'enc',
      createdAt: NOW,
    })
    await insertOne(db, webhookTriggers, {
      id: 'tr1',
      name: 'trigger',
      endpointId: 'ep1',
      ownerUserId: 'u1',
      repoScope: '{}',
      eventTypes: '[]',
      launchKind: 'workflow',
      launchRefId: 'wf1',
      launchPayload: '{}',
      createdAt: NOW,
      updatedAt: NOW,
    })
    for (const [i, ageDays] of ages.entries()) {
      await insertOne(db, webhookTriggerFires, {
        id: `fire-${i}`,
        deliveryId: `d-${i}`,
        triggerId: 'tr1',
        streamKey: '/repo|mr:1',
        outcome: 'launched',
        firedAt: NOW - ageDays * DAY,
      })
    }
  }

  async function fireCount(db: PersistenceDb): Promise<number> {
    const { webhookTriggerFires } = tablesOf(db)
    const r = await db.select({ n: count() }).from(webhookTriggerFires)
    return r[0]?.n ?? 0
  }

  test('rows past the window go, in-window rows stay', async () => {
    const db = harness.db
    await seedUser(db, 'u1')
    await seedFires(db, [200, 120, 91, 89, 1])
    const result = await sweep(db, { ...OFF, webhookTriggerFiresRetentionDays: 90 })
    expect(result.webhookTriggerFires).toBe(3)
    expect(await fireCount(db)).toBe(2)
  })

  // 实现门 P1-3:这张表是 webhook supersede 的唯一事实源(同流最近一次 launched
  // 的任务未终态 ⇒ 取消)。一个卡在 awaiting_human 的任务超期后 fire 行被删,下次
  // 同流触发就不再取消它——同一 MR 上两个活任务在同一分支互相踩,而代码里没有
  // 任何地方承认这个 90 天的界。保留期必须豁免仍未终态的那一行。
  test('a fire whose launched task is still non-terminal survives the window', async () => {
    const db = harness.db
    await seedUser(db, 'u1')
    await seedFires(db, [200, 150])
    const { webhookTriggerFires } = tablesOf(db)
    await workflowFixture(db, { id: 'wf1', name: 'wf', definition: '{}' })
    const mkTask = async (id: string, status: 'awaiting_human' | 'done'): Promise<void> => {
      await taskFixture(db, {
        id,
        name: id,
        workflowId: 'wf1',
        workflowSnapshot: '{}',
        executionLineageId: id,
        lineageSlotPathJson: JSON.stringify([
          { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
        ]),
        repoPath: '/tmp/x',
        worktreePath: '/tmp/x',
        baseBranch: 'main',
        branch: `agent-workflow/${id}`,
        status,
        inputs: '{}',
        startedAt: NOW - 200 * DAY,
        finishedAt: status === 'done' ? NOW - 199 * DAY : null,
        runningMs: 0,
        ownerUserId: 'u1',
        launchOrigin: 'webhook',
      })
    }
    await mkTask('stuck', 'awaiting_human')
    await mkTask('settled', 'done')
    await db
      .update(webhookTriggerFires)
      .set({ taskId: 'stuck' })
      .where(eq(webhookTriggerFires.id, 'fire-0'))
    await db
      .update(webhookTriggerFires)
      .set({ taskId: 'settled' })
      .where(eq(webhookTriggerFires.id, 'fire-1'))

    const result = await sweep(db, { ...OFF, webhookTriggerFiresRetentionDays: 90 })
    expect(result.webhookTriggerFires).toBe(1)
    const left = await db.select({ id: webhookTriggerFires.id }).from(webhookTriggerFires)
    expect(left.map((r) => r.id)).toEqual(['fire-0'])
  })

  test('0 disables the stage', async () => {
    const db = harness.db
    await seedUser(db, 'u1')
    await seedFires(db, [500, 400])
    const result = await sweep(db, OFF)
    expect(result.webhookTriggerFires).toBe(0)
    expect(await fireCount(db)).toBe(2)
  })
})

describeEachProvider('RFC-311 C6 — the other two event streams share the window', (harness) => {
  test('intent_turn_events past the window go; 0 disables', async () => {
    const db = harness.db
    await seedUser(db, 'u1')
    const { intentSessions, intentTurns, intentTurnEvents } = tablesOf(db)
    await insertOne(db, intentSessions, {
      id: 's1',
      ownerUserId: 'u1',
      createdAt: NOW,
      updatedAt: NOW,
    })
    await insertOne(db, intentTurns, {
      id: 't1',
      sessionId: 's1',
      seq: 1,
      role: 'user',
      kind: 'message',
      createdAt: NOW,
    })
    for (const [i, ageDays] of [90, 45, 31, 29, 1].entries()) {
      await insertOne(db, intentTurnEvents, {
        turnId: 't1',
        eventSeq: i,
        ts: NOW - ageDays * DAY,
        kind: 'text',
        payload: '{}',
        source: 'stream',
      })
    }
    const counted = async (): Promise<number> => {
      const r = await db.select({ n: count() }).from(intentTurnEvents)
      return r[0]?.n ?? 0
    }
    expect(await counted()).toBe(5)
    expect((await sweep(db, OFF)).intentTurnEvents).toBe(0)
    expect(await counted()).toBe(5)
    // 会话仍 active ⇒ 即便超期也一条不删(否则 UI 会「N events」而面板空白)。
    expect((await sweep(db, { ...OFF, eventStreamRetentionDays: 30 })).intentTurnEvents).toBe(0)
    expect(await counted()).toBe(5)

    await db.update(intentSessions).set({ status: 'archived' }).where(eq(intentSessions.id, 's1'))
    const result = await sweep(db, { ...OFF, eventStreamRetentionDays: 30 })
    expect(result.intentTurnEvents).toBe(3)
    expect(await counted()).toBe(2)
  })
})

describe('RFC-311 C6 — the other two event streams share the window', () => {
  // mcp_runtime_test_events 的 fixture 需要一整条 runtime-test session 链(必填列
  // 远多于上面两张),这里用源码守卫锁住「第三条腿仍然接着」；RFC-338 后每条腿
  // 必须是一个 predicate-rechecking bounded DELETE，不能退回全阶段同步循环。
  test('all three event streams stay wired into the same window (source lock)', () => {
    const src = [
      'platform/persistence/sqlite/systemMaintenanceRetention.ts',
      'modules/memory/infrastructure/retentionPhase.ts',
      'modules/intent/infrastructure/retentionPhase.ts',
      'modules/resource-catalog/infrastructure/retentionPhase.ts',
    ]
      .map((path) => readFileSync(resolve(import.meta.dir, '../src', path), 'utf8'))
      .join('\n')
    const binding = readFileSync(
      resolve(import.meta.dir, '../src/bootstrap/retentionSweepPhases.ts'),
      'utf8',
    )
    for (const factory of [
      'createDistillEventRetentionPhase',
      'createIntentTurnEventRetentionPhase',
      'createMcpRuntimeTestEventRetentionPhase',
    ]) {
      expect(binding).toContain(`${factory}(db)`)
    }
    // RFC-359 W6-T25 起三条腿的 DELETE 由能力矩阵的 `deleteByCandidates` 渲染（PG 是
    // `DELETE … USING candidates`，SQLite 是 `DELETE … WHERE id IN (…)`），本文件只出候选集。
    // 锚点随之从 `DELETE FROM <表名>` 改成「这条腿的候选集把这张表交给了那个渲染器」——
    // 判的仍然是同一件事：三条事件流都还挂在同一个窗口上。
    for (const table of ['memoryDistillEvents', 'intentTurnEvents', 'mcpRuntimeTestEvents']) {
      expect(src).toMatch(new RegExp(`engine\\.deleteByCandidates\\(\\s*${table},`))
      expect(src).toContain(`FROM \${${table}}`)
    }
    expect(src).toContain('export async function runRetentionSweepSlice(')
    expect(src).toContain('LIMIT ${batchSize}')
    // 且三条腿都带宿主终态判据(实现门 P2-11)。
    expect(src).toContain("${memoryDistillJobs.status} IN ('done', 'failed', 'canceled')")
    expect(src).toContain("${intentSessions.status} = 'archived'")
    expect(src).toContain("${mcpRuntimeTestSessions.status} = 'ended'")
  })
})
