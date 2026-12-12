import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-359 W17 / AC-10: boot-orphan 的真实装配，两个引擎逐字同一条。
//
// 开这个文件时它锁的是「各自保留各自的历史形状」——SQLite 与 PostgreSQL 在**三件事**上不同：
// 记账时钟（墙上 vs 调用方传入）、companion 相对任务行的写入次序、以及终态化的判据松紧。
// AC-10 把恢复管理面合成一份实现之后这三条各自收敛到强的一侧，本文件的断言随之**不再分引擎**：
//   · 时钟 —— `Date.now()` 被 mock 成 `WALL_NOW`，而 `runningMs` / 事件时间戳必须仍是
//     `INPUT_NOW`。这个 spy 现在是**证据**：证明调用方传入的 `now` 被真的用上了，
//     同一行里的 `finishedAt` 与 `runningMs` 记的是同一个瞬间。
//   · 次序 —— companion 写在任务行之前，触发器看到的 `tasks.status` 两个引擎都还是 `running`。
//   · 判据 —— 终态化写回行数对不上就 `task-continuation-stale` 整笔回滚，SQLite 不再「写没写进去
//     都算成功」。
// Existing companion-record fields are opaque data; no domain decisions are exercised.
import { readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first, rawRows } from '@/platform/persistence/queryHelpers'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { canonicalJson } from '@agent-workflow/shared'
import { eq, sql } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import {
  DrizzleTaskExecutionIntentTerminalPersistence,
  terminalizeTaskExecutionIntentsUncheckedInTx,
} from '@/modules/task-execution/infrastructure/taskExecutionIntentTerminalPersistence'
import { attachAfterCommitEventPump } from '@/platform/events/committed/runtime'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

const scopedSpies = useScopedSpy()

// RFC-537: a test's pump rides on the database it publishes on; every attached pump is released after the test.
const pumpReleases: Array<() => void> = []
function attachTestPump(db: object, pump: Parameters<typeof attachAfterCommitEventPump>[1]): void {
  pumpReleases.push(attachAfterCommitEventPump(db, pump))
}
function releaseTestPumps(): void {
  for (const release of pumpReleases.splice(0)) release()
}

const ID = 'boot-orphan'
const INPUT_NOW = 1_700_000_000_200
const WALL_NOW = INPUT_NOW + 500
const FAILURE = 'boot-fixture-interrupted'

async function seed(db: PersistenceDb, state: 'pending' | 'claimed' = 'pending') {
  const { taskExecutionIntents, taskExecutionLineageOperationRecords } = tablesOf(db)
  const { committedEventFamilyCutovers } = tablesOf(db)
  await workflowFixture(db, { id: 'workflow-boot', name: 'workflow-boot', definition: '{}' })
  await taskFixture(db, {
    id: ID,
    name: ID,
    workflowId: 'workflow-boot',
    workflowSnapshot: '{}',
    workflowVersion: 1,
    repoPath: '/repo',
    worktreePath: '',
    baseBranch: 'main',
    branch: `task/${ID}`,
    status: 'running',
    inputs: '{}',
    startedAt: INPUT_NOW - 1_000,
    runningSince: INPUT_NOW - 100,
    runningMs: 50,
    lifecycleEventRevision: 4,
    executionLineageId: ID,
    lineageSlotPathJson: canonicalJson([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: ID, workflowRevision: 1 },
    ]),
  })
  await insertOne(db, taskExecutionIntents, {
    id: 'intent-boot',
    taskId: ID,
    kind: 'recovery',
    state,
    source: 'boot',
    requestHash: 'original-request',
    payloadJson: '{"original":true}',
    executionLineageId: ID,
    continuationSlotKey: 'original-slot',
    slotPathJson: '[]',
    expectedTaskRevision: 4,
    claimedEpoch: state === 'claimed' ? 7 : null,
    claimedAt: state === 'claimed' ? INPUT_NOW - 20 : null,
    createdAt: INPUT_NOW - 100,
    updatedAt: INPUT_NOW - 100,
  })
  await insertOne(db, taskExecutionLineageOperationRecords, {
    id: 'record-boot',
    recordKind: 'replay-decision',
    executionLineageId: ID,
    operationFamilyKey: 'original-family',
    operationGeneration: 2,
    requestHash: 'original-request',
    slotPathJson: '[]',
    slotPathDigest: 'original-digest',
    decisionState: 'actor-replay-authorized',
    replayAuthorizationId: 'opaque-original-ref',
    authorizationScopeJson: '{"original":true}',
    actorUserId: 'opaque-original-actor',
    authorizationSource: 'opaque-original-source',
    boundIntentId: 'intent-boot',
    recordRevision: 4,
    createdAt: INPUT_NOW - 100,
    updatedAt: INPUT_NOW - 100,
  })
  await db
    .update(committedEventFamilyCutovers)
    .set({ epoch: 7, changedAt: INPUT_NOW, changeRef: 'boot-companion-test' })
    .where(eq(committedEventFamilyCutovers.family, 'task-lifecycle'))
}

async function snapshot(db: PersistenceDb) {
  const { taskExecutionIntents, taskExecutionLineageOperationRecords, committedEvents } =
    tablesOf(db)
  const task = (await readTaskFixtures(db, { id: ID }))[0]
  const intent = await first(
    db.select().from(taskExecutionIntents).where(eq(taskExecutionIntents.id, 'intent-boot')),
  )
  const record = await first(
    db
      .select()
      .from(taskExecutionLineageOperationRecords)
      .where(eq(taskExecutionLineageOperationRecords.id, 'record-boot')),
  )
  if (task === undefined || intent === undefined || record === undefined) {
    throw new Error('boot companion fixture is incomplete')
  }
  return {
    task,
    intent,
    record,
    events: await db.select().from(committedEvents).orderBy(committedEvents.id),
  }
}

function terminalIntent(
  before: Awaited<ReturnType<typeof snapshot>>['intent'],
): Awaited<ReturnType<typeof snapshot>>['intent'] {
  return {
    ...before,
    state: 'failed',
    failureCode: FAILURE,
    completedAt: INPUT_NOW,
    updatedAt: INPUT_NOW,
  }
}

function terminalRecord(
  before: Awaited<ReturnType<typeof snapshot>>['record'],
): Awaited<ReturnType<typeof snapshot>>['record'] {
  return {
    ...before,
    decisionState: 'requires-actor',
    replayAuthorizationId: null,
    authorizationScopeJson: null,
    actorUserId: null,
    authorizationSource: null,
    boundIntentId: null,
    recordRevision: before.recordRevision + 1,
    updatedAt: INPUT_NOW,
  }
}

const bootInput = {
  taskId: ID,
  from: 'running',
  now: INPUT_NOW,
  failureCode: FAILURE,
  errorMessage: 'original boot interruption message',
} satisfies Parameters<
  ReturnType<
    typeof createTaskExecutionPersistence
  >['recoveryAdministration']['interruptBootOrphanTask']
>[0]

async function withWriteTrigger(
  harness: ProviderHarness,
  mode: 'observe-order' | 'skip-intent' | 'skip-record',
  run: () => Promise<void>,
) {
  const exclusive = harness.capabilities.isolation === 'exclusive'
  const table =
    mode === 'skip-record' ? 'task_execution_lineage_operation_records' : 'task_execution_intents'
  const trigger = 'rfc359_boot_companion_write'
  const observationTable = 'rfc359_boot_companion_observations'
  try {
    if (mode === 'observe-order') {
      await harness.executeFixtureDdl(
        `CREATE TABLE ${observationTable} (task_status text NOT NULL)`,
      )
    }
    const statement =
      mode === 'observe-order'
        ? `INSERT INTO ${observationTable} SELECT status FROM tasks WHERE id = NEW.task_id;`
        : ''
    if (exclusive) {
      await harness.executeFixtureDdl(`CREATE TRIGGER ${trigger}
        ${mode === 'observe-order' ? 'AFTER' : 'BEFORE'} UPDATE ON ${table}
        BEGIN ${mode === 'observe-order' ? statement : 'SELECT RAISE(IGNORE);'} END;`)
    } else {
      await harness.executeFixtureDdl(`CREATE FUNCTION ${trigger}() RETURNS trigger AS $$
        BEGIN ${statement} RETURN ${mode === 'observe-order' ? 'NEW' : 'NULL'}; END;
        $$ LANGUAGE plpgsql;`)
      await harness.executeFixtureDdl(`CREATE TRIGGER ${trigger}
        ${mode === 'observe-order' ? 'AFTER' : 'BEFORE'} UPDATE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION ${trigger}();`)
    }
    await run()
  } finally {
    await harness.executeFixtureDdl(
      exclusive
        ? `DROP TRIGGER IF EXISTS ${trigger}`
        : `DROP TRIGGER IF EXISTS ${trigger} ON ${table}`,
    )
    if (!exclusive) await harness.executeFixtureDdl(`DROP FUNCTION IF EXISTS ${trigger}()`)
    if (mode === 'observe-order')
      await harness.executeFixtureDdl(`DROP TABLE IF EXISTS ${observationTable}`)
  }
}

describeEachProvider(
  'RFC-359 boot-orphan complete composition keeps mechanism contracts',
  (harness) => {
    beforeEach(async () => {
      await seed(harness.db)
    })
    afterEach(() => {
      releaseTestPumps()
    })

    test('honours the caller clock, writes companions first and publishes after commit', async () => {
      const before = await snapshot(harness.db)
      const publications: Awaited<ReturnType<typeof snapshot>>[] = []
      attachTestPump(harness.db, {
        async publishNow() {
          publications.push(await snapshot(harness.db))
        },
        nudge() {},
      })
      await withWriteTrigger(harness, 'observe-order', async () => {
        const clock = scopedSpies.spy(Date, 'now').mockReturnValue(WALL_NOW)
        try {
          const won = await createTaskExecutionPersistence(harness.db, {
            workspacePresence: createFileWorkspacePresenceQueries(),
            terminalWorkspacePrune: neverPruneTerminalWorkspaces,
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            historyRestrictions: epoch2RuntimeTestPorts(harness.db).historyRestrictions,
            collaborationReads: o2Ports(harness.db).collaborationReads,
            activeUsers: o2Ports(harness.db).memberAdmission.activeUsers,
            recoveryEvents: o2Ports(harness.db).recoveryEvents,
          }).recoveryAdministration.interruptBootOrphanTask(bootInput)
          expect(won).toBe(true)
        } finally {
          clock.mockRestore()
        }
        const after = await snapshot(harness.db)
        // `Date.now()` 被 mock 成 WALL_NOW；两个引擎都必须无视它，用调用方传入的 INPUT_NOW。
        const sampledAt = INPUT_NOW
        expect(after.task).toEqual({
          ...before.task,
          status: 'interrupted',
          runningSince: null,
          runningMs: 50 + sampledAt - (INPUT_NOW - 100),
          finishedAt: INPUT_NOW,
          errorSummary: FAILURE,
          errorMessage: bootInput.errorMessage,
          lifecycleEventRevision: 5,
        })
        expect(after.intent).toEqual(terminalIntent(before.intent))
        expect(after.record).toEqual(terminalRecord(before.record))
        expect(after.events).toHaveLength(1)
        expect(JSON.parse(after.events[0]!.payloadJson)).toMatchObject({
          eventId: `task-lifecycle:${ID}:5`,
          occurredAt: new Date(sampledAt).toISOString(),
          payload: {
            taskId: ID,
            lifecycleRevision: 5,
            previousStatus: 'running',
            status: 'interrupted',
          },
        })
        expect(
          await rawRows(
            harness.db,
            sql`SELECT task_status FROM rfc359_boot_companion_observations`,
          ),
        ).toEqual([{ task_status: 'running' }])
        expect(publications).toEqual([after])
      })
    })

    test('a status-gate miss returns false without touching companion rows or publishing', async () => {
      const before = await snapshot(harness.db)
      let published = false
      attachTestPump(harness.db, {
        async publishNow() {
          published = true
        },
        nudge() {},
      })
      expect(
        await createTaskExecutionPersistence(harness.db, {
          workspacePresence: createFileWorkspacePresenceQueries(),
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(harness.db).historyRestrictions,
          collaborationReads: o2Ports(harness.db).collaborationReads,
          activeUsers: o2Ports(harness.db).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(harness.db).recoveryEvents,
        }).recoveryAdministration.interruptBootOrphanTask({ ...bootInput, from: 'pending' }),
      ).toBe(false)
      expect(await snapshot(harness.db)).toEqual(before)
      expect(published).toBe(false)
    })

    // AC-10 前：SQLite 走宽判据，被触发器吞掉的终态化**当成功**——任务落到 `interrupted`，
    // intent 却还留在 `pending`，事件照发。PostgreSQL 同一情形是 `task-continuation-stale`
    // 整笔回滚。这条现在两个引擎同一个结果。
    test.each(['skip-intent', 'skip-record'] as const)(
      'a swallowed %s write fails the whole boot recovery on both engines',
      async (mode) => {
        const before = await snapshot(harness.db)
        await withWriteTrigger(harness, mode, async () => {
          await expect(
            createTaskExecutionPersistence(harness.db, {
              workspacePresence: createFileWorkspacePresenceQueries(),
              terminalWorkspacePrune: neverPruneTerminalWorkspaces,
              humanGateOpen: composeHumanGateOpenParticipantFactory(),
              historyRestrictions: epoch2RuntimeTestPorts(harness.db).historyRestrictions,
              collaborationReads: o2Ports(harness.db).collaborationReads,
              activeUsers: o2Ports(harness.db).memberAdmission.activeUsers,
              recoveryEvents: o2Ports(harness.db).recoveryEvents,
            }).recoveryAdministration.interruptBootOrphanTask(bootInput),
          ).rejects.toMatchObject({
            code: 'task-continuation-stale',
            message:
              mode === 'skip-intent'
                ? `task '${ID}' active intents changed during terminalization`
                : "replay decision 'record-boot' changed during intent terminalization",
          })
          expect(await snapshot(harness.db)).toEqual(before)
        })
      },
    )

    test.each(['skip-intent', 'skip-record'] as const)(
      'the asynchronous companion retains its strict %s check on both engines',
      async (mode) => {
        const before = await snapshot(harness.db)
        await withWriteTrigger(harness, mode, async () => {
          const terminal = new DrizzleTaskExecutionIntentTerminalPersistence(harness.db)
          await expect(
            terminal.terminalize({
              taskId: ID,
              state: 'failed',
              failureCode: FAILURE,
              now: INPUT_NOW,
            }),
          ).rejects.toMatchObject({
            code: 'task-continuation-stale',
            message:
              mode === 'skip-intent'
                ? `task '${ID}' active intents changed during terminalization`
                : "replay decision 'record-boot' changed during intent terminalization",
          })
          expect(await snapshot(harness.db)).toEqual(before)
        })
      },
    )
  },
)

// RFC-359：同步孪生 `terminalizeTaskExecutionIntentsTx`（`sqliteTerminalizeExecutionIntent.ts`）
// 已退役——它在 src 侧从来只有转出、没有调用方，生产的启动收割走的是中立的
// `terminalizeTaskExecutionIntentsUncheckedInTx`（宽判据那一支，与它逐字同义）。
// 原来这一段叫「native boot companion remains synchronous」，锁的是**实现机制**（同步返回
// `void`、跑在调用方的 `dbTxSync` 体里）；机制退役，判据跟着搬到中立口上，并且从只验 SQLite
// 变成两个引擎各跑一遍。承重的三件事一件没少：**按 epoch 选行**（6 选不中、7 选得中）、
// **完整行投影**（intent 与 replay 决定都落到终态形状）、**与调用方事务同生共死**。
describeEachProvider('RFC-359 boot companion writes inside the caller transaction', (harness) => {
  beforeEach(async () => {
    await seed(harness.db, 'claimed')
  })

  test('selects by epoch, projects complete rows and stays invisible until the caller commits', async () => {
    const before = await snapshot(harness.db)
    // epoch 6 选不中这条 claimed=7 的 intent：一行都不该动。
    await harness.session.transaction(
      async (tx) =>
        await terminalizeTaskExecutionIntentsUncheckedInTx(tx, {
          taskId: ID,
          state: 'failed',
          failureCode: FAILURE,
          now: INPUT_NOW,
          claimedOwnerEpoch: 6,
        }),
    )
    expect(await snapshot(harness.db)).toEqual(before)

    await harness.session.transaction(async (tx) => {
      await terminalizeTaskExecutionIntentsUncheckedInTx(tx, {
        taskId: ID,
        state: 'failed',
        failureCode: FAILURE,
        now: INPUT_NOW,
        claimedOwnerEpoch: 7,
      })
      const { taskExecutionIntents, taskExecutionLineageOperationRecords } = tablesOf(tx)
      // 同一笔事务里读得到自己的写入。
      expect(await first(tx.select().from(taskExecutionIntents))).toEqual(
        terminalIntent(before.intent),
      )
      expect(await first(tx.select().from(taskExecutionLineageOperationRecords))).toEqual(
        terminalRecord(before.record),
      )
    })
    const after = await snapshot(harness.db)
    expect(after.task).toEqual(before.task)
    expect(after.intent).toEqual(terminalIntent(before.intent))
    expect(after.record).toEqual(terminalRecord(before.record))
    expect(after.events).toEqual([])
  })

  test('an outer transaction rolls back all companion rows and retains its error', async () => {
    const before = await snapshot(harness.db)
    const sentinel = new Error('outer boot recovery transaction failed')
    await expect(
      harness.session.transaction(async (tx) => {
        await terminalizeTaskExecutionIntentsUncheckedInTx(tx, {
          taskId: ID,
          state: 'failed',
          failureCode: FAILURE,
          now: INPUT_NOW,
        })
        throw sentinel
      }),
    ).rejects.toBe(sentinel)
    expect(await snapshot(harness.db)).toEqual(before)
  })
})
