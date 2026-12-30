import { noTaskFails } from './helpers/jobOutcomes'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { NO_CODE_HOST_ANSWER } from './helpers/driveParticipants'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
import {
  nodeRunFixture,
  patchNodeRunFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { bootImplementation, bootDeclaration, expectBootOrder } from './helpers/daemonProgramSource'
// RFC-359 W3-T4（P0-3 / P0-4）—— daemon 启动期的任务执行恢复四步，两个引擎各跑一遍。
//
// dual-provider-parity-audit-2026-09-04 P0-3：boot 恢复四步只在 cli/start.ts 的 SQLite 分支里，
// PostgreSQL 分支在 servePostgresqlDaemon 的永不返回 Promise 之后到不了——PG 上重启一次 daemon，
// 上一代在跑的任务 / node_run 永久停在 running，owner 永远 claimed，此后任何启动 / 继续恒 409。
// 四步现在是 composition/bootRecovery.ts 一份序列，两个 daemon 入口都调它；这里用「上一代 daemon
// 认领并跑到一半、进程已死」的真实形状在两个引擎上各验一遍，并锁两个入口的顺序。
// 单笔意图异常只延后所属任务，读库失败和进程屏障仍须终止启动。
import { TaskExecutionError } from '@/modules/task-execution/application/taskExecutionError'

import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createProviderTaskExecutionModule,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import {
  createDaemonRecoveryAuthorityProof,
  runTaskExecutionBootRecovery,
} from '@/modules/task-execution/composition/bootRecovery'
import {
  createRuntimeSessionLeaseOperations,
  createTaskExecutionPersistence,
} from '@/modules/task-execution/composition/taskExecutionPersistence'
import {
  canonicalJson,
  type CanonicalContinuationRequest,
  type LineageSlot,
} from '@/modules/task-execution/domain/executionIntent'
import { reconcileDeadRunningRuns } from '@/modules/task-execution/infrastructure/local/deadRunReconcile'
import { listRecoveryEventsForTask } from '@/modules/task-execution/application/recovery/recoveryEvents'
import { describeEachProvider } from './helpers/eachProvider'
import { createLocalBootExecutionRecoveryFactory } from '@/modules/task-execution/composition/localBootExecutionRecovery'
import { submitIntent } from './helpers/continuationAdmission'

const rootPath = (taskId: string): readonly LineageSlot[] => [
  { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: 1 },
]

function continuation(taskId: string): CanonicalContinuationRequest {
  return {
    taskId,
    kind: 'launch',
    source: 'rest',
    actorUserId: 'actor-1',
    expectedTaskRevision: 1,
    scope: {
      executionLineageId: taskId,
      continuationSlotKey: `${taskId}:root`,
      slotPath: rootPath(taskId),
      operationGeneration: 0,
    },
    payload: { v: 1 },
  }
}

async function seedRunningTask(db: PersistenceDb, taskId: string): Promise<string> {
  const snapshot = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: `rfc359-w3-t4-${taskId}`,
    description: '',
    definition: snapshot,
    version: 1,
    schemaVersion: 2,
  })
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId: `wf_${taskId}`,
    workflowSnapshot: snapshot,
    workflowVersion: 1,
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now() - 1_000,
    executionLineageId: taskId,
    lineageSlotPathJson: canonicalJson(rootPath(taskId)),
  })
  const runId = ulid()
  // 上一代 daemon 的子进程已随它一起死了：pid 为空 ⇒ 收割器判 no-pid，直接翻 interrupted。
  await nodeRunFixture(db, {
    id: runId,
    taskId,
    nodeId: 'worker',
    status: 'running',
    retryIndex: 0,
    iteration: 0,
    startedAt: Date.now() - 1_000,
  })
  return runId
}

/** 上一代 daemon（gen-old）认领了任务并挂上 runtime，然后整个进程被 SIGKILL。 */
async function crashPreviousDaemon(db: PersistenceDb, taskId: string) {
  const persistence = createTaskExecutionPersistence(db, {
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  })
  const previous = createProviderTaskExecutionModule({
    daemonGeneration: `gen-old-${ulid()}`,
    persistence,
  })
  const intentId = `intent_${ulid()}`
  await submitIntent(db, { request: continuation(taskId), intentId })
  const claimed = await previous.claimPersisted({ intentId })
  previous.claimGate.leave(claimed.permit)
  return { persistence, intentId, previousGeneration: previous.daemonGeneration }
}

const silentLog = { info: () => {}, warn: () => {} }

describeEachProvider('RFC-359 W3-T4 —— boot 恢复四步（P0-3 / P0-4）', (harness) => {
  test('boot keeps the failed orphan owner fenced while processing its sibling', async () => {
    const { db } = harness
    await seedRunningTask(db, 'bad')
    const { persistence } = await crashPreviousDaemon(db, 'bad')
    await seedRunningTask(db, 'healthy')
    await crashPreviousDaemon(db, 'healthy')
    const operations = persistence.recoveryAdministration
    const boot = (failure: Error) =>
      runTaskExecutionBootRecovery({
        recoveryEffects: createLocalBootExecutionRecoveryFactory(),
        persistence: {
          recovery: persistence.recovery,
          recoveryAdministration: {
            ...operations,
            async interruptBootOrphanTask(input) {
              if (input.taskId === 'bad') throw failure
              return operations.interruptBootOrphanTask(input)
            },
          },
        },
        runtimeSessionLeases: createRuntimeSessionLeaseOperations(db),
        codeHostProbe: NO_CODE_HOST_ANSWER,
        lockProof: createDaemonRecoveryAuthorityProof({
          acquiredAt: Date.now(),
          receiptDigest: 'startup-lease-receipt',
          daemonGeneration: 'gen-new',
        }),
        log: silentLog,
      })
    const report = await boot(new TaskExecutionError('task-continuation-stale', 'stale intent'))
    expect(report.finalization.deferredTaskIds).toEqual(['bad'])
    expect(report.finalization.releasedTaskIds).toEqual(['healthy'])
    expect(report.reap.runs).toBe(2)
    expect((await persistence.ownership.read('bad'))?.state).toBe('revoked')
    const unavailable = new Error('database unavailable')
    await expect(boot(unavailable)).rejects.toBe(unavailable)
  })

  test('P0-3 实际启动恢复调用释放前代 owner，持久终态后新意图可继续认领', async () => {
    const db = harness.db
    const taskId = `w3t4_${ulid()}`
    const runId = await seedRunningTask(db, taskId)
    const { persistence, intentId } = await crashPreviousDaemon(db, taskId)
    const previousOwner = await persistence.ownership.read(taskId)
    expect(previousOwner?.state).toBe('claimed')
    const daemonGeneration = `gen-new-${ulid()}`

    // Do not consume a report here. A missing historical root call must fail
    // on the real durable state, not on reading a property from undefined.
    await runTaskExecutionBootRecovery({
      recoveryEffects: createLocalBootExecutionRecoveryFactory(),
      persistence,
      runtimeSessionLeases: createRuntimeSessionLeaseOperations(db),
      codeHostProbe: NO_CODE_HOST_ANSWER,
      lockProof: createDaemonRecoveryAuthorityProof({
        acquiredAt: Date.now(),
        receiptDigest: 'startup-lease-receipt',
        daemonGeneration,
      }),
      log: silentLog,
    })
    const recoveredOwner = await persistence.ownership.read(taskId)
    expect(recoveredOwner?.state).toBe('released')
    const { nodeRuns, taskExecutionIntents } = tablesOf(db)
    const recoveredTask = (await readTaskFixtures(db, { id: taskId }))[0]!
    expect(recoveredTask.status).toBe('interrupted')
    expect((await db.select().from(nodeRuns).where(eq(nodeRuns.id, runId)))[0]?.status).toBe(
      'interrupted',
    )
    expect(
      (await db.select().from(taskExecutionIntents).where(eq(taskExecutionIntents.id, intentId)))[0]
        ?.state,
    ).toBe('failed')

    const successor = createProviderTaskExecutionModule({ daemonGeneration, persistence })
    const nextIntentId = `intent_${ulid()}`
    await submitIntent(db, {
      request: {
        ...continuation(taskId),
        kind: 'resume',
        expectedTaskRevision: recoveredTask.lifecycleEventRevision,
      },
      intentId: nextIntentId,
    })
    const next = await successor.claimPersisted({ intentId: nextIntentId })
    successor.claimGate.leave(next.permit)
    expect(next.token.epoch).toBe(previousOwner!.epoch + 1)
    expect((await persistence.ownership.read(taskId))?.state).toBe('claimed')
  })

  test('P0-4 前代 owner 已真实撤销时，周期回收仍写入任务和节点终态', async () => {
    const db = harness.db
    const taskId = `w3t4_${ulid()}`
    const runId = await seedRunningTask(db, taskId)
    const { persistence } = await crashPreviousDaemon(db, taskId)
    await patchNodeRunFixture(db, { id: runId }, { pid: 999 })
    const { nodeRuns } = tablesOf(db)
    // Only prepare runs: the actual previous owner becomes revoked while the
    // old running task/run are left for the periodic recovery command itself.
    await persistence.recovery.prepare({
      lockProof: createDaemonRecoveryAuthorityProof({
        acquiredAt: Date.now(),
        receiptDigest: 'startup-lease-receipt',
        daemonGeneration: `gen-new-${ulid()}`,
      }),
    })
    expect((await persistence.ownership.read(taskId))?.state).toBe('revoked')
    const result = await reconcileDeadRunningRuns({
      operations: persistence.recoveryAdministration,
      taskFailed: noTaskFails,
      graceMs: 0,
      now: Date.now(),
      probeProcessAlive: () => false,
      taskHasDriver: () => false,
    })
    const state = {
      reapedRuns: result.reapedRuns,
      reapedTasks: result.reapedTasks,
      taskStatus: (await readTaskFixtures(db, { id: taskId }))[0]?.status,
      runStatus: (await db.select().from(nodeRuns).where(eq(nodeRuns.id, runId)))[0]?.status,
      ownerState: (await persistence.ownership.read(taskId))?.state,
    }
    expect(state).toEqual({
      reapedRuns: [runId],
      reapedTasks: [taskId],
      taskStatus: 'interrupted',
      runStatus: 'interrupted',
      ownerState: 'revoked',
    })
    expect(
      (await listRecoveryEventsForTask(persistence.recoveryAdministration, taskId)).some(
        (event) => event.kind === 'periodic-reap',
      ),
    ).toBe(true)
  })

  test('上一代 daemon 崩溃后：owner 撤销并释放、任务 / node_run 翻 interrupted、意图 failed', async () => {
    const db = harness.db
    const taskId = `w3t4_${ulid()}`
    const runId = await seedRunningTask(db, taskId)
    const { persistence, intentId } = await crashPreviousDaemon(db, taskId)
    expect((await persistence.ownership.read(taskId))?.state).toBe('claimed')

    const report = await runTaskExecutionBootRecovery({
      recoveryEffects: createLocalBootExecutionRecoveryFactory(),
      persistence,
      runtimeSessionLeases: createRuntimeSessionLeaseOperations(db),
      codeHostProbe: NO_CODE_HOST_ANSWER,
      lockProof: createDaemonRecoveryAuthorityProof({
        acquiredAt: Date.now(),
        receiptDigest: 'startup-lease-receipt',
        daemonGeneration: `gen-new-${ulid()}`,
      }),
      log: silentLog,
    })
    expect(report.revokedTaskIds).toEqual([taskId])
    expect(report.reap).toEqual({ tasks: 1, runs: 1 })
    expect(report.finalization.releasedTaskIds).toEqual([taskId])
    expect(report.finalization.outcomeUnknownTaskIds).toEqual([])

    const owner = await persistence.ownership.read(taskId)
    expect(owner?.state).toBe('released')
    const { nodeRuns, taskExecutionIntents, taskExecutionOwners } = tablesOf(db)
    const task = (await readTaskFixtures(db, { id: taskId }))[0]!
    expect(task.status).toBe('interrupted')
    expect(task.errorSummary).toBe('daemon-restart')
    const run = (await db.select().from(nodeRuns).where(eq(nodeRuns.id, runId)))[0]!
    expect(run.status).toBe('interrupted')
    const intent = (
      await db.select().from(taskExecutionIntents).where(eq(taskExecutionIntents.id, intentId))
    )[0]!
    expect(intent.state).toBe('failed')
    // 孤儿收割（第二步）先把该任务的活动意图终结成 daemon-restart；finalize 的 releaseRecovered 只标
    // 尚未终结的意图，所以这里两个引擎都是 daemon-restart（rfc328 黄金锁里没有收割步才是 -recovered）。
    expect(intent.failureCode).toBe('daemon-restart')
    // P0-4 的根因随之消失：owner 已 released，此后的启动 / 继续 / 周期修复不再撞 ownerless 围栏。
    const ownerRow = (
      await db.select().from(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId))
    )[0]!
    expect(ownerRow.recoveryCode).toBe('daemon-restart-recovered')
  })

  test('本代 daemon 自己的 owner 不被同一世代的恢复撤销（世代围栏在 prepare 一步）', async () => {
    const db = harness.db
    const taskId = `w3t4_${ulid()}`
    await seedRunningTask(db, taskId)
    const { persistence, previousGeneration } = await crashPreviousDaemon(db, taskId)
    // 真实 boot 里不存在「同世代却已 claimed」的 owner（世代按进程铸）；围栏本身只在撤销一步判，
    // 后续三步对同世代 owner 的行为是 P0-4 记录的 ownerless 围栏差异，不在这里断言。
    const preparation = await persistence.recovery.prepare({
      lockProof: createDaemonRecoveryAuthorityProof({
        acquiredAt: Date.now(),
        receiptDigest: 'startup-lease-receipt',
        daemonGeneration: previousGeneration,
      }),
    })
    expect(preparation.revokedTaskIds).toEqual([])
    expect((await persistence.ownership.read(taskId))?.state).toBe('claimed')
  })

  test('没有孤儿时四步都是 no-op', async () => {
    const db = harness.db
    const persistence = createTaskExecutionPersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: o2Ports(db).collaborationReads,
      activeUsers: o2Ports(db).memberAdmission.activeUsers,
      recoveryEvents: o2Ports(db).recoveryEvents,
    })
    const report = await runTaskExecutionBootRecovery({
      recoveryEffects: createLocalBootExecutionRecoveryFactory(),
      persistence,
      runtimeSessionLeases: createRuntimeSessionLeaseOperations(db),
      codeHostProbe: NO_CODE_HOST_ANSWER,
      lockProof: createDaemonRecoveryAuthorityProof({
        acquiredAt: Date.now(),
        receiptDigest: 'startup-lease-receipt',
        daemonGeneration: `gen-new-${ulid()}`,
      }),
      log: silentLog,
    })
    expect(report).toMatchObject({
      revokedTaskIds: [],
      reap: { tasks: 0, runs: 0 },
      repairedRuntimeLeases: 0,
      finalization: { releasedTaskIds: [], outcomeUnknownTaskIds: [] },
    })
  })
})

test('both provider recovery bindings follow skill gates and precede task deletion before listening', () => {
  const cli = resolve(import.meta.dir, '..', 'src', 'bootstrap')
  expectBootOrder(['skill-availability-gate', 'task-execution-recovery', 'task-delete-recovery'])
  expect(bootDeclaration('task-execution-recovery')).toMatchObject({
    phase: 'execution-recovery',
    failure: 'fail-closed',
  })
  for (const [file, database] of [['daemonApplication.ts', 'input.db']] as const) {
    const source = /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(file)
      ? readDaemonGraphSource()
      : readFileSync(resolve(cli, file), 'utf8')
    expect(bootImplementation(source, 'task-execution-recovery')).toContain(
      'runTaskExecutionBootRecovery({',
    )
    // RFC-402 / RFC-633: delete recovery receives the daemon-scope permit registry and the statistics deletion participant;
    // RFC-671: and the application's tasks-list topic before it.
    expect(
      bootImplementation(source, 'task-delete-recovery')
        .replace(/\/\/[^\n]*/g, '')
        .replace(/\s/g, ''),
    ).toContain(
      `recoverInterruptedTaskDeletes({db:${database},executionPermits:taskExecutionProvider.executionPermits,effects:input.taskDeletionEffects,collaboration:createTaskDeletionCollaborationParticipantInTx,tasksList:realtimeTopics.tasksList,observation:statistics.deletion,log,})`,
    )
    expect(source).not.toContain('createExclusiveDaemonLockProof(')
  }
})
