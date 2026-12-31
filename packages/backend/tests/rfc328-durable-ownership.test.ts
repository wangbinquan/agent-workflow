import { NO_CODE_HOST_ANSWER } from './helpers/driveParticipants'
import { testExecutionPermits } from './helpers/executionPermits'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/composition'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
import {
  nodeRunFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  readNodeRunFixtures,
  readNodeRunOutputFixtures,
  readTaskFixtures,
  taskFixture,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first as firstRow } from '@/platform/persistence/queryHelpers'
import {
  createDrizzleTaskArchiveMaintenanceCommand,
  createFileTaskArchiveContent,
} from '@/modules/task-execution/composition/taskArchiveMaintenance'
// RFC-328 core correctness matrix. These fixtures use the real migration and the
// provider-neutral persistence adapters; no clock sleeps or process-global task
// map is involved.
//
// RFC-359 AC-6 —— 双引擎。整份用例此前钉死在 `createInMemoryDb(MIGRATIONS)` 上，锁的
// 因此只是 bun:sqlite 那一半；RFC-359 把持久化统一到中立实现之后，同一段断言两个引擎
// 都该成立，于是改走 `describeEachProvider`。
//
// **注意 `seedTask` 为什么显式写 `executionLineageId` / `lineageSlotPathJson`**：
// SQLite 上这两列由触发器 `rfc328_tasks_lineage_after_insert` 回填，PostgreSQL **按设计
// 没有对应触发器**——派生搬进了应用层（`application/buildNodeRunMintRecord.ts`，那里的
// 注释记着裁决：触发器只属于一种方言，用 plpgsql 再写一份等于把「一条规则写两遍」从一个
// 引擎变成两个）。所以直接插 `tasks` 的夹具必须自己把两列写全，两个引擎才同一个起点。

import { describe, expect, test } from 'bun:test'
import { and, eq, isNull } from 'drizzle-orm'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { submitCanonicalTaskExecutionIntent } from '@/modules/task-execution/infrastructure/taskContinuationAdmission'
import { DrizzleTerminalMaintenancePersistence } from '@/modules/task-execution/infrastructure/terminalMaintenancePersistence'
import {
  createExclusiveDaemonLockProof,
  createVerifiedOutcomeUnknownClosure,
  createVerifiedStopProof,
  decideOwnerTransition,
  ownershipTuple,
} from '@/modules/task-execution/domain/ownership'
import { DrizzleTaskExecutionRecoveryPersistence } from '@/modules/task-execution/infrastructure/taskExecutionRecovery'
import {
  DrizzleTaskOwnershipPersistence,
  revokeExactOwnerInTx,
} from '@/modules/task-execution/infrastructure/taskOwnershipPersistence'
import {
  assertTaskOwnerTx,
  withTaskExecutionWrite,
} from '@/modules/task-execution/infrastructure/ownedTaskExecution'
import { closeOutcomeUnknownAndRelease } from '@/modules/task-execution/infrastructure/effectQuiescence'
import {
  aggregateEffectOutcome,
  canonicalResourceKeySet,
  operationFamilyKey,
  requestHash,
} from '@/modules/task-execution/domain/executionEffect'
import {
  canonicalJson,
  mayAuthorizeReplay,
  type CanonicalContinuationRequest,
  type LineageSlot,
} from '@/modules/task-execution/domain/executionIntent'
import { recoverInterruptedTaskDeletes } from '@/modules/task-execution/infrastructure/taskDeleteRecovery'
import { recordedLog } from './helpers/recordedLog'
import { createTaskExecutionContext } from '@/modules/task-execution/application/taskExecutionContext'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { createLocalEffectAttemptObserver } from '@/modules/task-execution/application/localEffectObserver'
import { DrizzleTaskExecutionEffectPersistence } from '@/modules/task-execution/infrastructure/taskExecutionEffectPersistence'
import { buildCodeHostRecoveryDescriptor } from '@/modules/task-execution/domain/codeHostRecovery'
import { describeEachProvider } from './helpers/eachProvider'
import { composeStandaloneTaskDeletionEffects } from './helpers/standaloneTaskDeletionEffects'
import { createTaskExecutionTestModule } from './helpers/taskExecutionModule'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { testTasksListRealtimeTopic } from './helpers/realtimeTopics'
import { NO_DELETION_STATISTICS } from './helpers/taskDeletionStatistics'
import { submitIntent } from './helpers/continuationAdmission'

const rootPath = (taskId: string): readonly LineageSlot[] => [
  { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: 1 },
]

async function seedTask(
  database: PersistenceDb,
  taskId: string,
  status: 'pending' | 'done' = 'pending',
): Promise<void> {
  await taskFixture(database, {
    id: taskId,
    name: taskId,
    workflowId: 'workflow-rfc328',
    workflowSnapshot: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
    workflowVersion: 1,
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status,
    inputs: '{}',
    startedAt: 1,
    finishedAt: status === 'done' ? 2 : null,
    executionLineageId: taskId,
    lineageSlotPathJson: canonicalJson(rootPath(taskId)),
  })
}

function continuation(
  taskId: string,
  kind: CanonicalContinuationRequest['kind'] = 'launch',
  generation = 0,
): CanonicalContinuationRequest {
  return {
    taskId,
    kind,
    source: kind === 'launch' ? 'rest' : 'mcp',
    actorUserId: 'actor-1',
    expectedTaskRevision: 1,
    scope: {
      executionLineageId: taskId,
      continuationSlotKey: `${taskId}:root`,
      slotPath: rootPath(taskId),
      operationGeneration: generation,
    },
    payload: { v: 1 },
  }
}

/**
 * RFC-359 —— effect 准备 / 结算走**中立**持久化。
 *
 * 原来这里调的是 `<module>.effects.prepareAndAcquire(...)` / `.settle(...)`，那是
 * `SqliteTaskExecutionEffectStore` 里两处 `withOwnedTaskTx`（账本
 * `rfc359-sync-transaction-highwater` 的一条）。它们 src 侧零调用方——生产走
 * `TaskExecutionPersistence['effects']`，即中立的 `DrizzleTaskExecutionEffectPersistence`
 * （`gateContinuationEffectPersistence.ts` 的两处 await 就是它）；挡着它们的只有测试夹具。
 * 两侧入参逐字相同（只少一个 `db`）、返回结构相同，所以夹具是**平移**不是改写。
 */
function effectsOf(db: PersistenceDb): DrizzleTaskExecutionEffectPersistence {
  return new DrizzleTaskExecutionEffectPersistence(db)
}

describeEachProvider('RFC-328 归属与持久执行（双引擎）', (harness) => {
  describe('RFC-328 ownership domain and durable owner adapter', () => {
    test('continuation admission compares migrated lineage JSON semantically', async () => {
      const database = harness.db
      await seedTask(database, 'task-migrated-lineage')
      // SQLite json_object() preserves this insertion order. The application
      // encoder sorts keys, so a raw-string comparison would reject the same
      // lineage after migration and break every manual continuation.
      await patchTaskFixture(
        database,
        { id: 'task-migrated-lineage' },
        {
          lineageSlotPathJson:
            '[{"stableNodeKey":"task-root","frozenOccurrenceKey":"task-migrated-lineage","workflowRevision":1}]',
        },
      )

      expect(
        (
          await submitIntent(database, {
            request: continuation('task-migrated-lineage', 'resume', 1),
            intentId: 'intent-migrated-lineage',
          })
        ).state,
      ).toBe('pending')
    })

    test('transition oracle never reuses an epoch and timeout alone cannot take over', () => {
      expect(decideOwnerTransition({ current: 'absent', operation: 'initial-claim' })).toEqual({
        from: 'absent',
        to: 'claimed',
        incrementsEpoch: true,
      })
      expect(decideOwnerTransition({ current: 'claimed', operation: 'takeover' })).toBeNull()
      expect(decideOwnerTransition({ current: 'revoked', operation: 'takeover' })).toEqual({
        from: 'revoked',
        to: 'claimed',
        incrementsEpoch: true,
      })
      expect(decideOwnerTransition({ current: 'released', operation: 'initial-claim' })).toEqual({
        from: 'released',
        to: 'claimed',
        incrementsEpoch: true,
      })
    })

    test('one pending intent has one winner; a revoked epoch writes zero domain rows', async () => {
      const database = harness.db
      await seedTask(database, 'task-owner')
      const module = createTaskExecutionTestModule('daemon-owner')
      const submitted = await submitIntent(database, {
        request: continuation('task-owner'),
        intentId: 'intent-owner-1',
        now: 10,
      })
      const claimed = await module.claim({ db: database, intentId: submitted.intentId, now: 11 })
      module.claimGate.leave(claimed.permit)

      await expect(
        module.claim({ db: database, intentId: submitted.intentId, now: 12 }),
      ).rejects.toEqual(expect.objectContaining({ code: 'task-execution-owner-conflict' }))
      const before = (await module.ownershipFor(database).read('task-owner'))!
      await revokeExactOwnerInTx(database, {
        owner: ownershipTuple(claimed.token),
        expectedRevision: before.revision,
        now: 13,
      })
      // The fence every worker write takes first (`fenceTaskWrite` with an execution context, `ownedTaskExecution.ts`).
      // RFC-733: this used to go through `withOwnedTaskWrite`, a wrapper production had stopped using.
      await expect(
        withTaskExecutionWrite(database, async (tx) => {
          await assertTaskOwnerTx(tx, claimed.token, 14)
          await patchTaskFixture(tx, { id: 'task-owner' }, { errorSummary: 'stale-write' })
        }),
      ).rejects.toEqual(expect.objectContaining({ code: 'task-execution-stale-owner' }))
      expect(
        (
          await readTaskFixtures(database).then((rows) =>
            rows.map((row) => ({ value: row.errorSummary })),
          )
        )[0]?.value,
      ).toBeNull()

      const revoked = (await module.ownershipFor(database).read('task-owner'))!
      await new DrizzleTaskOwnershipPersistence(database).releaseAfterStop({
        token: claimed.token,
        intentId: submitted.intentId,
        proof: createVerifiedStopProof({
          taskId: 'task-owner',
          ownerRevision: revoked.revision,
          epoch: claimed.token.epoch,
          evidenceDigest: 'reaped-owner-epoch-1',
          verifiedAt: 15,
        }),
        now: 15,
      })
      const nextIntent = await submitIntent(database, {
        request: continuation('task-owner', 'resume', 1),
        intentId: 'intent-owner-2',
        now: 16,
      })
      const successor = await module.claim({ db: database, intentId: nextIntent.intentId, now: 17 })
      module.claimGate.leave(successor.permit)
      expect(successor.token.epoch).toBe(claimed.token.epoch + 1)
    })
  })

  describe('RFC-328 exact-token runtime registry', () => {
    test('sticky stop closes both stop-first and attach-first claim windows', async () => {
      const database = harness.db
      await seedTask(database, 'task-stop-first')
      await seedTask(database, 'task-attach-first')
      const module = createTaskExecutionTestModule('daemon-runtime')

      const firstIntent = await submitIntent(database, {
        request: continuation('task-stop-first'),
        intentId: 'intent-stop-first',
      })
      const first = await module.claim({ db: database, intentId: firstIntent.intentId })
      const firstTicket = module.runtimeRegistry.requestStop(first.token, 'cancel-before-attach')
      const firstController = new AbortController()
      expect(
        module.runtimeRegistry.tryAttach({
          token: first.token,
          intentId: first.intentId,
          permit: first.permit,
          controller: firstController,
        }),
      ).toBe('rejected-stopped')
      expect(firstController.signal.aborted).toBe(true)
      module.claimGate.leave(first.permit)
      expect((await module.runtimeRegistry.awaitStopped(firstTicket)).kind).toBe('released')

      const secondIntent = await submitIntent(database, {
        request: continuation('task-attach-first'),
        intentId: 'intent-attach-first',
      })
      const second = await module.claim({ db: database, intentId: secondIntent.intentId })
      const secondController = new AbortController()
      expect(
        module.runtimeRegistry.tryAttach({
          token: second.token,
          intentId: second.intentId,
          permit: second.permit,
          controller: secondController,
        }),
      ).toBe('attached')
      module.claimGate.leave(second.permit)
      const secondTicket = module.runtimeRegistry.requestStop(second.token, 'cancel-after-attach')
      expect(secondController.signal.aborted).toBe(true)
      expect(
        module.runtimeRegistry.release({ token: second.token, controller: secondController }),
      ).toMatchObject({ kind: 'released' })
      module.runtimeRegistry.settle(second.token)
      expect((await module.runtimeRegistry.awaitStopped(secondTicket)).kind).toBe('released')
    })

    test('module disposal seals admission, drains permits, and stops exact handles', async () => {
      const database = harness.db
      await seedTask(database, 'task-module-dispose')
      const module = createTaskExecutionTestModule('daemon-module-dispose')
      const intent = await submitIntent(database, {
        request: continuation('task-module-dispose'),
        intentId: 'intent-module-dispose',
      })
      const claim = await module.claim({ db: database, intentId: intent.intentId })
      const controller = new AbortController()
      expect(
        module.runtimeRegistry.tryAttach({
          token: claim.token,
          intentId: claim.intentId,
          permit: claim.permit,
          controller,
        }),
      ).toBe('attached')
      module.claimGate.leave(claim.permit)

      const tickets = await module.dispose('test-daemon-dispose')
      expect(tickets).toHaveLength(1)
      expect(controller.signal.aborted).toBe(true)
      expect(() => module.claimGate.enter()).toThrow(
        expect.objectContaining({ code: 'task-execution-shutting-down' }),
      )
      expect(module.runtimeRegistry.release({ token: claim.token, controller })).toMatchObject({
        kind: 'released',
      })
      module.runtimeRegistry.settle(claim.token)
      expect((await module.runtimeRegistry.awaitStopped(tickets[0]!)).kind).toBe('released')
    })

    test('provider-session pause is reversible while terminal disposal stays sealed', async () => {
      const database = harness.db
      await seedTask(database, 'task-module-pause')
      const module = createTaskExecutionTestModule('daemon-module-pause')
      const intent = await submitIntent(database, {
        request: continuation('task-module-pause'),
        intentId: 'intent-module-pause',
      })
      const claim = await module.claim({ db: database, intentId: intent.intentId })
      const controller = new AbortController()
      expect(
        module.runtimeRegistry.tryAttach({
          token: claim.token,
          intentId: claim.intentId,
          permit: claim.permit,
          controller,
        }),
      ).toBe('attached')
      module.claimGate.leave(claim.permit)

      const tickets = await module.pause('provider-session-paused')
      expect(tickets).toHaveLength(1)
      expect(controller.signal.aborted).toBe(true)
      expect(() => module.claimGate.enter()).toThrow(
        expect.objectContaining({
          code: 'task-execution-shutting-down',
          message: 'task execution admission is paused for provider-session freeze',
        }),
      )

      expect(module.runtimeRegistry.release({ token: claim.token, controller })).toMatchObject({
        kind: 'released',
      })
      module.runtimeRegistry.settle(claim.token)
      await module.runtimeRegistry.awaitStopped(tickets[0]!)
      module.resume()
      const reopened = module.claimGate.enter()
      module.claimGate.leave(reopened)
    })
  })

  describe('RFC-328 logical effect, fence, watermark and unknown closure', () => {
    test('local effect generations follow their own retained family, not the task continuation count', async () => {
      const database = harness.db
      await seedTask(database, 'task-local-generation')
      const module = createTaskExecutionTestModule('daemon-local-generation')
      const intent = await submitIntent(database, {
        request: continuation('task-local-generation', 'resume', 7),
        intentId: 'intent-local-generation',
      })
      const claim = await module.claim({ db: database, intentId: intent.intentId })
      module.claimGate.leave(claim.permit)
      const context = createTaskExecutionContext({
        intentId: intent.intentId,
        token: claim.token,
        persistence: createTaskExecutionPersistence(database, {
          terminalWorkspacePrune: neverPruneTerminalWorkspaces,
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          historyRestrictions: epoch2RuntimeTestPorts(database).historyRestrictions,
          collaborationReads: o2Ports(database).collaborationReads,
          activeUsers: o2Ports(database).memberAdmission.activeUsers,
          recoveryEvents: o2Ports(database).recoveryEvents,
        }),
      })
      // RFC-359 W10：此前这里 import 的是 `infrastructure/sqliteLocalEffectObserver`——一份**零生产
      // 调用方**的同步孪生，于是这条判据锁的从来不是生产在跑的那份。改指中立实现（生产路径
      // `public/participants.ts` 转出的就是它），并在
      // `rfc359-w10-effect-observer-conformance.test.ts` 里补了同一判据的双引擎版本。
      const prepare = () =>
        createLocalEffectAttemptObserver({
          persistence: new DrizzleTaskExecutionEffectPersistence(database),
          taskId: 'task-local-generation',
          kind: 'workspace-rollback',
          stableActionOrdinal: 'workspace-rollback',
          candidateId: 'generation-fixture',
          request: { v: 1, target: 'snapshot-a' },
          resourceKeys: ['workspace:/tmp/worktree'],
          context,
        })!

      const first = prepare()
      await first.beforeAct()
      await first.succeed({ snapshot: 'snapshot-a' })
      const { taskExecutionEffects } = tablesOf(database)
      expect(
        (
          await database
            .select({ generation: taskExecutionEffects.operationGeneration })
            .from(taskExecutionEffects)
        ).map((row) => row.generation),
      ).toEqual([0])

      const second = prepare()
      await second.beforeAct()
      expect(
        (
          await database
            .select({ generation: taskExecutionEffects.operationGeneration })
            .from(taskExecutionEffects)
        )
          .map((row) => row.generation)
          .sort(),
      ).toEqual([0, 1])
    })

    test('a stop between probe authorization and resend releases the owner without losing the retry', async () => {
      const database = harness.db
      await seedTask(database, 'task-probe-stop-window')
      const module = createTaskExecutionTestModule('daemon-probe-stop-window')
      const intent = await submitIntent(database, {
        request: continuation('task-probe-stop-window'),
        intentId: 'intent-probe-stop-window',
      })
      const claim = await module.claim({ db: database, intentId: intent.intentId })
      module.claimGate.leave(claim.permit)
      const pathJson = canonicalJson(rootPath('task-probe-stop-window'))
      const family = operationFamilyKey({
        executionLineageId: 'task-probe-stop-window',
        slotPath: rootPath('task-probe-stop-window'),
        effectKind: 'code-host-mutation',
        stableActionOrdinal: 'pipeline-retry',
      })
      const prepared = await effectsOf(database).prepareAndAcquire({
        token: claim.token,
        intentId: intent.intentId,
        operationKey: 'pipeline-retry',
        executionLineageId: 'task-probe-stop-window',
        operationFamilyKey: family,
        operationGeneration: 0,
        kind: 'code-host-mutation',
        requestHash: requestHash({ pipeline: 17 }),
        slotPathJson: pathJson,
        slotPathDigest: requestHash(pathJson),
        candidateId: 'pipeline.retry:c0:t1',
        recoveryClass: 'R-RUN-RETRY',
        classifierVersion: 'test-v1',
        transportPolicyVersion: 'test-v1',
        retryAuthority: 'none',
        resourceKeys: ['code-host:gitlab:pipeline:17'],
        now: 40,
      })
      await effectsOf(database).settle({
        token: claim.token,
        effectId: prepared.effectId,
        attemptId: prepared.attemptId,
        state: 'retry-authorized',
        applicationEvidence: 'definitely-not-applied',
        retryAuthority: 'probe',
        now: 41,
      })
      const owner = (await module.ownershipFor(database).read('task-probe-stop-window'))!
      await expect(
        new DrizzleTaskOwnershipPersistence(database).releaseAfterStop({
          token: claim.token,
          intentId: intent.intentId,
          proof: createVerifiedStopProof({
            taskId: 'task-probe-stop-window',
            ownerRevision: owner.revision,
            epoch: claim.token.epoch,
            evidenceDigest: 'exact-runtime-stop-after-probe',
            verifiedAt: 42,
          }),
          now: 42,
        }),
      ).resolves.toMatchObject({ state: 'released' })
      expect((await module.ownershipFor(database).read('task-probe-stop-window'))?.state).toBe(
        'released',
      )
      expect(
        await effectsOf(database).planCodeHostAttempt({
          executionLineageId: 'task-probe-stop-window',
          operationFamilyKey: family,
        }),
      ).toEqual({ operationGeneration: 0, retryAuthority: 'probe' })
    })

    test('record-before-act holds every resource and settles projection + watermark atomically', async () => {
      const database = harness.db
      await seedTask(database, 'task-effect')
      const module = createTaskExecutionTestModule('daemon-effect')
      const intent = await submitIntent(database, {
        request: continuation('task-effect'),
        intentId: 'intent-effect',
      })
      const claim = await module.claim({ db: database, intentId: intent.intentId })
      module.claimGate.leave(claim.permit)
      const pathJson = canonicalJson(rootPath('task-effect'))
      const family = operationFamilyKey({
        executionLineageId: 'task-effect',
        slotPath: rootPath('task-effect'),
        effectKind: 'repository',
        stableActionOrdinal: 'publish-main',
      })
      const prepared = await effectsOf(database).prepareAndAcquire({
        token: claim.token,
        intentId: intent.intentId,
        operationKey: 'root:publish-main',
        executionLineageId: 'task-effect',
        operationFamilyKey: family,
        operationGeneration: 0,
        kind: 'repository',
        requestHash: requestHash({ ref: 'main' }),
        slotPathJson: pathJson,
        slotPathDigest: requestHash(pathJson),
        candidateId: 'git-push',
        recoveryClass: 'local-convergent',
        classifierVersion: 'test-v1',
        transportPolicyVersion: 'test-v1',
        retryAuthority: 'none',
        resourceKeys: ['workspace:/tmp/worktree', 'repository:origin/main'],
        now: 20,
      })
      const { taskExecutionEffectFences, taskExecutionEffects } = tablesOf(database)
      expect(
        (
          await database
            .select({ key: taskExecutionEffectFences.fenceKey })
            .from(taskExecutionEffectFences)
            .where(eq(taskExecutionEffectFences.effectAttemptId, prepared.attemptId))
        )
          .map((row) => row.key)
          .sort(),
      ).toEqual(['repository:origin/main', 'workspace:/tmp/worktree'])

      // RFC-359：这条断言锁的是「投影与结算同生共死」。原来用 `onSettledTx` 传一个裸 tx 回调，
      // 自己拼一笔合成的投影写——那是 `SqliteTaskExecutionEffectStore` 的内部形状，中立端口
      // **故意**没有这个逃逸口：它把同事务投影表达成**具名变体**。所以改用已有的具名变体
      // `settleCodeHostNode` 去锁同一条性质，判据反而更贴生产路径（投影的是真实的 node_run 终态，
      // 不是一个只为测试存在的 `errorSummary` 字符串）。
      await nodeRunFixture(database, {
        id: 'run-effect-projection',
        taskId: 'task-effect',
        nodeId: 'n1',
        status: 'running',
      })
      await effectsOf(database).settleCodeHostNode({
        settlement: {
          token: claim.token,
          effectId: prepared.effectId,
          attemptId: prepared.attemptId,
          state: 'succeeded',
          applicationEvidence: 'applied',
          retryAuthority: 'none',
          receiptJson: '{"ok":true}',
          now: 21,
        },
        projection: {
          nodeRunId: 'run-effect-projection',
          status: 'done',
          reason: 'effect-settled',
          finishedAt: 21,
        },
      })
      expect(
        (
          await readNodeRunFixtures(database, { id: 'run-effect-projection' }).then((rows) =>
            rows.map((row) => ({ status: row.status })),
          )
        )[0]?.status,
      ).toBe('done')
      expect(
        (
          await firstRow(
            database
              .select({ state: taskExecutionEffects.state })
              .from(taskExecutionEffects)
              .where(eq(taskExecutionEffects.id, prepared.effectId)),
          )
        )?.state,
      ).toBe('succeeded')
      expect(
        (
          await database
            .select({ releasedAt: taskExecutionEffectFences.releasedAt })
            .from(taskExecutionEffectFences)
            .where(eq(taskExecutionEffectFences.effectAttemptId, prepared.attemptId))
        ).every((row) => row.releasedAt === 21),
      ).toBe(true)
      expect(
        await effectsOf(database).nextOperationGeneration({
          executionLineageId: 'task-effect',
          operationFamilyKey: family,
        }),
      ).toBe(1)
    })

    // RFC-359 W10：任务级静默闭合改指两个引擎共用的 `effectQuiescence.ts#closeOutcomeUnknownAndRelease`
    // （同步 store 上那份 `dbTxSync` 副本自 W1-T7b 起生产零调用方，本波删除），于是这条用例变成 async。
    test('resource collision has one acting winner and task-wide closure retains actor replay', async () => {
      const database = harness.db
      await seedTask(database, 'task-unknown')
      const module = createTaskExecutionTestModule('daemon-unknown')
      const intent = await submitIntent(database, {
        request: continuation('task-unknown'),
        intentId: 'intent-unknown',
      })
      const claim = await module.claim({ db: database, intentId: intent.intentId })
      module.claimGate.leave(claim.permit)
      const pathJson = canonicalJson(rootPath('task-unknown'))
      const firstFamily = operationFamilyKey({
        executionLineageId: 'task-unknown',
        slotPath: rootPath('task-unknown'),
        effectKind: 'outbound-mutation',
        stableActionOrdinal: 'first',
      })
      const prepare = async (ordinal: string, key: string) =>
        await effectsOf(database).prepareAndAcquire({
          token: claim.token,
          intentId: intent.intentId,
          operationKey: key,
          executionLineageId: 'task-unknown',
          operationFamilyKey:
            ordinal === 'first'
              ? firstFamily
              : operationFamilyKey({
                  executionLineageId: 'task-unknown',
                  slotPath: rootPath('task-unknown'),
                  effectKind: 'outbound-mutation',
                  stableActionOrdinal: ordinal,
                }),
          operationGeneration: 0,
          kind: 'outbound-mutation' as const,
          requestHash: requestHash({ ordinal }),
          slotPathJson: pathJson,
          slotPathDigest: requestHash(pathJson),
          candidateId: ordinal,
          recoveryClass: 'R-ACTOR',
          classifierVersion: 'test-v1',
          transportPolicyVersion: 'test-v1',
          retryAuthority: 'none' as const,
          resourceKeys: ['provider-object:shared'],
        })
      const winner = await prepare('first', 'first')
      await expect(prepare('second', 'second')).rejects.toThrow()
      const {
        taskExecutionEffectAttempts,
        taskExecutionLineageOperationRecords,
        taskExecutionEffectFences,
      } = tablesOf(database)
      expect(
        await database
          .select({ id: taskExecutionEffectAttempts.id })
          .from(taskExecutionEffectAttempts)
          .where(eq(taskExecutionEffectAttempts.state, 'acting')),
      ).toHaveLength(1)
      await effectsOf(database).settle({
        token: claim.token,
        effectId: winner.effectId,
        attemptId: winner.attemptId,
        state: 'recovery-required',
        applicationEvidence: 'ambiguous',
        retryAuthority: 'none',
        failureCode: 'response-lost',
      })
      const owner = (await module.ownershipFor(database).read('task-unknown'))!
      await closeOutcomeUnknownAndRelease(database, {
        token: claim.token,
        intentId: intent.intentId,
        proof: createVerifiedOutcomeUnknownClosure({
          taskId: 'task-unknown',
          ownerRevision: owner.revision,
          epoch: owner.epoch,
          quiescenceDigest: 'task-wide-runtime-and-hold-digest',
          unresolvedEffectIds: [winner.effectId],
          verifiedAt: 30,
        }),
        endedByDaemon: false,
        now: 30,
      })
      expect((await module.ownershipFor(database).read('task-unknown'))?.state).toBe('released')
      // §7.3：任务随闭合写成失败，写明原因。这一步操作属于任务自己，不属于哪个节点。
      const [failed] = await readTaskFixtures(database, { id: 'task-unknown' })
      expect(failed).toMatchObject({
        status: 'failed',
        errorSummary: 'execution-effect-outcome-unknown',
        errorMessage: 'outbound-mutation broke off: its outcome is unknown',
        failedNodeId: null,
        finishedAt: 30,
      })
      const decision = (await firstRow(
        database
          .select()
          .from(taskExecutionLineageOperationRecords)
          .where(eq(taskExecutionLineageOperationRecords.recordKind, 'replay-decision')),
      ))!
      expect(
        (
          await firstRow(
            database
              .select({ state: taskExecutionLineageOperationRecords.decisionState })
              .from(taskExecutionLineageOperationRecords)
              .where(eq(taskExecutionLineageOperationRecords.recordKind, 'replay-decision')),
          )
        )?.state,
      ).toBe('requires-actor')
      expect(
        await database
          .select({ id: taskExecutionEffectFences.effectAttemptId })
          .from(taskExecutionEffectFences)
          .where(isNull(taskExecutionEffectFences.releasedAt)),
      ).toHaveLength(0)
      expect(mayAuthorizeReplay({ kind: 'retry-node', source: 'rest', actorUserId: 'actor' })).toBe(
        true,
      )
      expect(
        mayAuthorizeReplay({ kind: 'gate-continuation', source: 'internal', actorUserId: 'actor' }),
      ).toBe(false)
      expect(mayAuthorizeReplay({ kind: 'resume', source: 'auto', actorUserId: null })).toBe(false)

      // The unknown only pauses actorless auto. An allowlisted manual command
      // binds the exact decision and can really create generation N+1.
      const authorizationScopeJson = canonicalJson({
        executionLineageId: 'task-unknown',
        slotPath: rootPath('task-unknown'),
        operationGeneration: 1,
      })
      // RFC-359：同步的 `SqliteTaskExecutionIntentStore.submitTx` 随本波退役——它在 src 侧唯一
      // 的调用方是 `sqliteTaskExecutionIntentAdmission.ts`，而后者已随同步人工门链一起删除。
      // 这条判据要的是「准入与决定改绑同一笔事务同生共死」，与解释无关；中立孪生
      // `submitCanonicalTaskExecutionIntent` 的入参逐字相同（intentId / now 提成位置参数）。
      await databaseSessionFor(database).transaction(async (tx) => {
        await submitCanonicalTaskExecutionIntent(
          tx,
          {
            request: {
              ...continuation('task-unknown', 'retry-node', 1),
              expectedTaskRevision: failed!.lifecycleEventRevision,
            },
            replayAuthorizationId: 'authorization-1',
            authorizationScopeJson,
          },
          'intent-unknown-manual',
          31,
        )
        const { taskExecutionLineageOperationRecords } = tablesOf(tx)
        await tx
          .update(taskExecutionLineageOperationRecords)
          .set({
            decisionState: 'actor-replay-authorized',
            replayAuthorizationId: 'authorization-1',
            authorizationScopeJson,
            actorUserId: 'actor-1',
            authorizationSource: 'rest',
            boundIntentId: 'intent-unknown-manual',
            recordRevision: decision.recordRevision + 1,
            updatedAt: 31,
          })
          .where(
            and(
              eq(taskExecutionLineageOperationRecords.id, decision.id),
              eq(taskExecutionLineageOperationRecords.recordRevision, decision.recordRevision),
              eq(taskExecutionLineageOperationRecords.decisionState, 'requires-actor'),
            ),
          )
      })
      const manualClaim = await module.claim({
        db: database,
        intentId: 'intent-unknown-manual',
        now: 32,
      })
      module.claimGate.leave(manualClaim.permit)
      const replay = await effectsOf(database).prepareAndAcquire({
        token: manualClaim.token,
        intentId: 'intent-unknown-manual',
        operationKey: 'first',
        executionLineageId: 'task-unknown',
        operationFamilyKey: firstFamily,
        operationGeneration: 1,
        kind: 'outbound-mutation',
        requestHash: requestHash({ ordinal: 'first' }),
        slotPathJson: pathJson,
        slotPathDigest: requestHash(pathJson),
        candidateId: 'manual-replay',
        recoveryClass: 'R-ACTOR',
        classifierVersion: 'test-v1',
        transportPolicyVersion: 'test-v1',
        retryAuthority: 'none',
        resourceKeys: ['provider-object:shared'],
      })
      expect(replay.attemptNo).toBe(1)
      expect(
        (
          await firstRow(
            database
              .select({ state: taskExecutionLineageOperationRecords.decisionState })
              .from(taskExecutionLineageOperationRecords)
              .where(eq(taskExecutionLineageOperationRecords.id, decision.id)),
          )
        )?.state,
      ).toBe('consumed')
    })

    test('same-task agent and script effects stay parallel unless they share a real resource', async () => {
      const database = harness.db
      await seedTask(database, 'task-parallel-effects')
      const module = createTaskExecutionTestModule('daemon-parallel-effects')
      const intent = await submitIntent(database, {
        request: continuation('task-parallel-effects'),
        intentId: 'intent-parallel-effects',
      })
      const claim = await module.claim({ db: database, intentId: intent.intentId })
      module.claimGate.leave(claim.permit)
      const slotPath = rootPath('task-parallel-effects')
      const slotPathJson = canonicalJson(slotPath)
      const prepare = async (input: {
        ordinal: string
        candidateId: string
        resourceKeys: readonly string[]
      }) =>
        await effectsOf(database).prepareAndAcquire({
          token: claim.token,
          intentId: intent.intentId,
          operationKey: `root:${input.ordinal}`,
          executionLineageId: 'task-parallel-effects',
          operationFamilyKey: operationFamilyKey({
            executionLineageId: 'task-parallel-effects',
            slotPath,
            effectKind: 'process',
            stableActionOrdinal: input.ordinal,
          }),
          operationGeneration: 0,
          kind: 'process' as const,
          requestHash: requestHash({ candidateId: input.candidateId }),
          slotPathJson,
          slotPathDigest: requestHash(slotPathJson),
          candidateId: input.candidateId,
          recoveryClass: 'process-exact-identity',
          classifierVersion: 'test-v1',
          transportPolicyVersion: 'test-v1',
          retryAuthority: 'none' as const,
          resourceKeys: input.resourceKeys,
        })

      await prepare({
        ordinal: 'agent-node-a',
        candidateId: 'agent',
        resourceKeys: [
          'process:task-parallel-effects:node-a:attempt-1',
          'workspace:/tmp/worktree/iso-node-a',
        ],
      })
      await prepare({
        ordinal: 'script-node-b',
        candidateId: 'script',
        resourceKeys: [
          'process:task-parallel-effects:node-b:attempt-1',
          'workspace:/tmp/worktree/iso-node-b',
        ],
      })
      const { taskExecutionEffectAttempts } = tablesOf(database)
      expect(
        await database
          .select({ id: taskExecutionEffectAttempts.id })
          .from(taskExecutionEffectAttempts)
          .where(eq(taskExecutionEffectAttempts.state, 'acting')),
      ).toHaveLength(2)

      await prepare({
        ordinal: 'merge-node-c',
        candidateId: 'merge-c',
        resourceKeys: [
          'process:task-parallel-effects:node-c:attempt-1',
          'workspace:/tmp/worktree/shared-merge-root',
        ],
      })
      await expect(
        prepare({
          ordinal: 'merge-node-d',
          candidateId: 'merge-d',
          resourceKeys: [
            'process:task-parallel-effects:node-d:attempt-1',
            'workspace:/tmp/worktree/shared-merge-root',
          ],
        }),
      ).rejects.toEqual(expect.objectContaining({ code: 'task-execution-resource-conflict' }))
    })
  })

  describe('RFC-328 successor-daemon effect recovery', () => {
    test('releases only the interrupted claim and preserves its pending gate successor', async () => {
      const database = harness.db
      const taskId = 'task-gate-successor-before-restart'
      await seedTask(database, taskId)
      const oldModule = createTaskExecutionTestModule('daemon-gate-before-restart')
      const launch = await submitIntent(database, {
        request: continuation(taskId),
        intentId: 'intent-gate-old-claim',
        now: 100,
      })
      const claim = await oldModule.claim({ db: database, intentId: launch.intentId, now: 101 })
      oldModule.claimGate.leave(claim.permit)
      const successor = await submitIntent(database, {
        admissionMode: 'successor-after-claimed',
        request: {
          ...continuation(taskId, 'gate-continuation'),
          source: 'internal',
          actorUserId: null,
          payload: { v: 1, operationId: 'gate-decision-before-restart' },
        },
        intentId: 'intent-gate-pending-successor',
        now: 102,
      })

      const lockProof = createExclusiveDaemonLockProof({
        daemonGeneration: 'daemon-gate-after-restart',
        acquiredAt: 200,
        lockReceiptDigest: 'exclusive-gate-recovery-lock',
      })
      expect(
        await new DrizzleTaskExecutionRecoveryPersistence(database).prepare({
          lockProof,
          now: 201,
        }),
      ).toEqual({
        revokedTaskIds: [taskId],
      })
      expect(
        await new DrizzleTaskExecutionRecoveryPersistence(database).finalize({
          lockProof,
          processEvidence: { orphanReaperCompleted: true },
          codeHostProbe: NO_CODE_HOST_ANSWER,
          now: 202,
        }),
      ).toMatchObject({ releasedTaskIds: [taskId], outcomeUnknownTaskIds: [] })
      const { taskExecutionIntents } = tablesOf(database)
      expect(
        await firstRow(
          database
            .select({
              state: taskExecutionIntents.state,
              failureCode: taskExecutionIntents.failureCode,
            })
            .from(taskExecutionIntents)
            .where(eq(taskExecutionIntents.id, launch.intentId)),
        ),
      ).toEqual({ state: 'failed', failureCode: 'daemon-restart-recovered' })
      expect(
        await firstRow(
          database
            .select({
              state: taskExecutionIntents.state,
              failureCode: taskExecutionIntents.failureCode,
            })
            .from(taskExecutionIntents)
            .where(eq(taskExecutionIntents.id, successor.intentId)),
        ),
      ).toEqual({ state: 'pending', failureCode: null })
    })

    test('the orphan barrier preserves auto-resume for known process launches and non-launches', async () => {
      const database = harness.db
      const oldModule = createTaskExecutionTestModule('daemon-before-restart')
      const processEffects = new Map<string, { effectId: string; attemptId: string }>()

      for (const input of [
        { taskId: 'task-process-activated', receipt: true },
        { taskId: 'task-process-not-activated', receipt: false },
      ]) {
        await seedTask(database, input.taskId)
        const nodeRunId = `${input.taskId}-run`
        const { taskExecutionEffectAttempts } = tablesOf(database)
        await nodeRunFixture(database, {
          id: nodeRunId,
          taskId: input.taskId,
          nodeId: 'agent-node',
          iteration: 0,
          retryIndex: 0,
          status: 'running',
          startedAt: 100,
          pid: input.receipt ? 42 : null,
          spawnBinaryPath: input.receipt ? '/opt/opencode' : null,
          spawnLaunchNonce: input.receipt ? `${input.taskId}-nonce` : null,
        })
        const intent = await submitIntent(database, {
          request: continuation(input.taskId),
          intentId: `${input.taskId}-intent`,
        })
        const claim = await oldModule.claim({ db: database, intentId: intent.intentId })
        oldModule.claimGate.leave(claim.permit)
        const pathJson = canonicalJson(rootPath(input.taskId))
        const effect = await effectsOf(database).prepareAndAcquire({
          token: claim.token,
          intentId: intent.intentId,
          operationKey: `${input.taskId}:process:agent`,
          executionLineageId: input.taskId,
          operationFamilyKey: operationFamilyKey({
            executionLineageId: input.taskId,
            slotPath: rootPath(input.taskId),
            effectKind: 'process',
            stableActionOrdinal: 'managed-agent',
          }),
          operationGeneration: 0,
          kind: 'process',
          requestHash: requestHash({ argv: ['/opt/opencode'], cwd: '/tmp/worktree' }),
          slotPathJson: pathJson,
          slotPathDigest: requestHash(pathJson),
          candidateId: `agent:${nodeRunId}`,
          recoveryClass: 'managed-process-preactivation',
          classifierVersion: 'rfc328-managed-process-v1',
          transportPolicyVersion: 'rfc328-preactivation-v1',
          retryAuthority: 'none',
          resourceKeys: [`process:${input.taskId}:${nodeRunId}`],
        })
        if (input.receipt) {
          await database
            .update(taskExecutionEffectAttempts)
            .set({
              receiptJson: JSON.stringify({
                v: 1,
                phase: 'spawn-receipt',
                pid: 42,
                spawnBinaryPath: '/opt/opencode',
                launchNonce: `${input.taskId}-nonce`,
              }),
            })
            .where(eq(taskExecutionEffectAttempts.id, effect.attemptId))
        }
        processEffects.set(input.taskId, effect)
      }

      // A genuinely ambiguous remote act remains actor-governed. It must not
      // change the two independently recoverable process tasks above.
      await seedTask(database, 'task-remote-unknown')
      const remoteIntent = await submitIntent(database, {
        request: continuation('task-remote-unknown'),
        intentId: 'task-remote-unknown-intent',
      })
      const remoteClaim = await oldModule.claim({ db: database, intentId: remoteIntent.intentId })
      oldModule.claimGate.leave(remoteClaim.permit)
      const remotePathJson = canonicalJson(rootPath('task-remote-unknown'))
      const remoteEffect = await effectsOf(database).prepareAndAcquire({
        token: remoteClaim.token,
        intentId: remoteIntent.intentId,
        operationKey: 'task-remote-unknown:mr.approve',
        executionLineageId: 'task-remote-unknown',
        operationFamilyKey: operationFamilyKey({
          executionLineageId: 'task-remote-unknown',
          slotPath: rootPath('task-remote-unknown'),
          effectKind: 'code-host-mutation',
          stableActionOrdinal: 'mr.approve',
        }),
        operationGeneration: 0,
        kind: 'code-host-mutation',
        requestHash: requestHash({ action: 'mr.approve' }),
        slotPathJson: remotePathJson,
        slotPathDigest: requestHash(remotePathJson),
        candidateId: 'mr.approve:github:c0:t1',
        recoveryClass: 'R-ACTOR',
        classifierVersion: 'rfc328-codehost-matrix-v1',
        transportPolicyVersion: 'rfc328-codehost-transport-v1',
        retryAuthority: 'none',
        resourceKeys: ['provider-object:github:owner/repo:mr:1'],
      })

      const lockProof = createExclusiveDaemonLockProof({
        daemonGeneration: 'daemon-after-restart',
        acquiredAt: 200,
        lockReceiptDigest: 'exclusive-daemon-lock-receipt',
      })
      expect(
        [
          ...(
            await new DrizzleTaskExecutionRecoveryPersistence(database).prepare({
              lockProof,
              now: 201,
            })
          ).revokedTaskIds,
        ].sort(),
      ).toEqual(['task-process-activated', 'task-process-not-activated', 'task-remote-unknown'])
      const { taskExecutionIntents, taskExecutionEffects, taskExecutionEffectFences } =
        tablesOf(database)
      await patchTaskFixture(database, undefined, { status: 'interrupted' })
      await patchNodeRunFixture(database, undefined, { status: 'interrupted', finishedAt: 202 })
      // Boot's orphan reaper terminalizes the claimed intent before durable
      // effect recovery runs. Recovery must bind the historical epoch by
      // claimedEpoch, not require that its intent still be active.
      await database
        .update(taskExecutionIntents)
        .set({ state: 'failed', failureCode: 'daemon-restart', completedAt: 202, updatedAt: 202 })
        .where(eq(taskExecutionIntents.state, 'claimed'))

      const finalized = await new DrizzleTaskExecutionRecoveryPersistence(database).finalize({
        lockProof,
        processEvidence: {
          orphanReaperCompleted: true,
          orphanTasks: 3,
          orphanRuns: 2,
          repairedRuntimeLeases: 0,
        },
        codeHostProbe: NO_CODE_HOST_ANSWER,
        now: 203,
      })
      expect([...finalized.releasedTaskIds].sort()).toEqual([
        'task-process-activated',
        'task-process-not-activated',
      ])
      expect(finalized.outcomeUnknownTaskIds).toEqual(['task-remote-unknown'])
      expect([...finalized.recoveredProcessEffectIds].sort()).toEqual(
        [...processEffects.values()].map((effect) => effect.effectId).sort(),
      )
      expect(
        (
          await firstRow(
            database
              .select({ state: taskExecutionEffects.state })
              .from(taskExecutionEffects)
              .where(
                eq(taskExecutionEffects.id, processEffects.get('task-process-activated')!.effectId),
              ),
          )
        )?.state,
      ).toBe('succeeded')
      expect(
        (
          await firstRow(
            database
              .select({ state: taskExecutionEffects.state })
              .from(taskExecutionEffects)
              .where(
                eq(
                  taskExecutionEffects.id,
                  processEffects.get('task-process-not-activated')!.effectId,
                ),
              ),
          )
        )?.state,
      ).toBe('failed')
      expect(
        (
          await firstRow(
            database
              .select({ state: taskExecutionEffects.state })
              .from(taskExecutionEffects)
              .where(eq(taskExecutionEffects.id, remoteEffect.effectId)),
          )
        )?.state,
      ).toBe('outcome-unknown')
      expect(
        await database
          .select({ id: taskExecutionEffectFences.effectAttemptId })
          .from(taskExecutionEffectFences)
          .where(isNull(taskExecutionEffectFences.releasedAt)),
      ).toHaveLength(0)
    })

    test('boot probes adopt known code-host success and preserve a same-generation retry', async () => {
      const database = harness.db
      const oldModule = createTaskExecutionTestModule('daemon-codehost-before-restart')
      const effects = new Map<
        string,
        { effectId: string; attemptId: string; family: string; request: string }
      >()
      for (const spec of [
        {
          taskId: 'task-codehost-recovered-applied',
          action: 'pipeline.cancel' as const,
          candidateId: 'pipeline.cancel:c0',
          recoveryClass: 'R-STATE',
          method: 'POST',
          pathname: '/projects/group%2Frepo/pipelines/31/cancel',
        },
        {
          taskId: 'task-codehost-recovered-retry',
          action: 'review.draft-discard' as const,
          candidateId: 'review.draft-discard:c0',
          recoveryClass: 'R-PARTIAL',
          method: 'DELETE',
          pathname: '/projects/group%2Frepo/merge_requests/9/draft_notes/73',
        },
      ]) {
        await seedTask(database, spec.taskId)
        await patchTaskFixture(database, { id: spec.taskId }, { status: 'running' })
        const nodeRunId = `${spec.taskId}-run`
        await nodeRunFixture(database, {
          id: nodeRunId,
          taskId: spec.taskId,
          nodeId: 'code-host-node',
          iteration: 0,
          retryIndex: 0,
          status: 'running',
          startedAt: 100,
        })
        const intent = await submitIntent(database, {
          request: continuation(spec.taskId),
          intentId: `${spec.taskId}-intent`,
        })
        const claim = await oldModule.claim({ db: database, intentId: intent.intentId })
        oldModule.claimGate.leave(claim.permit)
        const pathJson = canonicalJson(rootPath(spec.taskId))
        const family = operationFamilyKey({
          executionLineageId: spec.taskId,
          slotPath: rootPath(spec.taskId),
          effectKind: 'code-host-mutation',
          stableActionOrdinal: spec.action,
        })
        const request = requestHash({ provider: 'gitlab', action: spec.action })
        const effect = await effectsOf(database).prepareAndAcquire({
          token: claim.token,
          intentId: intent.intentId,
          operationKey: `${spec.taskId}:${spec.action}`,
          executionLineageId: spec.taskId,
          operationFamilyKey: family,
          operationGeneration: 0,
          kind: 'code-host-mutation',
          requestHash: request,
          slotPathJson: pathJson,
          slotPathDigest: requestHash(pathJson),
          candidateId: `${spec.candidateId}:t1`,
          recoveryClass: spec.recoveryClass,
          recoveryDescriptorJson: JSON.stringify(
            buildCodeHostRecoveryDescriptor(
              {
                provider: 'gitlab',
                action: spec.action,
                candidateId: spec.candidateId,
                method: spec.method,
                pathname: spec.pathname,
                query: {},
                baseUrl: 'https://gitlab.example/api/v4',
                connectionGeneration: 'connection-generation-1',
              },
              nodeRunId,
            ),
          ),
          classifierVersion: 'rfc328-codehost-matrix-v1',
          transportPolicyVersion: 'rfc328-codehost-transport-v1',
          retryAuthority: 'none',
          resourceKeys: [`code-host:gitlab:${spec.taskId}`],
        })
        effects.set(spec.taskId, { ...effect, family, request })
      }

      const lockProof = createExclusiveDaemonLockProof({
        daemonGeneration: 'daemon-codehost-after-restart',
        acquiredAt: 200,
        lockReceiptDigest: 'exclusive-codehost-recovery-lock',
      })
      expect(
        [
          ...(
            await new DrizzleTaskExecutionRecoveryPersistence(database).prepare({
              lockProof,
              now: 201,
            })
          ).revokedTaskIds,
        ].sort(),
      ).toEqual(['task-codehost-recovered-applied', 'task-codehost-recovered-retry'])
      const { taskExecutionEffects, taskExecutionEffectAttempts } = tablesOf(database)
      await patchTaskFixture(database, undefined, { status: 'interrupted' })
      await patchNodeRunFixture(database, undefined, { status: 'interrupted', finishedAt: 202 })

      const finalized = await new DrizzleTaskExecutionRecoveryPersistence(database).finalize({
        lockProof,
        processEvidence: { orphanReaperCompleted: true },
        async codeHostProbe(descriptor) {
          return descriptor.action === 'pipeline.cancel'
            ? {
                kind: 'applied',
                proofCode: 'pipeline-canceled',
                responseStatus: 200,
                responseBody: '{"status":"canceled"}',
              }
            : {
                kind: 'definitely-not-applied',
                proofCode: 'exact-draft-still-exists',
                responseStatus: 200,
                responseBody: '{"id":73}',
              }
        },
        now: 203,
      })
      expect([...finalized.releasedTaskIds].sort()).toEqual([
        'task-codehost-recovered-applied',
        'task-codehost-recovered-retry',
      ])
      expect(finalized.outcomeUnknownTaskIds).toEqual([])
      expect(finalized.recoveredCodeHostEffectIds).toEqual([
        effects.get('task-codehost-recovered-applied')!.effectId,
      ])
      expect(finalized.retryAuthorizedCodeHostEffectIds).toEqual([
        effects.get('task-codehost-recovered-retry')!.effectId,
      ])
      expect(
        (
          await firstRow(
            database
              .select({ state: taskExecutionEffects.state })
              .from(taskExecutionEffects)
              .where(
                eq(
                  taskExecutionEffects.id,
                  effects.get('task-codehost-recovered-applied')!.effectId,
                ),
              ),
          )
        )?.state,
      ).toBe('succeeded')
      expect(
        (
          await readNodeRunFixtures(database, { id: 'task-codehost-recovered-applied-run' }).then(
            (rows) => rows.map((row) => ({ status: row.status })),
          )
        )[0]?.status,
      ).toBe('done')
      expect(
        (
          await readNodeRunOutputFixtures(database, {
            nodeRunId: 'task-codehost-recovered-applied-run',
          }).then((rows) => rows.map((row) => ({ port: row.portName, content: row.content })))
        ).sort((left, right) => left.port.localeCompare(right.port)),
      ).toEqual([
        { port: 'response', content: '{"status":"canceled"}' },
        { port: 'status', content: '200' },
      ])
      expect(
        (
          await firstRow(
            database
              .select({ state: taskExecutionEffectAttempts.state })
              .from(taskExecutionEffectAttempts)
              .where(
                eq(
                  taskExecutionEffectAttempts.id,
                  effects.get('task-codehost-recovered-retry')!.attemptId,
                ),
              ),
          )
        )?.state,
      ).toBe('retry-authorized')
      expect(
        await effectsOf(database).planCodeHostAttempt({
          executionLineageId: 'task-codehost-recovered-retry',
          operationFamilyKey: effects.get('task-codehost-recovered-retry')!.family,
        }),
      ).toEqual({ operationGeneration: 0, retryAuthority: 'probe' })
    })
  })

  describe('RFC-328 retained aggregation and terminal maintenance', () => {
    test('later success preserves capability while later failure cannot erase ambiguity', () => {
      expect(
        aggregateEffectOutcome([
          { attemptNo: 1, state: 'retry-authorized', applicationEvidence: 'ambiguous' },
          { attemptNo: 2, state: 'succeeded', applicationEvidence: 'applied' },
        ]),
      ).toEqual({ state: 'succeeded', priorAmbiguityCount: 1, appliedAttemptNo: 2 })
      expect(
        aggregateEffectOutcome([
          { attemptNo: 1, state: 'retry-authorized', applicationEvidence: 'ambiguous' },
          {
            attemptNo: 2,
            state: 'failed-not-applied',
            applicationEvidence: 'definitely-not-applied',
          },
        ]),
      ).toEqual({ state: 'outcome-unknown', priorAmbiguityCount: 1, appliedAttemptNo: null })
      expect(canonicalResourceKeySet(['process:b', 'process:a'])).toEqual([
        'process:a',
        'process:b',
      ])
    })

    test('maintenance claim precedes IO and blocks new continuation admission', async () => {
      const database = harness.db
      await seedTask(database, 'task-maintenance', 'done')
      const terminalMaintenance = new DrizzleTerminalMaintenancePersistence(database)
      const members = await terminalMaintenance.snapshotTree('task-maintenance')
      let claim = await terminalMaintenance.claim({
        rootTaskId: 'task-maintenance',
        operation: 'delete',
        members,
        cleanupPlanJson: '{"v":1,"directories":[]}',
        now: 40,
      })
      await expect(
        submitIntent(database, {
          request: continuation('task-maintenance', 'resume', 1),
          intentId: 'maintenance-race-intent',
        }),
      ).rejects.toEqual(expect.objectContaining({ code: 'task-terminal-maintenance-conflict' }))
      claim = await terminalMaintenance.transition({
        claim,
        to: 'io-complete',
        now: 41,
      })
      claim = await terminalMaintenance.transition({
        claim,
        to: 'db-finalized',
        now: 42,
      })
      await terminalMaintenance.transition({
        claim,
        to: 'completed',
        releaseMembers: true,
        now: 43,
      })
      const { taskExecutionMaintenanceMembers, taskExecutionOwners, taskExecutionIntents } =
        tablesOf(database)
      expect(
        await database
          .select({ releasedAt: taskExecutionMaintenanceMembers.releasedAt })
          .from(taskExecutionMaintenanceMembers)
          .where(
            and(
              eq(taskExecutionMaintenanceMembers.taskId, 'task-maintenance'),
              isNull(taskExecutionMaintenanceMembers.releasedAt),
            ),
          ),
      ).toHaveLength(0)
      expect(await database.select().from(taskExecutionOwners)).toHaveLength(0)
      expect(await database.select().from(taskExecutionIntents)).toHaveLength(0)
    })

    test('boot recovery resumes the exact delete claim after the IO/DB barrier', async () => {
      const database = harness.db
      await seedTask(database, 'task-delete-recovery', 'done')
      const terminalMaintenance = new DrizzleTerminalMaintenancePersistence(database)
      const members = await terminalMaintenance.snapshotTree('task-delete-recovery')
      let claim = await terminalMaintenance.claim({
        rootTaskId: 'task-delete-recovery',
        operation: 'delete',
        members,
        cleanupPlanJson: JSON.stringify({
          v: 2,
          taskId: 'task-delete-recovery',
          parentTaskId: null,
          worktrees: [],
          directories: [],
        }),
        now: 50,
      })
      claim = await terminalMaintenance.transition({
        claim,
        to: 'io-complete',
        now: 51,
      })

      expect(
        await recoverInterruptedTaskDeletes({
          db: database,
          executionPermits: testExecutionPermits,
          effects: composeStandaloneTaskDeletionEffects(),
          collaboration: createTaskDeletionCollaborationParticipantInTx,
          tasksList: testTasksListRealtimeTopic(),
          observation: NO_DELETION_STATISTICS,
          log: recordedLog(),
        }),
      ).toEqual({
        completed: ['task-delete-recovery'],
        cleanupPending: [],
        recoveryRequired: [],
      })
      const { taskExecutionMaintenanceClaims } = tablesOf(database)
      expect(await readTaskFixtures(database)).toHaveLength(0)
      expect(
        (
          await firstRow(
            database
              .select({ state: taskExecutionMaintenanceClaims.state })
              .from(taskExecutionMaintenanceClaims)
              .where(eq(taskExecutionMaintenanceClaims.id, claim.claimId)),
          )
        )?.state,
      ).toBe('completed')
    })

    test('archive exports all six execution ledgers plus the exact claim manifest', async () => {
      const database = harness.db
      await seedTask(database, 'task-archive-ledger')
      const module = createTaskExecutionTestModule('daemon-archive-ledger')
      const intent = await submitIntent(database, {
        request: continuation('task-archive-ledger'),
        intentId: 'intent-archive-ledger',
      })
      const owned = await module.claim({ db: database, intentId: intent.intentId, now: 60 })
      module.claimGate.leave(owned.permit)
      const pathJson = canonicalJson(rootPath('task-archive-ledger'))
      const family = operationFamilyKey({
        executionLineageId: 'task-archive-ledger',
        slotPath: rootPath('task-archive-ledger'),
        effectKind: 'repository',
        stableActionOrdinal: 'archive-fixture',
      })
      const effect = await effectsOf(database).prepareAndAcquire({
        token: owned.token,
        intentId: intent.intentId,
        operationKey: 'root:archive-fixture',
        executionLineageId: 'task-archive-ledger',
        operationFamilyKey: family,
        operationGeneration: 0,
        kind: 'repository',
        requestHash: requestHash({ operation: 'archive-fixture' }),
        slotPathJson: pathJson,
        slotPathDigest: requestHash(pathJson),
        candidateId: 'archive-fixture',
        recoveryClass: 'local-convergent',
        classifierVersion: 'test-v1',
        transportPolicyVersion: 'test-v1',
        retryAuthority: 'none',
        resourceKeys: ['repository:archive-fixture'],
        now: 61,
      })
      await effectsOf(database).settle({
        token: owned.token,
        effectId: effect.effectId,
        attemptId: effect.attemptId,
        state: 'succeeded',
        applicationEvidence: 'applied',
        retryAuthority: 'none',
        receiptJson: '{"ok":true}',
        now: 62,
      })
      // RFC-359：这处 `onSettledTx` 原本只是**夹具**——把任务推到 done 好让下面的归档用例有料可归，
      // 它不断言任何同事务性质（那条断言在上面的 `settleCodeHostNode` 用例里）。所以直接平铺成
      // 结算之后的一笔普通写。
      await patchTaskFixture(
        database,
        { id: 'task-archive-ledger' },
        { status: 'done', finishedAt: 62 },
      )
      const owner = (await module.ownershipFor(database).read('task-archive-ledger'))!
      await new DrizzleTaskOwnershipPersistence(database).releaseAfterStop({
        token: owned.token,
        intentId: intent.intentId,
        proof: createVerifiedStopProof({
          taskId: 'task-archive-ledger',
          ownerRevision: owner.revision,
          epoch: owned.token.epoch,
          evidenceDigest: 'archive-fixture-reaped',
          verifiedAt: 63,
        }),
        now: 63,
      })

      const root = mkdtempSync(join(tmpdir(), 'aw-rfc328-archive-'))
      const dirs = {
        archiveDir: join(root, 'archive'),
        runsDir: join(root, 'runs'),
        logsDir: join(root, 'logs'),
      }
      for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
      try {
        const sweep = await createDrizzleTaskArchiveMaintenanceCommand(
          database,
          o2Ports(database).collaborationReads.archive,
          o2Ports(database).recoveryEvents,
          { content: createFileTaskArchiveContent() },
        ).runSweep({ enabled: true, retentionDays: 1 }, { ...dirs, now: Date.now() })
        expect(sweep.archived).toHaveLength(1)
        const archived = sweep.archived[0]!
        expect(archived.rootTaskId).toBe('task-archive-ledger')
        const expectedRows: Record<string, number> = {
          task_execution_owners: 1,
          task_execution_intents: 1,
          task_execution_effects: 1,
          task_execution_effect_attempts: 1,
          task_execution_effect_fences: 1,
          task_execution_lineage_operation_records: 1,
        }
        for (const [name, count] of Object.entries(expectedRows)) {
          expect(archived.rows[name]).toBe(count)
          expect(
            readFileSync(join(archived.dir, 'db', `${name}.jsonl`), 'utf-8')
              .trim()
              .split('\n'),
          ).toHaveLength(count)
        }
        const manifest = JSON.parse(readFileSync(join(archived.dir, 'manifest.json'), 'utf-8')) as {
          terminalMaintenance: { claim: { id: string }; members: Array<{ taskId: string }> }
        }
        expect(manifest.terminalMaintenance.claim.id).not.toBe('')
        expect(manifest.terminalMaintenance.members).toEqual([
          expect.objectContaining({ taskId: 'task-archive-ledger' }),
        ])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })
})
