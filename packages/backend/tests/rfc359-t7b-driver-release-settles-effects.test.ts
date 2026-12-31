import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
import {
  nodeRunFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createLogger } from '@/platform/logging/logger'
// RFC-359 W1-T7b（P0-10）—— 驱动释放时清算 process effect，两个引擎各跑一遍。
//
// dual-provider-parity-audit-2026-09-04 P0-10：PostgreSQL 的 driver lifecycle 直接
// `releaseAfterStop`，而 PG 的 owner 释放一看到还开着的 effect 就抛 `task-execution-recovery-required`
// ——每个跑过子进程的任务在 PG 上都以 owner 卡死收场。释放序列现在只有一份
// （`infrastructure/taskDriverRelease.ts`），静默清算也只有一份（`infrastructure/effectQuiescence.ts`），
// 这里通过 `TaskExecutionPersistence` 的命名端口在两个 provider 上驱动同一段序列。
// SQLite 的黄金锁（rfc328-durable-ownership.test.ts）仍保留。

import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'

import {
  DAEMON_INTERRUPTION_ABORT_REASONS,
  DAEMON_SHUTDOWN_ABORT_REASON,
  isTerminalTaskStatus,
  TASK_STATUS,
} from '@agent-workflow/shared'
import { attachAfterCommitEventPump } from '@/platform/events/committed/runtime'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createProviderTaskExecutionModule,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import type { TaskEffectAttemptPreparation } from '@/modules/task-execution/application/ports/taskExecutionEffectStore'
import {
  HOSTED_EXECUTION_RECOVERY_CLASS,
  operationFamilyKey,
  requestHash,
} from '@/modules/task-execution/domain/executionEffect'
import {
  canonicalJson,
  type CanonicalContinuationRequest,
  type LineageSlot,
} from '@/modules/task-execution/domain/executionIntent'
import {
  createExclusiveDaemonLockProof,
  createVerifiedStopProof,
  ownershipTokenKey,
  ownershipTuple,
} from '@/modules/task-execution/domain/ownership'
import {
  resolveQuiescedManagedProcesses,
  resolveQuiescenceAuthority,
} from '@/modules/task-execution/infrastructure/effectQuiescence'
import { releaseTaskDriverAndFinalize } from '@/modules/task-execution/infrastructure/taskDriverRelease'
import { describeEachProvider } from './helpers/eachProvider'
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

async function seedTask(db: PersistenceDb, taskId: string): Promise<void> {
  const snapshot = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'rfc359-t7b',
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
    startedAt: 1,
    executionLineageId: taskId,
    lineageSlotPathJson: canonicalJson(rootPath(taskId)),
  })
}

/**
 * 一个被本进程 owner 认领、挂在 runtime registry 上、带一条 pre-activated managed-process
 * attempt 的任务——即子进程节点在 driver 释放前的真实形状。
 */
async function seedOwnedProcessEffect(
  db: PersistenceDb,
  over: {
    readonly runStatus?: 'done' | 'failed' | 'running'
    readonly spawned?: boolean
    readonly errorMessage?: string
    readonly recoveryClass?: string
  } = {},
) {
  const taskId = `t7b_${ulid()}`
  await seedTask(db, taskId)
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
  await submitIntent(db, { request: continuation(taskId), intentId })
  const claimed = await module.claimPersisted({ intentId })
  const controller = new AbortController()
  const attached = module.runtimeRegistry.tryAttach({
    token: claimed.token,
    intentId,
    permit: claimed.permit,
    controller,
  })
  module.claimGate.leave(claimed.permit)
  expect(attached).toBe('attached')

  const runId = ulid()
  await nodeRunFixture(db, {
    id: runId,
    taskId,
    nodeId: 'worker',
    status: 'running',
    retryIndex: 0,
    iteration: 0,
    ...(over.errorMessage === undefined ? {} : { errorMessage: over.errorMessage }),
  })
  const pathJson = canonicalJson(rootPath(taskId))
  const preparation: TaskEffectAttemptPreparation = {
    token: claimed.token,
    intentId,
    operationKey: `${taskId}:process:agent`,
    executionLineageId: taskId,
    operationFamilyKey: operationFamilyKey({
      executionLineageId: taskId,
      slotPath: rootPath(taskId),
      effectKind: 'process',
      stableActionOrdinal: 'managed-agent',
    }),
    operationGeneration: 0,
    kind: 'process',
    requestHash: requestHash({ argv: ['/opt/opencode'], cwd: '/tmp/worktree' }),
    slotPathJson: pathJson,
    slotPathDigest: requestHash(pathJson),
    candidateId: `agent:${runId}`,
    recoveryClass: over.recoveryClass ?? 'managed-process-preactivation',
    classifierVersion: 'rfc328-managed-process-v1',
    transportPolicyVersion: 'rfc328-preactivation-v1',
    retryAuthority: 'none',
    resourceKeys: [`process:${taskId}:${runId}`],
  }
  const effect = await persistence.effects.prepareAndAcquire(preparation)
  if (over.spawned === true) {
    await persistence.effects.recordProcessSpawn({
      token: claimed.token,
      effectId: effect.effectId,
      attemptId: effect.attemptId,
      nodeRunId: runId,
      pid: 42,
      spawnBinaryPath: '/opt/opencode',
      launchNonce: `${taskId}-nonce`,
    })
  }
  await patchNodeRunFixture(db, { id: runId }, { status: over.runStatus ?? 'done' })
  return {
    taskId,
    intentId,
    runId,
    preparation,
    effect,
    persistence,
    module,
    controller,
    token: claimed.token,
  }
}

/** 把 ownership.read 卡在一个 gate 上，其余方法原样转发；顶层只换 ownership。 */
function withGatedOwnerRead<P extends { readonly ownership: object }>(
  persistence: P,
  gate: Promise<void>,
): P {
  const ownership = persistence.ownership as Record<string, unknown>
  const proto = Object.getPrototypeOf(ownership) as object | null
  const names = new Set<string>([
    ...Object.getOwnPropertyNames(ownership),
    ...(proto !== null && proto !== Object.prototype ? Object.getOwnPropertyNames(proto) : []),
  ])
  const gated: Record<string, unknown> = {}
  for (const name of names) {
    if (name === 'constructor') continue
    const value = ownership[name]
    gated[name] =
      typeof value === 'function'
        ? (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(ownership, args)
        : value
  }
  const read = ownership['read'] as (taskId: string) => Promise<unknown>
  gated['read'] = async (taskId: string) => {
    await gate
    return await read.call(ownership, taskId)
  }
  return { ...persistence, ownership: gated }
}

async function readEffect(db: PersistenceDb, effectId: string) {
  const { taskExecutionEffects, taskExecutionEffectAttempts, taskExecutionEffectFences } =
    tablesOf(db)
  const effect = (
    await db.select().from(taskExecutionEffects).where(eq(taskExecutionEffects.id, effectId))
  )[0]!
  const attempts = await db
    .select()
    .from(taskExecutionEffectAttempts)
    .where(eq(taskExecutionEffectAttempts.effectId, effectId))
  const fences = await db
    .select()
    .from(taskExecutionEffectFences)
    .where(eq(taskExecutionEffectFences.effectAttemptId, attempts[0]!.id))
  return { effect, attempt: attempts[0]!, fences }
}

async function readOwner(db: PersistenceDb, taskId: string) {
  const { taskExecutionOwners } = tablesOf(db)
  return (
    await db.select().from(taskExecutionOwners).where(eq(taskExecutionOwners.taskId, taskId))
  )[0]!
}

describeEachProvider('RFC-359 T7b —— 驱动释放清算 process effect（P0-10）', (harness) => {
  test('有 spawn receipt 且 run 已终态 → effect succeeded、fence 释放、owner released、intent completed', async () => {
    const db = harness.db
    const seeded = await seedOwnedProcessEffect(db, { spawned: true, runStatus: 'done' })
    const finalized: string[] = []
    await releaseTaskDriverAndFinalize(
      {
        registry: seeded.module.runtimeRegistry,
        persistence: seeded.persistence,
        log: createLogger('rfc359-release'),
        stopHeartbeat: () => {},
        finalizeWorkspace: async (taskId) => {
          finalized.push(taskId)
        },
      },
      { taskId: seeded.taskId, controller: seeded.controller },
    )
    expect(finalized).toEqual([seeded.taskId])
    const { effect, attempt, fences } = await readEffect(db, seeded.effect.effectId)
    expect(attempt.state).toBe('succeeded')
    expect(attempt.applicationEvidence).toBe('applied')
    expect(effect.state).toBe('succeeded')
    expect(fences.length).toBeGreaterThan(0)
    expect(fences.every((fence) => fence.releasedAt !== null)).toBe(true)
    const owner = await readOwner(db, seeded.taskId)
    expect(owner.state).toBe('released')
    expect(owner.recoveryCode).toBeNull()
    const { taskExecutionIntents, taskExecutionLineageOperationRecords } = tablesOf(db)
    const intent = (
      await db
        .select({ state: taskExecutionIntents.state })
        .from(taskExecutionIntents)
        .where(eq(taskExecutionIntents.id, seeded.intentId))
    )[0]!
    expect(intent.state).toBe('completed')
    const watermark = (
      await db
        .select()
        .from(taskExecutionLineageOperationRecords)
        .where(eq(taskExecutionLineageOperationRecords.executionLineageId, seeded.taskId))
    ).filter((row) => row.recordKind === 'generation-watermark')
    expect(watermark).toHaveLength(1)
    expect(watermark[0]!.lastOutcome).toBe('succeeded')
    expect(seeded.module.runtimeRegistry.hasTask(seeded.taskId)).toBe(false)
  })

  test('没有 receipt（门控启动器未激活）→ failed-not-applied，owner 照常 released', async () => {
    const db = harness.db
    const seeded = await seedOwnedProcessEffect(db, { spawned: false, runStatus: 'failed' })
    await releaseTaskDriverAndFinalize(
      {
        registry: seeded.module.runtimeRegistry,
        persistence: seeded.persistence,
        log: createLogger('rfc359-release'),
        stopHeartbeat: () => {},
        finalizeWorkspace: async () => {},
      },
      { taskId: seeded.taskId, controller: seeded.controller },
    )
    const { effect, attempt } = await readEffect(db, seeded.effect.effectId)
    expect(attempt.state).toBe('failed-not-applied')
    expect(attempt.failureCode).toBe('daemon-restart-before-process-activation')
    expect(effect.state).toBe('failed')
    expect((await readOwner(db, seeded.taskId)).state).toBe('released')
  })

  test('run 仍在 running（证据不足）→ outcome-unknown 闭合：replay-decision requires-actor、intent failed、owner released', async () => {
    const db = harness.db
    const seeded = await seedOwnedProcessEffect(db, { spawned: true, runStatus: 'running' })
    await releaseTaskDriverAndFinalize(
      {
        registry: seeded.module.runtimeRegistry,
        persistence: seeded.persistence,
        log: createLogger('rfc359-release'),
        stopHeartbeat: () => {},
        finalizeWorkspace: async () => {},
      },
      { taskId: seeded.taskId, controller: seeded.controller },
    )
    const { effect, attempt, fences } = await readEffect(db, seeded.effect.effectId)
    expect(attempt.state).toBe('outcome-unknown')
    expect(attempt.failureCode).toBe('outcome-unknown-after-quiescence')
    expect(effect.state).toBe('outcome-unknown')
    expect(fences.every((fence) => fence.releasedAt !== null)).toBe(true)
    const owner = await readOwner(db, seeded.taskId)
    expect(owner.state).toBe('released')
    expect(owner.recoveryCode).toBe('task-execution-outcome-unknown')
    const { taskExecutionIntents, taskExecutionLineageOperationRecords } = tablesOf(db)
    const intent = (
      await db
        .select()
        .from(taskExecutionIntents)
        .where(eq(taskExecutionIntents.id, seeded.intentId))
    )[0]!
    expect(intent.state).toBe('failed')
    expect(intent.failureCode).toBe('task-execution-outcome-unknown')
    const decision = (
      await db
        .select()
        .from(taskExecutionLineageOperationRecords)
        .where(eq(taskExecutionLineageOperationRecords.executionLineageId, seeded.taskId))
    ).find((row) => row.recordKind === 'replay-decision')
    expect(decision?.decisionState).toBe('requires-actor')
    expect(decision?.sourceEffectId).toBe(seeded.effect.effectId)
  })

  // RFC-328 §7.3 写的是任务随闭合失败，2026-12-31 之前代码里没有这一步：任务停在当时的样子，没有人能让它继续，也看不出原因。
  // 服务自己打断的（在停，或者为切换数据库而暂停），和别的被它打断的任务一样写成 interrupted。
  const endings = TASK_STATUS.flatMap((status) =>
    [undefined, ...DAEMON_INTERRUPTION_ABORT_REASONS].map((reason) => ({ status, reason })),
  )
  for (const { status, reason } of endings) {
    const stays = isTerminalTaskStatus(status)
    const becomes = reason === undefined ? '失败' : '中断'
    test(`闭合时任务是 ${status}${reason === undefined ? '' : `，服务打断了它（${reason}）`} → ${stays ? '已经收场，原样留着' : `写成${becomes}，写明原因，当场告诉别人`}`, async () => {
      const db = harness.db
      const seeded = await seedOwnedProcessEffect(db, { spawned: true, runStatus: 'running' })
      const own = { status, errorSummary: 'its own', errorMessage: 'its own', failedNodeId: 'n' }
      await patchTaskFixture(db, { id: seeded.taskId }, own)
      if (reason !== undefined) seeded.controller.abort(reason)
      const told: string[] = []
      const release = attachAfterCommitEventPump(db, {
        publishNow: async (refs) => void told.push(...refs.map((ref) => ref.eventId)),
      })
      try {
        await releaseTaskDriverAndFinalize(
          {
            registry: seeded.module.runtimeRegistry,
            persistence: seeded.persistence,
            log: createLogger('rfc359-release'),
            stopHeartbeat: () => {},
            finalizeWorkspace: async () => {},
          },
          { taskId: seeded.taskId, controller: seeded.controller },
        )
      } finally {
        release()
      }
      expect((await readOwner(db, seeded.taskId)).state).toBe('released')
      const [task] = await readTaskFixtures(db, { id: seeded.taskId })
      expect(task).toMatchObject(
        stays
          ? own
          : reason === undefined
            ? {
                status: 'failed',
                errorSummary: 'execution-effect-outcome-unknown',
                errorMessage: 'process broke off: its outcome is unknown',
                // 这一步操作属于任务自己，不属于哪个节点。
                failedNodeId: null,
                finishedAt: expect.any(Number),
              }
            : {
                status: 'interrupted',
                errorSummary: 'daemon-restart',
                errorMessage:
                  'the daemon interrupted this task, and process broke off: its outcome is unknown',
                finishedAt: expect.any(Number),
              },
      )
      expect(told).toHaveLength(stays ? 0 : 1)
    })
  }

  test('闭合时几步操作都没有结果 → 写最先断的那一步，不写只是还开着的', async () => {
    const db = harness.db
    const seeded = await seedOwnedProcessEffect(db, { spawned: true, runStatus: 'running' })
    const { effects } = seeded.persistence
    for (const which of ['first', 'second']) {
      const merge = await effects.prepareAndAcquire({
        ...seeded.preparation,
        operationKey: `merge:${which}`,
        operationFamilyKey: `merge:${which}`,
        kind: 'isolation-merge',
        candidateId: `merge:${which}`,
        resourceKeys: [`folder:${seeded.taskId}:${which}`],
      })
      await effects.settle({
        ...merge,
        token: seeded.token,
        state: 'recovery-required',
        applicationEvidence: 'ambiguous',
        retryAuthority: 'none',
        receiptJson: JSON.stringify({ error: `the ${which} is locked` }),
      })
      await Bun.sleep(2) // sleep-ok: the ids of the attempts are in order only from one millisecond to the next
    }
    await releaseTaskDriverAndFinalize(
      {
        registry: seeded.module.runtimeRegistry,
        persistence: seeded.persistence,
        log: createLogger('rfc359-release'),
        stopHeartbeat: () => {},
        finalizeWorkspace: async () => {},
      },
      { taskId: seeded.taskId, controller: seeded.controller },
    )
    expect((await readTaskFixtures(db, { id: seeded.taskId }))[0]).toMatchObject({
      status: 'failed',
      errorMessage: 'isolation-merge broke off: the first is locked',
    })
  })

  test('node_run 留着 child-unkillable → owner recovery-required，effect 原样留给 successor 屏障', async () => {
    const db = harness.db
    const seeded = await seedOwnedProcessEffect(db, {
      spawned: true,
      runStatus: 'failed',
      errorMessage: 'child-unkillable: pid 42 survived SIGKILL',
    })
    await releaseTaskDriverAndFinalize(
      {
        registry: seeded.module.runtimeRegistry,
        persistence: seeded.persistence,
        log: createLogger('rfc359-release'),
        stopHeartbeat: () => {},
        finalizeWorkspace: async () => {},
      },
      { taskId: seeded.taskId, controller: seeded.controller },
    )
    const owner = await readOwner(db, seeded.taskId)
    expect(owner.state).toBe('recovery-required')
    expect(owner.recoveryCode).toBe('child-unkillable')
    const { effect, attempt } = await readEffect(db, seeded.effect.effectId)
    expect(effect.state).toBe('open')
    expect(attempt.state).toBe('acting')
  })

  // 2026-12 之前，有序停机把仍在平台上运行的执行当作「结果未知」闭合并交还 owner：下一个服务找不到
  // 可恢复的东西，于是取消了那个仍在工作的 agent，任务停在等人手动继续。
  for (const [name, recoveryClass, abortReason, left] of [
    [
      '托管执行 + 守护进程停机',
      HOSTED_EXECUTION_RECOVERY_CLASS,
      DAEMON_SHUTDOWN_ABORT_REASON,
      true,
    ],
    ['托管执行 + 用户取消', HOSTED_EXECUTION_RECOVERY_CLASS, 'user-cancel', false],
    ['本机进程 + 守护进程停机', undefined, DAEMON_SHUTDOWN_ABORT_REASON, false],
  ] as const)
    test(`仍开着的执行：${name} → ${left ? '原样留给下一个服务的恢复' : '照旧闭合并交还 owner'}`, async () => {
      const db = harness.db
      // 另一个任务仍开着的托管执行与本任务无关。
      await seedOwnedProcessEffect(db, {
        spawned: true,
        runStatus: 'running',
        recoveryClass: HOSTED_EXECUTION_RECOVERY_CLASS,
      })
      const seeded = await seedOwnedProcessEffect(db, {
        spawned: true,
        runStatus: 'running',
        ...(recoveryClass === undefined ? {} : { recoveryClass }),
      })
      seeded.controller.abort(abortReason)
      await releaseTaskDriverAndFinalize(
        {
          registry: seeded.module.runtimeRegistry,
          persistence: seeded.persistence,
          log: createLogger('rfc359-release'),
          stopHeartbeat: () => {},
          finalizeWorkspace: async () => {},
        },
        { taskId: seeded.taskId, controller: seeded.controller },
      )
      const { effect, attempt } = await readEffect(db, seeded.effect.effectId)
      expect([effect.state, attempt.state]).toEqual(
        left ? ['open', 'acting'] : ['outcome-unknown', 'outcome-unknown'],
      )
      const owner = await readOwner(db, seeded.taskId)
      expect([owner.state, owner.recoveryCode]).toEqual(
        left
          ? ['recovery-required', 'hosted-execution-retained']
          : ['released', 'task-execution-outcome-unknown'],
      )
      // 本进程不再驱动它；这两种结局都不挡停机。
      expect(seeded.module.runtimeRegistry.hasTask(seeded.taskId)).toBe(false)
    })

  test('两阶段停机：awaitStopped 只在库里 owner 行转移后才被唤醒，successor 随即可认领（RFC-092 S-1 回归）', async () => {
    const db = harness.db
    const seeded = await seedOwnedProcessEffect(db, { spawned: true, runStatus: 'done' })
    const registry = seeded.module.runtimeRegistry
    const ticket = { token: seeded.token, tokenKey: ownershipTokenKey(seeded.token) }
    const ownerStateWhenWoken: string[] = []
    const waiter = registry.awaitStopped(ticket).then(async (result) => {
      ownerStateWhenWoken.push((await readOwner(db, seeded.taskId)).state)
      return result
    })
    let finalizeStarted = false
    // 把库里 owner 行的转移卡在第一步（读 owner 行）上，好确定地观察「运行时已停、库里还没转移完」这段窗口。
    let openGate!: () => void
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    // 端口对象是冻结的、方法可能在原型上：逐个方法转发，只替换 read（Proxy 会撞冻结对象的不变量）。
    const gatedPersistence = withGatedOwnerRead(seeded.persistence, gate)
    const releasing = releaseTaskDriverAndFinalize(
      {
        registry,
        persistence: gatedPersistence,
        log: createLogger('rfc359-release'),
        stopHeartbeat: () => {},
        finalizeWorkspace: async () => {
          finalizeStarted = true
        },
      },
      { taskId: seeded.taskId, controller: seeded.controller },
    )
    // 运行时一停（release 已记下停机结果），driver 不再算「在跑」——准入不该再拒；
    // 但 token 仍归本进程：successor 的 tryAttach 在 settle 之前被拒，等待者要等 settle。
    while (registry.hasTask(seeded.taskId)) await new Promise((resolve) => setTimeout(resolve, 1))
    expect(registry.tokenForTask(seeded.taskId)).toEqual(seeded.token)
    let settled = false
    void waiter.then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(settled).toBe(false)
    expect((await readOwner(db, seeded.taskId)).state).toBe('claimed')
    openGate()
    expect(await waiter).toMatchObject({ kind: 'released' })
    // 被唤醒时库里已经不是 'claimed'（此前是 'claimed'：等待者一认领就撞 already has owner state）。
    expect(ownerStateWhenWoken).toEqual(['released'])
    expect(registry.tokenForTask(seeded.taskId)).toBeNull()
    await releasing
    expect(finalizeStarted).toBe(true)
    // successor：同一任务的新 intent 立刻能认领到新 epoch。
    const nextIntentId = `intent_${ulid()}`
    await submitIntent(db, {
      request: { ...continuation(seeded.taskId), kind: 'resume' },
      intentId: nextIntentId,
    })
    const next = await seeded.module.claimPersisted({ intentId: nextIntentId })
    seeded.module.claimGate.leave(next.permit)
    expect(next.token.epoch).toBe(seeded.token.epoch + 1)
    expect((await readOwner(db, seeded.taskId)).state).toBe('claimed')
  })

  test('过期 / 重复的 driver finally 不碰库：controller 不匹配就直接返回', async () => {
    const db = harness.db
    const seeded = await seedOwnedProcessEffect(db, { spawned: true, runStatus: 'done' })
    let finalized = 0
    await releaseTaskDriverAndFinalize(
      {
        registry: seeded.module.runtimeRegistry,
        persistence: seeded.persistence,
        log: createLogger('rfc359-release'),
        stopHeartbeat: () => {},
        finalizeWorkspace: async () => {
          finalized += 1
        },
      },
      { taskId: seeded.taskId, controller: new AbortController() },
    )
    expect(finalized).toBe(0)
    expect((await readOwner(db, seeded.taskId)).state).toBe('claimed')
    expect((await readEffect(db, seeded.effect.effectId)).effect.state).toBe('open')
    expect(seeded.module.runtimeRegistry.hasTask(seeded.taskId)).toBe(true)
  })

  test('successor-daemon 权威：owner 已 revoked + 新一代锁证明 → 同一份清算；同代证明被拒', async () => {
    const db = harness.db
    const seeded = await seedOwnedProcessEffect(db, { spawned: true, runStatus: 'done' })
    const oldOwner = await readOwner(db, seeded.taskId)
    const { taskExecutionOwners } = tablesOf(db)
    await db
      .update(taskExecutionOwners)
      .set({ state: 'revoked', revision: oldOwner.revision + 1 })
      .where(eq(taskExecutionOwners.taskId, seeded.taskId))
    const sameGeneration = createExclusiveDaemonLockProof({
      daemonGeneration: oldOwner.daemonGeneration,
      acquiredAt: 10,
      lockReceiptDigest: 'lock-same',
    })
    expect(() =>
      resolveQuiescenceAuthority({
        authority: 'successor-daemon',
        owner: ownershipTuple(seeded.token),
        expectedRevision: oldOwner.revision + 1,
        lockProof: sameGeneration,
      }),
    ).toThrow('managed-process successor recovery requires a new daemon generation')
    const resolution = await resolveQuiescedManagedProcesses(db, {
      authority: 'successor-daemon',
      owner: ownershipTuple(seeded.token),
      expectedRevision: oldOwner.revision + 1,
      lockProof: createExclusiveDaemonLockProof({
        daemonGeneration: `gen-${ulid()}`,
        acquiredAt: 10,
        lockReceiptDigest: 'lock-next',
      }),
      quiescenceEvidenceDigest: 'orphan-reaper-done',
      now: 11,
    })
    expect(resolution.resolvedEffectIds).toEqual([seeded.effect.effectId])
    expect(resolution.unresolvedEffectIds).toEqual([])
    expect((await readEffect(db, seeded.effect.effectId)).effect.state).toBe('succeeded')
  })

  test('exact-stop 权威：停机证明必须对上 token 与 owner revision', async () => {
    const db = harness.db
    const seeded = await seedOwnedProcessEffect(db, { spawned: true, runStatus: 'done' })
    const owner = await readOwner(db, seeded.taskId)
    const mismatched = createVerifiedStopProof({
      taskId: seeded.taskId,
      ownerRevision: owner.revision + 7,
      epoch: seeded.token.epoch,
      evidenceDigest: 'stop',
      verifiedAt: 5,
    })
    await expect(
      resolveQuiescedManagedProcesses(db, {
        authority: 'exact-stop',
        token: seeded.token,
        expectedRevision: owner.revision,
        proof: mismatched,
        quiescenceEvidenceDigest: 'stop',
      }),
    ).rejects.toThrow('managed-process stop proof does not match the exact owner')
    await expect(
      resolveQuiescedManagedProcesses(db, {
        authority: 'exact-stop',
        token: seeded.token,
        expectedRevision: owner.revision,
        proof: createVerifiedStopProof({
          taskId: seeded.taskId,
          ownerRevision: owner.revision,
          epoch: seeded.token.epoch,
          evidenceDigest: 'stop',
          verifiedAt: 5,
        }),
        quiescenceEvidenceDigest: '',
      }),
    ).rejects.toThrow('managed-process recovery requires quiescence evidence')
    expect((await readEffect(db, seeded.effect.effectId)).effect.state).toBe('open')
  })
})

test('源码锁：两个 provider 的 driver lifecycle 都委托同一份释放序列，PG recovery 不再自带清算', () => {
  const infrastructure = resolve(
    import.meta.dir,
    '..',
    'src',
    'modules',
    'task-execution',
    'infrastructure',
  )
  // RFC-359 AC-1（plan §5hm）：driver lifecycle 那一对**已经合成一份**，
  // 所以「两份都委托同一个释放序列」升级成更强的事实：**只有一份**。
  // PG 那份必须不存在——否则有人又开了第二个副本，这条就该红。
  expect(
    existsSync(resolve(infrastructure, 'postgresqlTaskDriverLifecycle.ts')),
    'driver lifecycle 不该再有 provider 专属副本（plan §5hm 已合一）',
  ).toBe(false)
  const lifecycleSource = readFileSync(resolve(infrastructure, 'taskDriverLifecycle.ts'), 'utf8')
  expect(lifecycleSource).toContain("from './taskDriverRelease'")
  expect(lifecycleSource).not.toContain('releaseAfterStop(')
  expect(lifecycleSource).not.toContain('markRecoveryRequired(')
  // 认领方式是唯一按引擎不同的那一格，由装配方交闭包决定；实现本身不许再问引擎。
  expect(lifecycleSource).not.toContain("provider === '")
  // RFC-359 W8：恢复实现本身也合一了（此前 sqlite/postgresqlTaskExecutionRecovery.ts 一对），
  // 清算全部经 effectQuiescence.ts，恢复模块里不再有任何 provider 私有的清算副本。
  const recovery = readFileSync(resolve(infrastructure, 'taskExecutionRecovery.ts'), 'utf8')
  expect(recovery).toContain("from './effectQuiescence'")
  expect(recovery).not.toContain('async function resolveManagedProcesses(')
  expect(recovery).not.toContain('async function closeOutcomeUnknown(')
  expect(recovery).not.toContain('async function resolveCodeHostMutations(')
  // RFC-359 W8：effect 账本端口本身也合一了（此前 sqlite/postgresqlTaskExecutionEffectPersistence.ts
  // 一对），静默清算的四个方法在唯一那份实现里委托 effectQuiescence.ts。
  const effects = readFileSync(resolve(infrastructure, 'taskExecutionEffectPersistence.ts'), 'utf8')
  expect(effects).toContain("from './effectQuiescence'")
})
