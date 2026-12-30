import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-359 W1-T7（P0-1 / P0-2）—— 两道 owner 围栏在两个引擎上同一规则。
//
// dual-provider-parity-audit-2026-09-04：
// · P0-1：runner 不逐处传 executionContext，依赖 runWithTaskExecutionContext 的环境上下文兜底。SQLite 适配器
//   读它（sqliteOwnedTaskMutation / taskLifecycle），PG 适配器把 undefined 当「无主」→ assertPostgresqlTaskOwnerlessTx
//   撞上自己 claimed 的 owner，节点的第一次写就被拒，任务以 task-execution-stale-owner 收场。
// · P0-2：PG effect 账本私有 assertOwner 额外要求 revision / leaseUntil 与 attach 时冻结的 token 等值，
//   首次心跳后所有 effect 写入被拒；同仓公共 assertPostgresqlTaskOwnerTx 注释逐字写着「故意不做等值谓词」。
// 这里在两个引擎上各验：环境上下文内不传 executionContext 的写入成功；心跳之后旧 token 仍能开 effect。

import {
  nodeRunFixture,
  readNodeRunFixtures,
  readNodeRunOutputFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createProviderTaskExecutionModule,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import {
  createTaskExecutionContext,
  runWithTaskExecutionContext,
} from '@/modules/task-execution/application/taskExecutionContext'
import { operationFamilyKey, requestHash } from '@/modules/task-execution/domain/executionEffect'
import {
  canonicalJson,
  encodeLineageSlotPath,
  type CanonicalContinuationRequest,
  type LineageSlot,
} from '@/modules/task-execution/domain/executionIntent'
import { describeEachProvider } from './helpers/eachProvider'
import { submitContinuation, submitIntent } from './helpers/continuationAdmission'

const rootPath = (taskId: string): readonly LineageSlot[] => [
  { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: 1 },
]

function continuation(
  taskId: string,
  slotPath: readonly LineageSlot[],
  payload: CanonicalContinuationRequest['payload'],
): CanonicalContinuationRequest {
  return {
    taskId,
    kind: 'launch',
    source: 'rest',
    actorUserId: 'actor-1',
    expectedTaskRevision: 1,
    scope: {
      executionLineageId: taskId,
      continuationSlotKey: `${taskId}:root`,
      slotPath,
      operationGeneration: 0,
    },
    payload,
  }
}

async function seedClaimedTask(
  db: PersistenceDb,
  given: {
    readonly slots: readonly LineageSlot[]
    readonly payload: CanonicalContinuationRequest['payload']
  } = { slots: [], payload: { v: 1 } },
) {
  const taskId = `t7_${ulid()}`
  const slotPath = [...rootPath(taskId), ...given.slots]
  const snapshot = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'rfc359-t7',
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
    lineageSlotPathJson: canonicalJson(slotPath),
  })
  const runId = ulid()
  await nodeRunFixture(db, {
    id: runId,
    taskId,
    nodeId: 'worker',
    status: 'pending',
    retryIndex: 0,
    iteration: 0,
  })
  const persistence = createTaskExecutionPersistence(db, {
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  })
  const module = createProviderTaskExecutionModule({
    daemonGeneration: `gen-${ulid()}`,
    persistence,
  })
  const intentId = `intent_${ulid()}`
  await submitIntent(db, { request: continuation(taskId, slotPath, given.payload), intentId })
  const claimed = await module.claimPersisted({ intentId })
  module.claimGate.leave(claimed.permit)
  const context = createTaskExecutionContext({ intentId, token: claimed.token, persistence })
  return { taskId, runId, intentId, persistence, module, token: claimed.token, context }
}

async function expectSettledEffect(
  db: PersistenceDb,
  seeded: Awaited<ReturnType<typeof seedClaimedTask>>,
  prepared: { effectId: string; attemptId: string },
  failureCode: string,
): Promise<void> {
  const {
    taskExecutionEffects,
    taskExecutionEffectAttempts,
    taskExecutionEffectFences,
    taskExecutionLineageOperationRecords,
  } = tablesOf(db)
  const effects = await db
    .select()
    .from(taskExecutionEffects)
    .where(eq(taskExecutionEffects.id, prepared.effectId))
  expect(effects).toHaveLength(1)
  expect(effects[0]).toMatchObject({
    id: prepared.effectId,
    taskId: seeded.taskId,
    originIntentId: seeded.intentId,
    currentIntentId: seeded.intentId,
    state: 'failed',
    operationGeneration: 0,
    failureCode,
    receiptJson: JSON.stringify({
      v: 1,
      appliedAttemptNo: null,
      priorAmbiguityCount: 0,
      lastAttemptReceipt: null,
    }),
  })
  expect(effects[0]!.settledAt).not.toBeNull()
  const attempts = await db
    .select()
    .from(taskExecutionEffectAttempts)
    .where(eq(taskExecutionEffectAttempts.effectId, prepared.effectId))
  expect(attempts).toHaveLength(1)
  expect(attempts[0]).toMatchObject({
    id: prepared.attemptId,
    effectId: prepared.effectId,
    epoch: seeded.token.epoch,
    state: 'failed-not-applied',
    applicationEvidence: 'definitely-not-applied',
    retryAuthority: 'none',
    failureCode,
  })
  expect(attempts[0]!.settledAt).toBe(effects[0]!.settledAt)
  const fences = await db
    .select()
    .from(taskExecutionEffectFences)
    .where(eq(taskExecutionEffectFences.effectAttemptId, prepared.attemptId))
  expect(fences).toHaveLength(1)
  expect(fences[0]).toMatchObject({
    fenceKey: `process:${seeded.taskId}:${seeded.runId}`,
    effectAttemptId: prepared.attemptId,
    acquiredEpoch: seeded.token.epoch,
    releasedAt: effects[0]!.settledAt,
  })
  const watermark = await db
    .select()
    .from(taskExecutionLineageOperationRecords)
    .where(
      and(
        eq(taskExecutionLineageOperationRecords.executionLineageId, seeded.taskId),
        eq(taskExecutionLineageOperationRecords.recordKind, 'generation-watermark'),
      ),
    )
  expect(watermark).toHaveLength(1)
  expect(watermark[0]).toMatchObject({
    highestSettledGeneration: 0,
    lastOutcome: 'failed',
    currentAnchorTaskId: seeded.taskId,
  })
}

describeEachProvider('RFC-359 T7 —— owner 围栏同一规则（P0-1 / P0-2）', (harness) => {
  test('P0-1：drive 上下文内不传 executionContext 的节点写入按 owner token 放行', async () => {
    const db = harness.db
    const seeded = await seedClaimedTask(db)
    expect((await seeded.persistence.ownership.read(seeded.taskId))?.state).toBe('claimed')
    await runWithTaskExecutionContext(seeded.context, async () => {
      await seeded.persistence.nodeRuns.transition({
        nodeRunId: seeded.runId,
        event: { kind: 'mark-running' },
        extra: {
          identity: {
            startedAt: Date.now(),
          },
        },
      })
      await seeded.persistence.nodeExecution.upsertOutputs({
        nodeRunId: seeded.runId,
        outputs: [{ portName: 'out', content: 'written under the ambient owner context' }],
      })
      await seeded.persistence.nodeExecution.patch({
        nodeRunId: seeded.runId,
        values: {
          config: {
            promptText: 'prompt-under-ambient-context',
          },
        },
      })
    })
    const run = (await readNodeRunFixtures(db, { id: seeded.runId }))[0]!
    expect(run.status).toBe('running')
    expect(run.promptText).toBe('prompt-under-ambient-context')
    const outputs = await readNodeRunOutputFixtures(db, { nodeRunId: seeded.runId })
    expect(outputs.map((row) => row.content)).toEqual(['written under the ambient owner context'])
  })

  test('P0-1：显式 executionContext 仍然优先于环境上下文', async () => {
    const db = harness.db
    const seeded = await seedClaimedTask(db)
    await seeded.persistence.nodeExecution.upsertOutputs({
      nodeRunId: seeded.runId,
      outputs: [{ portName: 'explicit', content: 'x' }],
      executionContext: seeded.context,
    })
    const outputs = await readNodeRunOutputFixtures(db, { nodeRunId: seeded.runId }).then((rows) =>
      rows.map((row) => ({ portName: row.portName })),
    )
    expect(outputs.map((row) => row.portName)).toEqual(['explicit'])
  })

  test('P0-2：心跳推进 revision / lease 之后，attach 时冻结的 token 仍能开 effect 并结算', async () => {
    const db = harness.db
    const seeded = await seedClaimedTask(db)
    const refreshed = await seeded.persistence.ownership.heartbeat({
      token: seeded.token,
      now: Date.now() + 5,
      leaseMs: 120_000,
    })
    expect(refreshed.ownerRevision).toBeGreaterThan(seeded.token.ownerRevision)
    const pathJson = canonicalJson(rootPath(seeded.taskId))
    const prepared = await seeded.persistence.effects.prepareAndAcquire({
      token: seeded.token,
      intentId: seeded.intentId,
      operationKey: `${seeded.taskId}:process:agent`,
      executionLineageId: seeded.taskId,
      operationFamilyKey: operationFamilyKey({
        executionLineageId: seeded.taskId,
        slotPath: rootPath(seeded.taskId),
        effectKind: 'process',
        stableActionOrdinal: 'managed-agent',
      }),
      operationGeneration: 0,
      kind: 'process',
      requestHash: requestHash({ argv: ['/opt/opencode'] }),
      slotPathJson: pathJson,
      slotPathDigest: requestHash(pathJson),
      candidateId: `agent:${seeded.runId}`,
      recoveryClass: 'managed-process-preactivation',
      classifierVersion: 'rfc328-managed-process-v1',
      transportPolicyVersion: 'rfc328-preactivation-v1',
      retryAuthority: 'none',
      resourceKeys: [`process:${seeded.taskId}:${seeded.runId}`],
    })
    await seeded.persistence.effects.settle({
      token: seeded.token,
      effectId: prepared.effectId,
      attemptId: prepared.attemptId,
      state: 'failed-not-applied',
      applicationEvidence: 'definitely-not-applied',
      retryAuthority: 'none',
      failureCode: 'test-settled-after-heartbeat',
    })
    await expectSettledEffect(db, seeded, prepared, 'test-settled-after-heartbeat')
  })

  test('P0-2：没有心跳时，同一真实工厂仍创建并结算非空 effect 和资源围栏', async () => {
    const db = harness.db
    const seeded = await seedClaimedTask(db)
    const pathJson = canonicalJson(rootPath(seeded.taskId))
    const prepared = await seeded.persistence.effects.prepareAndAcquire({
      token: seeded.token,
      intentId: seeded.intentId,
      operationKey: `${seeded.taskId}:process:agent`,
      executionLineageId: seeded.taskId,
      operationFamilyKey: operationFamilyKey({
        executionLineageId: seeded.taskId,
        slotPath: rootPath(seeded.taskId),
        effectKind: 'process',
        stableActionOrdinal: 'managed-agent',
      }),
      operationGeneration: 0,
      kind: 'process',
      requestHash: requestHash({ argv: ['/opt/opencode'] }),
      slotPathJson: pathJson,
      slotPathDigest: requestHash(pathJson),
      candidateId: `agent:${seeded.runId}`,
      recoveryClass: 'managed-process-preactivation',
      classifierVersion: 'rfc328-managed-process-v1',
      transportPolicyVersion: 'rfc328-preactivation-v1',
      retryAuthority: 'none',
      resourceKeys: [`process:${seeded.taskId}:${seeded.runId}`],
    })
    await seeded.persistence.effects.settle({
      token: seeded.token,
      effectId: prepared.effectId,
      attemptId: prepared.attemptId,
      state: 'failed-not-applied',
      applicationEvidence: 'definitely-not-applied',
      retryAuthority: 'none',
      failureCode: 'test-settled-without-heartbeat',
    })
    await expectSettledEffect(db, seeded, prepared, 'test-settled-without-heartbeat')
  })
})

describeEachProvider(
  'RFC-746: text that PostgreSQL cannot parse on the way through an execution',
  (harness) => {
    // A shard key is an item an agent wrote, a request comes from a page, and a receipt quotes a program. PostgreSQL reads
    // the columns they end in as JSON: the statement it refuses there is the one that admits, starts or settles the run,
    // and the task stays "running".
    const bad = `a\0b ${'\u{1f600}'.slice(0, 1)}`
    const good = 'a\ufffdb \ufffd'
    const slots: readonly LineageSlot[] = [
      { stableNodeKey: 'fan-out', frozenOccurrenceKey: bad, workflowRevision: 1 },
    ]

    test('the run is admitted, an effect opens under its path, and the receipt settles it', async () => {
      const db = harness.db
      const seeded = await seedClaimedTask(db, { slots, payload: { v: 1, note: bad } })
      const slotPath = [...rootPath(seeded.taskId), ...slots]
      const cleanPath = [
        ...rootPath(seeded.taskId),
        { stableNodeKey: 'fan-out', frozenOccurrenceKey: good, workflowRevision: 1 },
      ]
      const { taskExecutionIntents, taskExecutionEffects, taskExecutionEffectAttempts } =
        tablesOf(db)
      const [intent] = await db
        .select()
        .from(taskExecutionIntents)
        .where(eq(taskExecutionIntents.id, seeded.intentId))
      expect(JSON.parse(intent!.payloadJson)).toEqual({ v: 1, note: good })
      expect(JSON.parse(intent!.slotPathJson)).toEqual(cleanPath)

      const slotPathJson = encodeLineageSlotPath(slotPath)
      const open = async () =>
        await seeded.persistence.effects.prepareAndAcquire({
          token: seeded.token,
          intentId: seeded.intentId,
          operationKey: `${seeded.taskId}:process:agent`,
          executionLineageId: seeded.taskId,
          operationFamilyKey: operationFamilyKey({
            executionLineageId: seeded.taskId,
            slotPath,
            effectKind: 'process',
            stableActionOrdinal: 'managed-agent',
          }),
          operationGeneration: 0,
          kind: 'process',
          requestHash: requestHash({ argv: ['/opt/opencode'] }),
          slotPathJson,
          slotPathDigest: requestHash(slotPathJson),
          candidateId: `agent:${seeded.runId}`,
          recoveryClass: 'managed-process-preactivation',
          classifierVersion: 'rfc328-managed-process-v1',
          transportPolicyVersion: 'rfc328-preactivation-v1',
          retryAuthority: 'none',
          recoveryDescriptorJson: JSON.stringify({ command: bad }),
          resourceKeys: [`process:${seeded.taskId}:${seeded.runId}`],
        })
      const prepared = await open()
      await seeded.persistence.effects.settle({
        token: seeded.token,
        effectId: prepared.effectId,
        attemptId: prepared.attemptId,
        state: 'succeeded',
        applicationEvidence: 'applied',
        retryAuthority: 'none',
        receiptJson: JSON.stringify({ output: bad }),
      })
      const [effect] = await db
        .select()
        .from(taskExecutionEffects)
        .where(eq(taskExecutionEffects.id, prepared.effectId))
      const [attempt] = await db
        .select()
        .from(taskExecutionEffectAttempts)
        .where(eq(taskExecutionEffectAttempts.id, prepared.attemptId))
      expect(effect!.state).toBe('succeeded')
      expect(JSON.parse(effect!.slotPathJson)).toEqual(cleanPath)
      // The digest is compared with the path's own wherever the two are read together.
      expect(effect!.slotPathDigest).toBe(requestHash(effect!.slotPathJson))
      expect(JSON.parse(attempt!.recoveryDescriptorJson!)).toEqual({ command: good })
      expect(JSON.parse(attempt!.receiptJson!)).toEqual({ output: good })
    })

    /** Only SQLite could store such a path before, and the task keeps it as it is. */
    async function taskWithOldPath(db: PersistenceDb): Promise<string> {
      const taskId = `t7_${ulid()}`
      const snapshot = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
      await workflowFixture(db, {
        id: `wf_${taskId}`,
        name: 'rfc746-old-path',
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
        status: 'failed',
        inputs: '{}',
        startedAt: Date.now() - 1_000,
        executionLineageId: taskId,
        lineageSlotPathJson: canonicalJson([...rootPath(taskId), ...slots]),
      })
      return taskId
    }

    test('a task whose own path was stored with the character is continued', async () => {
      const db = harness.db
      const taskId = await taskWithOldPath(db)
      const submitted = await submitContinuation(db, {
        taskId,
        intentId: `intent_${ulid()}`,
        kind: 'resume',
        source: 'rest',
        actorUserId: 'actor-1',
        payload: { v: 1, note: bad },
        now: Date.now(),
        advanceOperationGeneration: false,
      })
      const { taskExecutionIntents } = tablesOf(db)
      const [intent] = await db
        .select()
        .from(taskExecutionIntents)
        .where(eq(taskExecutionIntents.id, submitted.intentId))
      expect(JSON.parse(intent!.payloadJson)).toEqual({ v: 1, note: good })
      expect(intent!.slotPathJson).not.toContain('\\u0000')
      expect(JSON.parse(intent!.authorizationScopeJson!)).toMatchObject({
        slotPath: JSON.parse(intent!.slotPathJson) as unknown,
      })
    })

    test('an operation whose outcome nobody knows is still found under such a path', async () => {
      // The operation is recorded under the path as it is stored today, the task holds the old spelling of the same path.
      // Taken for another path, the operation would be repeated without asking anybody.
      const db = harness.db
      const taskId = await taskWithOldPath(db)
      const slotPathJson = encodeLineageSlotPath([...rootPath(taskId), ...slots])
      const { taskExecutionLineageOperationRecords } = tablesOf(db)
      const decisionId = ulid()
      await insertOne(db, taskExecutionLineageOperationRecords, {
        id: decisionId,
        recordKind: 'replay-decision',
        executionLineageId: taskId,
        operationFamilyKey: `family_${taskId}`,
        operationGeneration: 0,
        lastOutcome: 'outcome-unknown',
        requestHash: requestHash({ argv: ['/opt/opencode'] }),
        slotPathJson,
        slotPathDigest: requestHash(slotPathJson),
        rootAnchorTaskId: taskId,
        decisionState: 'requires-actor',
        recordRevision: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      const resume = async (source: 'auto' | 'rest', actorUserId: string | null) =>
        await submitContinuation(db, {
          taskId,
          intentId: `intent_${ulid()}`,
          kind: 'resume',
          source,
          actorUserId,
          payload: { v: 1 },
          now: Date.now(),
          advanceOperationGeneration: false,
        })
      await expect(resume('auto', null)).rejects.toMatchObject({
        code: 'task-execution-outcome-unknown',
      })
      const submitted = await resume('rest', 'actor-1')
      const [decision] = await db
        .select()
        .from(taskExecutionLineageOperationRecords)
        .where(eq(taskExecutionLineageOperationRecords.id, decisionId))
      expect(decision).toMatchObject({
        decisionState: 'actor-replay-authorized',
        boundIntentId: submitted.intentId,
      })
    })
  },
)

test('源码锁：每个 PG owner 围栏都先读环境上下文；effect 账本围栏不再对 revision / lease 做等值', () => {
  const infrastructure = resolve(
    import.meta.dir,
    '..',
    'src',
    'modules',
    'task-execution',
    'infrastructure',
  )
  // 环境上下文只在中立原语里读一次；其余写手一律经 `fenceTaskWrite` 拿围栏，不各自再读一遍
  // （RFC-359 W4-D24：租约那份合一时就改成了委派）。
  expect(readFileSync(resolve(infrastructure, 'ownedTaskExecution.ts'), 'utf8')).toContain(
    'currentTaskExecutionContext(',
  )
  const leases = readFileSync(resolve(infrastructure, 'runtimeSessionLeaseOperations.ts'), 'utf8')
  expect(leases).toContain('fenceTaskWrite(tx, { taskId, now })')
  expect(leases).not.toContain('currentTaskExecutionContext(')
  // RFC-359 W8：effect 账本合一后围栏就是中立原语 `assertTaskOwnerTx`（owner 行条件 UPDATE），
  // 私有 assertOwner 连同它对 revision / lease 的等值判定一起消失。
  const effects = readFileSync(resolve(infrastructure, 'taskExecutionEffectPersistence.ts'), 'utf8')
  expect(effects).toContain('assertTaskOwnerTx(tx,')
  expect(effects).not.toContain('token.ownerRevision')
  expect(effects).not.toContain('token.leaseUntil')
  // RFC-359 W7：协作运行期机制合一后，围栏由中立的 `fenceTaskWrite` 统一取——它自己
  // 「显式上下文 > 环境上下文 > 无主围栏」，不再各 provider 抄一遍。
  const fence = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      'infrastructure',
      'ownedTaskExecution.ts',
    ),
    'utf8',
  )
  expect(fence).toContain('currentTaskExecutionContext(input.taskId)')
  // RFC-684: the cross-clarify short circuit's fence is its session's `fence` member (on the write transaction), called
  // by the use case in application with HEAD's input. RFC-736: it reaches the primitive through task-execution's bindings.
  const collaboration = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'collaboration',
      'infrastructure',
      'clarify',
      'roundStore.ts',
    ),
    'utf8',
  )
  expect(collaboration).toContain('return taskExecutionParticipants.fenceTaskWrite(tx, input)')
  const bindings = readFileSync(
    resolve(import.meta.dir, '..', 'src', 'bootstrap', 'crossContextClosure.ts'),
    'utf8',
  )
  expect(bindings).toContain('\n    fenceTaskWrite,\n')
  const shortCircuit = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'collaboration',
      'application',
      'clarify',
      'crossClarifyShortCircuit.ts',
    ),
    'utf8',
  )
  expect(shortCircuit).toContain('await session.fence({')
})
