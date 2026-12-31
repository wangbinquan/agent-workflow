import type { NodeRunFactSnapshot } from '../application/ports/nodeRunQueries'
import { writeNodeRunOutputInTx } from './nodeExecutionPersistence'
import { nodeRunReadColumns } from './nodeRunQueries'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
// RFC-359 W1-T7b（P0-10）—— effect 静默清算的**一份**实现，两个引擎共用。
//
// 此前 SQLite 侧是 `sqliteTaskExecutionEffect.ts` 的同步 `resolveQuiescedManagedProcesses` /
// `closeOutcomeUnknownAndRelease`（dbTxSync），PostgreSQL 侧是 `postgresqlTaskExecutionRecovery.ts`
// 里只认 successor-daemon 权威的另一份 `resolveManagedProcesses` / `closeOutcomeUnknown`。
// 结果是 PostgreSQL 的驱动释放路径（exact-stop 权威）没有任何清算可调：`releaseAfterStop`
// 一看到还开着的 process effect 就抛 `task-execution-recovery-required`，每个跑过子进程的任务
// 都在 PG 上以 owner 卡死收场（dual-provider-parity-audit-2026-09-04 P0-10）。
//
// 这里只写一次：同一套证据判定（spawn receipt ↔ node_run 的 pid / launchNonce / binary）、
// 同一张 attempt 转移表、同一个 watermark / replay-decision 账本、同一个 owner 围栏。两种权威
// （exact-stop：本进程的 owner 拿着停机证明；successor-daemon：新一代 daemon 拿着独占锁证明）
// 只差「允许的 owner 状态」与「证明如何对上 owner」，都在 `resolveQuiescenceAuthority` 里判完再进事务。
//
// RFC-397：READ COMMITTED + owner / 任务根行锁 + 排序的 family advisory 锁；40001 / 40P01
// 整笔重放。runtime 已停仍可能与同 lineage 的其它任务竞争；SQLite BEGIN IMMEDIATE 已独占。

import { insertOne } from '@/platform/persistence/singleInsert'

import {
  allowedFromForTaskEvent,
  cleanJsonText,
  DAEMON_RESTART_ERROR_SUMMARY,
  targetForTaskEvent,
} from '@agent-workflow/shared'
import { and, asc, eq, inArray, isNull, like } from 'drizzle-orm'
import { ulid } from 'ulid'

import { publishCommittedEventsAfterCommit } from '@/platform/events/committed/runtime'
import type { CommittedEventRef } from '@/platform/events/committed/types'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import { withTaskExecutionAggregateWrite } from './ownedTaskExecution'
import { taskAggregateWrite } from './taskDefinitionWriteParticipant'
import { taskReadColumns } from './taskRepositorySql'
import { writeTaskRuntimeLifecycleInTx } from './taskRuntimeLifecyclePersistence'
import type {
  ManagedProcessQuiescenceAuthority,
  ManagedProcessQuiescenceInput,
  RecoveredManagedProcessResolution,
} from '../application/ports/taskExecutionEffectStore'
import { TaskExecutionError } from '../application/taskExecutionError'
import { terminalizeTaskExecutionIntentsInTx } from './taskExecutionIntentTerminalPersistence'
import {
  codeHostRecoveryClass,
  decodeCodeHostRecoveryDescriptor,
  type CodeHostRecoveryDescriptor,
} from '../domain/codeHostRecovery'
import {
  aggregateEffectOutcome,
  assertAttemptTransition,
  HOSTED_EXECUTION_RECOVERY_CLASS,
  type AttemptEvidence,
} from '../domain/executionEffect'
import { canonicalTaskLineageScope, decodeLineageSlotPath } from '../domain/executionIntent'
import type { TaskEngineKind } from '../domain/taskEngine'
import {
  assertExclusiveDaemonLockProof,
  assertOwnershipToken,
  assertVerifiedOutcomeUnknownClosure,
  assertVerifiedStopProof,
  ownershipTuple,
  type ExclusiveDaemonLockProof,
  type OwnerSnapshot,
  type OwnershipToken,
  type OwnershipTuple,
  type TaskOwnerState,
  type VerifiedOutcomeUnknownClosure,
} from '../domain/ownership'

/** RFC-328 pre-activated managed-process attempts are the only shape a quiescence barrier may settle. */
export const MANAGED_PROCESS_RECOVERY_CLASS = 'managed-process-preactivation'

/** Attempt states that still hold the effect open (and its resource fences). */
export const UNRESOLVED_ATTEMPT_STATES = ['prepared', 'acting', 'recovery-required'] as const

type OwnerRow = PersistenceTables['taskExecutionOwners']['$inferSelect']
type EffectRow = PersistenceTables['taskExecutionEffects']['$inferSelect']
type AttemptRow = PersistenceTables['taskExecutionEffectAttempts']['$inferSelect']
type UnresolvedAttempt = Readonly<{ attempt: AttemptRow; effect: EffectRow }>

/** RFC-397：跨任务的 family 不受任务根保护；完整键去重排序后，在首次写入前一次取齐。 */
export async function lockEffectFamiliesTx(
  tx: PersistenceTx,
  families: readonly Pick<EffectRow, 'executionLineageId' | 'operationFamilyKey'>[],
): Promise<void> {
  const keys = [
    ...new Set(
      families.map(
        ({ executionLineageId, operationFamilyKey }) =>
          `task-execution-effect-family:${executionLineageId}:${operationFamilyKey}`,
      ),
    ),
  ].sort()
  for (const key of keys) await engineOf(tx).advisoryLock(tx, key)
}

export interface ResolvedQuiescenceAuthority {
  readonly owner: OwnershipTuple
  readonly expectedRevision: number
  readonly allowedOwnerStates: readonly TaskOwnerState[]
}

/** 证明对上 owner 的纯判定；不碰库。两种权威的差异全部收在这里。 */
export function resolveQuiescenceAuthority(
  input: ManagedProcessQuiescenceAuthority,
): ResolvedQuiescenceAuthority {
  if (input.authority === 'successor-daemon') {
    assertExclusiveDaemonLockProof(input.lockProof)
    if (input.lockProof.daemonGeneration === input.owner.daemonGeneration) {
      throw new Error('managed-process successor recovery requires a new daemon generation')
    }
    return {
      owner: input.owner,
      expectedRevision: input.expectedRevision,
      allowedOwnerStates: ['revoked', 'recovery-required'],
    }
  }
  assertOwnershipToken(input.token)
  assertVerifiedStopProof(input.proof)
  if (
    input.proof.taskId !== input.token.taskId ||
    input.proof.epoch !== input.token.epoch ||
    input.proof.ownerRevision !== input.expectedRevision
  ) {
    throw new Error('managed-process stop proof does not match the exact owner')
  }
  return {
    owner: ownershipTuple(input.token),
    expectedRevision: input.expectedRevision,
    allowedOwnerStates: ['claimed', 'revoked', 'recovery-required'],
  }
}

function parseJsonRecord(value: string | null): Readonly<Record<string, unknown>> | null {
  if (value === null) return null
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : null
  } catch {
    return null
  }
}

/** What an operation that broke off has left as the reason. */
export function brokeOffBecause(receiptJson: string | null): string {
  const reason = parseJsonRecord(receiptJson)?.error
  return typeof reason === 'string' ? reason : 'its outcome is unknown'
}

/**
 * 一条 pre-activated process attempt 在 runtime 静默后能不能被判定。
 * 有 durable spawn receipt 且与 node_run 的 pid / launchNonce / binary 全部对上 ⇒ applied；
 * 没有 receipt 且 attempt 还停在 prepared / acting ⇒ 门控启动器根本没激活目标 ⇒ definitely-not-applied；
 * 其余形状（run 还在跑、receipt 与 run 不符……）一律 null，留给 outcome-unknown 闭合。
 */
export function recoveredManagedProcessEvidence(input: {
  readonly attemptState: AttemptRow['state']
  readonly receiptJson: string | null
  readonly run: Pick<NodeRunFactSnapshot, 'status' | 'pid' | 'spawnLaunchNonce' | 'spawnBinaryPath'>
}): 'applied' | 'definitely-not-applied' | null {
  if (input.run.status === 'pending' || input.run.status === 'running') return null
  if (input.receiptJson === null) {
    return input.attemptState === 'prepared' || input.attemptState === 'acting'
      ? 'definitely-not-applied'
      : null
  }
  if (input.attemptState === 'prepared') return null
  const receipt = parseJsonRecord(input.receiptJson)
  if (receipt === null || receipt.v !== 1) return null
  if (receipt.phase !== 'spawn-receipt' && receipt.phase !== 'reaped') return null
  if (
    typeof receipt.pid !== 'number' ||
    receipt.pid !== input.run.pid ||
    typeof receipt.launchNonce !== 'string' ||
    receipt.launchNonce.length === 0 ||
    receipt.launchNonce !== input.run.spawnLaunchNonce
  ) {
    return null
  }
  if (
    receipt.phase === 'spawn-receipt' &&
    (typeof receipt.spawnBinaryPath !== 'string' ||
      receipt.spawnBinaryPath.length === 0 ||
      receipt.spawnBinaryPath !== input.run.spawnBinaryPath)
  ) {
    return null
  }
  return 'applied'
}

function ownerSnapshot(row: OwnerRow): OwnerSnapshot {
  return {
    taskId: row.taskId,
    ownerId: row.ownerId,
    daemonGeneration: row.daemonGeneration,
    epoch: row.epoch,
    state: row.state,
    leaseUntil: row.leaseUntil,
    revision: row.revision,
  }
}

/** 锁住 owner 行并按元组 / revision / 允许状态围栏。所有清算原子的第一步。 */
async function lockAndAssertOwnerTx(
  tx: PersistenceTx,
  owner: OwnershipTuple,
  expectedRevision: number,
  allowedStates: readonly TaskOwnerState[],
  fencedMessage: string,
): Promise<OwnerRow> {
  const { taskExecutionOwners } = tablesOf(tx)
  await engineOf(tx).lockAggregateRoot(
    tx,
    taskExecutionOwners,
    taskExecutionOwners.taskId,
    owner.taskId,
  )
  const current = (
    await tx
      .select()
      .from(taskExecutionOwners)
      .where(eq(taskExecutionOwners.taskId, owner.taskId))
      .limit(1)
  )[0]
  if (
    current === undefined ||
    current.ownerId !== owner.ownerId ||
    current.daemonGeneration !== owner.daemonGeneration ||
    current.epoch !== owner.epoch ||
    current.revision !== expectedRevision ||
    !allowedStates.includes(current.state)
  ) {
    throw new TaskExecutionError('task-execution-stale-owner', fencedMessage)
  }
  return current
}

async function loadUnresolvedAttemptsTx(
  tx: PersistenceTx,
  taskId: string,
  kind?: EffectRow['kind'],
): Promise<readonly UnresolvedAttempt[]> {
  const { taskExecutionEffectAttempts, taskExecutionEffects } = tablesOf(tx)
  return await tx
    .select({ attempt: taskExecutionEffectAttempts, effect: taskExecutionEffects })
    .from(taskExecutionEffectAttempts)
    .innerJoin(
      taskExecutionEffects,
      eq(taskExecutionEffects.id, taskExecutionEffectAttempts.effectId),
    )
    .where(
      and(
        eq(taskExecutionEffects.taskId, taskId),
        ...(kind === undefined ? [] : [eq(taskExecutionEffects.kind, kind)]),
        eq(taskExecutionEffects.state, 'open'),
        inArray(taskExecutionEffectAttempts.state, [...UNRESOLVED_ATTEMPT_STATES]),
      ),
    )
    .orderBy(
      asc(taskExecutionEffects.operationGeneration),
      asc(taskExecutionEffectAttempts.attemptNo),
    )
}

/** effect ids that still have a prepared / acting / recovery-required attempt. Works on a client or a tx. */
export async function readUnresolvedEffectIds(
  db: PersistenceDb,
  taskId: string,
): Promise<readonly string[]> {
  const { taskExecutionEffects, taskExecutionEffectAttempts } = tablesOf(db)
  const rows = await db
    .select({ effectId: taskExecutionEffects.id })
    .from(taskExecutionEffectAttempts)
    .innerJoin(
      taskExecutionEffects,
      eq(taskExecutionEffects.id, taskExecutionEffectAttempts.effectId),
    )
    .where(
      and(
        eq(taskExecutionEffects.taskId, taskId),
        eq(taskExecutionEffects.state, 'open'),
        inArray(taskExecutionEffectAttempts.state, [...UNRESOLVED_ATTEMPT_STATES]),
      ),
    )
  return [...new Set(rows.map((row) => row.effectId))].sort()
}

/**
 * runtime 停机时无法回收的子进程证据。node_run 行上留着 `child-unkillable` 就不能宣告干净停机——
 * owner 只能进 recovery-required，交给 successor-daemon 的孤儿收割屏障。
 */
export async function readUnreapedProcessCode(
  db: PersistenceDb,
  taskId: string,
): Promise<string | null> {
  const { nodeRuns } = tablesOf(db)
  const row = (
    await db
      .select({ errorMessage: nodeRuns.errorMessage })
      .from(nodeRuns)
      .where(and(eq(nodeRuns.taskId, taskId), like(nodeRuns.errorMessage, '%child-unkillable%')))
      .limit(1)
  )[0]
  return row === undefined ? null : 'child-unkillable'
}

/** Whether the task still has an open attempt whose process runs on the platform. Works on a client or a tx. */
export async function readHostedExecutionOpen(db: PersistenceDb, taskId: string): Promise<boolean> {
  const { taskExecutionEffects, taskExecutionEffectAttempts } = tablesOf(db)
  const rows = await db
    .select({ id: taskExecutionEffectAttempts.id })
    .from(taskExecutionEffectAttempts)
    .innerJoin(
      taskExecutionEffects,
      eq(taskExecutionEffects.id, taskExecutionEffectAttempts.effectId),
    )
    .where(
      and(
        eq(taskExecutionEffects.taskId, taskId),
        eq(taskExecutionEffects.state, 'open'),
        eq(taskExecutionEffectAttempts.recoveryClass, HOSTED_EXECUTION_RECOVERY_CLASS),
        inArray(taskExecutionEffectAttempts.state, [...UNRESOLVED_ATTEMPT_STATES]),
      ),
    )
    .limit(1)
  return rows.length > 0
}

async function upsertWatermarkTx(
  tx: PersistenceTx,
  effect: EffectRow,
  outcome: 'succeeded' | 'failed' | 'outcome-unknown',
  now: number,
): Promise<void> {
  const { taskExecutionLineageOperationRecords } = tablesOf(tx)
  const watermark = (
    await tx
      .select()
      .from(taskExecutionLineageOperationRecords)
      .where(
        and(
          eq(taskExecutionLineageOperationRecords.recordKind, 'generation-watermark'),
          eq(taskExecutionLineageOperationRecords.executionLineageId, effect.executionLineageId),
          eq(taskExecutionLineageOperationRecords.operationFamilyKey, effect.operationFamilyKey),
        ),
      )
      .limit(1)
  )[0]
  if ((watermark?.highestSettledGeneration ?? -1) > effect.operationGeneration) {
    throw new TaskExecutionError(
      'task-execution-recovery-required',
      'recovered generation regressed below retained watermark',
    )
  }
  if (
    watermark !== undefined &&
    watermark.highestSettledGeneration === effect.operationGeneration &&
    (watermark.requestHash !== effect.requestHash ||
      watermark.slotPathDigest !== effect.slotPathDigest)
  ) {
    throw new TaskExecutionError(
      'task-execution-recovery-required',
      'recovered effect digest differs from retained watermark',
    )
  }
  if (watermark === undefined) {
    await insertOne(tx, taskExecutionLineageOperationRecords, {
      id: ulid(),
      recordKind: 'generation-watermark',
      executionLineageId: effect.executionLineageId,
      operationFamilyKey: effect.operationFamilyKey,
      operationGeneration: null,
      highestSettledGeneration: effect.operationGeneration,
      lastOutcome: outcome,
      requestHash: effect.requestHash,
      slotPathJson: effect.slotPathJson,
      slotPathDigest: effect.slotPathDigest,
      rootAnchorTaskId: effect.taskId,
      currentAnchorTaskId: effect.taskId,
      recordRevision: 1,
      createdAt: now,
      updatedAt: now,
    })
    return
  }
  const updated = await tx
    .update(taskExecutionLineageOperationRecords)
    .set({
      highestSettledGeneration: Math.max(
        watermark.highestSettledGeneration ?? -1,
        effect.operationGeneration,
      ),
      lastOutcome: outcome,
      requestHash: effect.requestHash,
      slotPathJson: effect.slotPathJson,
      slotPathDigest: effect.slotPathDigest,
      currentAnchorTaskId: effect.taskId,
      recordRevision: watermark.recordRevision + 1,
      updatedAt: now,
    })
    .where(
      and(
        eq(taskExecutionLineageOperationRecords.id, watermark.id),
        eq(taskExecutionLineageOperationRecords.recordRevision, watermark.recordRevision),
      ),
    )
    .returning({ id: taskExecutionLineageOperationRecords.id })
  if (updated[0] === undefined) {
    throw new TaskExecutionError('task-execution-stale-owner', 'recovery watermark CAS lost')
  }
}

/**
 * 只释放这一枚不可变 attempt 在**本 epoch** 里持有的围栏。
 *
 * RFC-359 W8：`taskExecutionEffectPersistence.ts` 曾把同一段逐字抄成一个私有方法
 * （`releaseFences`）。围栏释放的判据（attempt + 未释放 + 同 epoch 三条一起）是清算语义的一部分，
 * 漏改一侧会让那一侧释放掉**别的 epoch** 的围栏或漏释放本 epoch 的，两边用例都不会红。
 * 静默清算本就是一份实现（本文件），端口只是委托——围栏释放同理。
 */
export async function releaseAttemptFencesTx(
  tx: PersistenceTx,
  attemptId: string,
  epoch: number,
  now: number,
): Promise<void> {
  const { taskExecutionEffectFences } = tablesOf(tx)
  await tx
    .update(taskExecutionEffectFences)
    .set({ releasedAt: now })
    .where(
      and(
        eq(taskExecutionEffectFences.effectAttemptId, attemptId),
        isNull(taskExecutionEffectFences.releasedAt),
        eq(taskExecutionEffectFences.acquiredEpoch, epoch),
      ),
    )
}

/**
 * 清算 RFC-328 的 pre-activated managed-process attempt：有 spawn receipt 的按 node_run 终态判
 * applied，没 receipt 的判 definitely-not-applied；其余形状原样留在 unresolvedEffectIds 里。
 * 调用方先用 `resolveQuiescenceAuthority` 判完权威再进事务。
 */
async function resolveManagedProcessesTx(input: {
  readonly tx: PersistenceTx
  readonly owner: OwnershipTuple
  readonly quiescenceEvidenceDigest: string
  readonly now: number
}): Promise<RecoveredManagedProcessResolution> {
  const { tx, owner, now } = input
  const rows = await loadUnresolvedAttemptsTx(tx, owner.taskId, 'process')
  await lockEffectFamiliesTx(
    tx,
    rows.map(({ effect }) => effect),
  )
  const countByEffect = new Map<string, number>()
  for (const row of rows) {
    countByEffect.set(row.effect.id, (countByEffect.get(row.effect.id) ?? 0) + 1)
  }
  const resolved = new Set<string>()
  const unresolved = new Set<string>()
  for (const { attempt, effect } of rows) {
    if (
      countByEffect.get(effect.id) !== 1 ||
      attempt.epoch !== owner.epoch ||
      attempt.recoveryClass !== MANAGED_PROCESS_RECOVERY_CLASS
    ) {
      unresolved.add(effect.id)
      continue
    }
    const candidate = /^(agent|script):(.+)$/.exec(attempt.candidateId)
    if (candidate === null) {
      unresolved.add(effect.id)
      continue
    }
    const { taskExecutionEffectAttempts, taskExecutionEffects } = tablesOf(tx)
    const { nodeRuns } = tablesOf(tx)
    const run = (
      await tx
        .select(nodeRunReadColumns(tx))
        .from(nodeRuns)
        .where(and(eq(nodeRuns.id, candidate[2]!), eq(nodeRuns.taskId, owner.taskId)))
        .limit(1)
    )[0]
    if (run === undefined) {
      unresolved.add(effect.id)
      continue
    }
    const applicationEvidence = recoveredManagedProcessEvidence({
      attemptState: attempt.state,
      receiptJson: attempt.receiptJson,
      run,
    })
    if (applicationEvidence === null) {
      unresolved.add(effect.id)
      continue
    }
    const attemptState = applicationEvidence === 'applied' ? 'succeeded' : 'failed-not-applied'
    assertAttemptTransition(attempt.state, attemptState)
    const attemptRows = await tx
      .select({
        attemptNo: taskExecutionEffectAttempts.attemptNo,
        state: taskExecutionEffectAttempts.state,
        applicationEvidence: taskExecutionEffectAttempts.applicationEvidence,
      })
      .from(taskExecutionEffectAttempts)
      .where(eq(taskExecutionEffectAttempts.effectId, effect.id))
      .orderBy(asc(taskExecutionEffectAttempts.attemptNo))
    const projected: AttemptEvidence[] = attemptRows.map((row) =>
      row.attemptNo === attempt.attemptNo
        ? { attemptNo: row.attemptNo, state: attemptState, applicationEvidence }
        : {
            attemptNo: row.attemptNo,
            state: row.state,
            applicationEvidence: row.applicationEvidence ?? 'ambiguous',
          },
    )
    let outcome: ReturnType<typeof aggregateEffectOutcome>
    try {
      outcome = aggregateEffectOutcome(projected)
    } catch {
      unresolved.add(effect.id)
      continue
    }
    if (outcome.state === 'outcome-unknown') {
      unresolved.add(effect.id)
      continue
    }
    const failureCode =
      applicationEvidence === 'definitely-not-applied'
        ? 'daemon-restart-before-process-activation'
        : null
    const attemptUpdated = await tx
      .update(taskExecutionEffectAttempts)
      .set({
        state: attemptState,
        applicationEvidence,
        retryAuthority: 'none',
        failureCode,
        settledAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(taskExecutionEffectAttempts.id, attempt.id),
          eq(taskExecutionEffectAttempts.epoch, owner.epoch),
          eq(taskExecutionEffectAttempts.state, attempt.state),
        ),
      )
      .returning({ id: taskExecutionEffectAttempts.id })
    if (attemptUpdated[0] === undefined) {
      throw new TaskExecutionError('task-execution-stale-owner', 'process recovery CAS lost')
    }
    await releaseAttemptFencesTx(tx, attempt.id, owner.epoch, now)
    const effectUpdated = await tx
      .update(taskExecutionEffects)
      .set({
        state: outcome.state,
        failureCode,
        receiptJson: JSON.stringify({
          v: 1,
          recovery: 'daemon-restart-process-barrier',
          quiescenceEvidenceDigest: input.quiescenceEvidenceDigest,
          nodeRunId: run.id,
          nodeRunStatus: run.status,
          appliedAttemptNo: outcome.appliedAttemptNo,
          priorAmbiguityCount: outcome.priorAmbiguityCount,
          priorReceipt: attempt.receiptJson === null ? null : parseJsonRecord(attempt.receiptJson),
        }),
        settledAt: now,
        updatedAt: now,
      })
      .where(and(eq(taskExecutionEffects.id, effect.id), eq(taskExecutionEffects.state, 'open')))
      .returning({ id: taskExecutionEffects.id })
    if (effectUpdated[0] === undefined) {
      throw new TaskExecutionError('task-execution-stale-owner', 'process effect recovery CAS lost')
    }
    await upsertWatermarkTx(tx, effect, outcome.state, now)
    resolved.add(effect.id)
    unresolved.delete(effect.id)
  }
  return {
    resolvedEffectIds: [...resolved].sort(),
    unresolvedEffectIds: [...unresolved].sort(),
  }
}

/** Resolve pre-activated managed-process attempts after the task's runtime went quiet. */
export async function resolveQuiescedManagedProcesses(
  db: PersistenceDb,
  input: ManagedProcessQuiescenceInput,
): Promise<RecoveredManagedProcessResolution> {
  if (input.quiescenceEvidenceDigest.length === 0) {
    throw new Error('managed-process recovery requires quiescence evidence')
  }
  const authority = resolveQuiescenceAuthority(input)
  const now = input.now ?? Date.now()
  return await withTaskExecutionAggregateWrite(db, async (tx) => {
    await lockAndAssertOwnerTx(
      tx,
      authority.owner,
      authority.expectedRevision,
      authority.allowedOwnerStates,
      `task '${authority.owner.taskId}' managed-process recovery was fenced`,
    )
    await taskAggregateWrite.lockTaskAggregateRoot(tx, authority.owner.taskId)
    return await resolveManagedProcessesTx({
      tx,
      owner: authority.owner,
      quiescenceEvidenceDigest: input.quiescenceEvidenceDigest,
      now,
    })
  })
}

/**
 * RFC-359 W10：本文件此前**又抄了一份** `terminalizeTaskExecutionIntentsTx`——与
 * `taskExecutionIntentTerminalPersistence.ts` 的 `terminalizeTaskExecutionIntentsInTx` 逐字节相同
 * （连两条 `task-continuation-stale` 的文案都一样），却因为**同名不同文件**，成对账本与
 * provider 命名账本谁都看不见它：下一个人改了那边、忘了这边，静默清算与源终止就会分道扬镳。
 * 现在只留一条转出，实现只有一份。
 */
export const terminalizeTaskExecutionIntentsTx = terminalizeTaskExecutionIntentsInTx

/** The engine of a workgroup whose members take turns. */
const TURNS: TaskEngineKind = 'workgroup-turns'

/**
 * RFC-328 §7.3: a task that has not ended does so with the closure, whatever it still waits for. Nothing can take it on any
 * more: until a person has allowed the operation to be repeated, every continuation is refused, that of an answer or of a
 * decision as well, and the acts that allow it (a resume, a retry, a sync) are for a task that has stopped. What waits for a
 * person in the task stays open, and is settled after that.
 *
 * It fails, for the reason of the first operation that broke off, or else of the first whose end nobody has seen. If it is the
 * end of the daemon that has cut it short, it is interrupted, as every task is that was at work then: what an agent still does
 * for it at the platform is kept, and a task that has called it takes it up again. A workgroup whose members take turns fails
 * then as well, unless it has been called: nobody is offered to have it go on.
 */
async function endTaskTx(
  tx: PersistenceTx,
  taskId: string,
  unresolved: readonly UnresolvedAttempt[],
  endedByDaemon: boolean,
  now: number,
): Promise<readonly CommittedEventRef[]> {
  const { tasks } = tablesOf(tx)
  const columns = taskReadColumns(tx)
  const [task] = await tx
    .select({
      status: tasks.status,
      errorSummary: tasks.errorSummary,
      parentTaskId: tasks.parentTaskId,
      engineKind: columns.engineKind,
      executionLineageId: columns.executionLineageId,
      lineageSlotPathJson: columns.lineageSlotPathJson,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
  if (task === undefined) return []
  const mayGoOn = task.engineKind !== TURNS || task.parentTaskId !== null
  const interrupted = endedByDaemon && mayGoOn
  const event = { kind: interrupted ? 'interrupt' : 'fail' } as const
  if (!allowedFromForTaskEvent(event).includes(task.status)) return []
  const inOrder = [...unresolved].sort((a, b) => (a.attempt.id < b.attempt.id ? -1 : 1))
  const { attempt, effect } =
    inOrder.find((each) => each.attempt.state === 'recovery-required') ?? inOrder[0]!
  const brokeOff = `${effect.kind} broke off: ${brokeOffBecause(attempt.receiptJson)}`
  // The place of a run is that of its task, and the node. An operation of the task itself has the place of the task.
  const place = decodeLineageSlotPath(effect.slotPathJson)
  const isOfARun = place.length > canonicalTaskLineageScope(taskId, task).slotPath.length
  const written = await writeTaskRuntimeLifecycleInTx(tx, {
    taskId,
    from: task.status,
    to: targetForTaskEvent(event),
    now,
    workspacePruneDecision: { prune: false },
    previousErrorSummary: task.errorSummary,
    extra: interrupted
      ? {
          finishedAt: now,
          errorSummary: DAEMON_RESTART_ERROR_SUMMARY,
          errorMessage: `the daemon interrupted this task, and ${brokeOff}`,
        }
      : {
          finishedAt: now,
          errorSummary: 'execution-effect-outcome-unknown',
          errorMessage: brokeOff,
          failedNodeId: isOfARun ? place.at(-1)!.stableNodeKey : null,
        },
  })
  return written === null || written.eventRef === null ? [] : [written.eventRef]
}

/** What a closure has written: whose the task is now, and what is told of it once the transaction has ended. */
type Closed = Readonly<{ owner: OwnerSnapshot; eventRefs: readonly CommittedEventRef[] }>

/**
 * Terminalize an ambiguous execution generation only after a task-wide quiescence proof exists:
 * every still-open attempt becomes outcome-unknown, its fences release, the lineage keeps a
 * requires-actor replay decision, active intents fail, the task ends unless it has, and the owner
 * row is released. A response-loss path may mark recovery-required by itself, but it can never
 * release resource holds or the owner — that is exactly what this closure is for.
 */
async function closeOutcomeUnknownAndReleaseTx(input: {
  readonly tx: PersistenceTx
  readonly owner: OwnerRow
  readonly proof: VerifiedOutcomeUnknownClosure
  readonly allowedOwnerStates: readonly TaskOwnerState[]
  /** Whether it is the end of the daemon, and not of the drive alone, that has left it so. */
  readonly endedByDaemon: boolean
  readonly now: number
}): Promise<Closed> {
  const { tx, owner, now } = input
  const unresolved = await loadUnresolvedAttemptsTx(tx, owner.taskId)
  const actualEffectIds = [...new Set(unresolved.map((row) => row.effect.id))].sort()
  const provenEffectIds = [...new Set(input.proof.unresolvedEffectIds)].sort()
  if (
    actualEffectIds.length === 0 ||
    actualEffectIds.length !== provenEffectIds.length ||
    actualEffectIds.some((id, index) => id !== provenEffectIds[index])
  ) {
    throw new TaskExecutionError(
      'task-execution-recovery-required',
      'task-wide quiescence proof does not cover the exact unresolved effect set',
    )
  }
  await lockEffectFamiliesTx(
    tx,
    unresolved.map(({ effect }) => effect),
  )
  for (const { attempt, effect } of unresolved) {
    const failureCode = attempt.failureCode ?? 'outcome-unknown-after-quiescence'
    const {
      taskExecutionEffectAttempts,
      taskExecutionEffects,
      taskExecutionLineageOperationRecords,
    } = tablesOf(tx)
    const attemptUpdated = await tx
      .update(taskExecutionEffectAttempts)
      .set({
        state: 'outcome-unknown',
        applicationEvidence: 'ambiguous',
        retryAuthority: 'none',
        failureCode,
        settledAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(taskExecutionEffectAttempts.id, attempt.id),
          eq(taskExecutionEffectAttempts.epoch, owner.epoch),
          inArray(taskExecutionEffectAttempts.state, [...UNRESOLVED_ATTEMPT_STATES]),
        ),
      )
      .returning({ id: taskExecutionEffectAttempts.id })
    if (attemptUpdated[0] === undefined) {
      throw new TaskExecutionError('task-execution-stale-owner', 'outcome closure attempt CAS lost')
    }
    await releaseAttemptFencesTx(tx, attempt.id, owner.epoch, now)
    const effectUpdated = await tx
      .update(taskExecutionEffects)
      .set({
        state: 'outcome-unknown',
        failureCode,
        receiptJson: JSON.stringify({
          v: 1,
          closureDigest: input.proof.quiescenceDigest,
          attemptId: attempt.id,
          attemptNo: attempt.attemptNo,
        }),
        settledAt: now,
        updatedAt: now,
      })
      .where(and(eq(taskExecutionEffects.id, effect.id), eq(taskExecutionEffects.state, 'open')))
      .returning({ id: taskExecutionEffects.id })
    if (effectUpdated[0] === undefined) {
      throw new TaskExecutionError('task-execution-stale-owner', 'outcome closure effect CAS lost')
    }
    await upsertWatermarkTx(tx, effect, 'outcome-unknown', now)
    const decision = (
      await tx
        .select({ id: taskExecutionLineageOperationRecords.id })
        .from(taskExecutionLineageOperationRecords)
        .where(
          and(
            eq(taskExecutionLineageOperationRecords.recordKind, 'replay-decision'),
            eq(taskExecutionLineageOperationRecords.executionLineageId, effect.executionLineageId),
            eq(taskExecutionLineageOperationRecords.operationFamilyKey, effect.operationFamilyKey),
            eq(
              taskExecutionLineageOperationRecords.operationGeneration,
              effect.operationGeneration,
            ),
          ),
        )
        .limit(1)
    )[0]
    if (decision === undefined) {
      await insertOne(tx, taskExecutionLineageOperationRecords, {
        id: ulid(),
        recordKind: 'replay-decision',
        executionLineageId: effect.executionLineageId,
        operationFamilyKey: effect.operationFamilyKey,
        operationGeneration: effect.operationGeneration,
        highestSettledGeneration: null,
        lastOutcome: 'outcome-unknown',
        requestHash: effect.requestHash,
        slotPathJson: effect.slotPathJson,
        slotPathDigest: effect.slotPathDigest,
        rootAnchorTaskId: effect.taskId,
        currentAnchorTaskId: effect.taskId,
        sourceTaskId: effect.taskId,
        sourceEffectId: effect.id,
        sourceAttemptId: attempt.id,
        failureCode,
        decisionState: 'requires-actor',
        recordRevision: 1,
        createdAt: now,
        updatedAt: now,
      })
    }
  }
  await terminalizeTaskExecutionIntentsTx(tx, {
    taskId: owner.taskId,
    state: 'failed',
    failureCode: 'task-execution-outcome-unknown',
    now,
  })
  const eventRefs = await endTaskTx(tx, owner.taskId, unresolved, input.endedByDaemon, now)
  const { taskExecutionOwners } = tablesOf(tx)
  const released = await tx
    .update(taskExecutionOwners)
    .set({
      state: 'released',
      revision: owner.revision + 1,
      recoveryCode: 'task-execution-outcome-unknown',
      recoveryProofDigest: input.proof.quiescenceDigest,
      updatedAt: now,
    })
    .where(
      and(
        eq(taskExecutionOwners.taskId, owner.taskId),
        eq(taskExecutionOwners.ownerId, owner.ownerId),
        eq(taskExecutionOwners.daemonGeneration, owner.daemonGeneration),
        eq(taskExecutionOwners.epoch, owner.epoch),
        eq(taskExecutionOwners.revision, owner.revision),
        inArray(taskExecutionOwners.state, [...input.allowedOwnerStates]),
      ),
    )
    .returning()
  const row = released[0]
  if (row === undefined) {
    throw new TaskExecutionError(
      'task-execution-stale-owner',
      `task '${owner.taskId}' outcome-unknown release lost`,
    )
  }
  return { owner: ownerSnapshot(row), eventRefs }
}

/** Exact-owner closure: the process-local driver proves task-wide quiescence with its own token. */
export async function closeOutcomeUnknownAndRelease(
  db: PersistenceDb,
  input: {
    readonly token: OwnershipToken
    readonly intentId: string
    readonly proof: VerifiedOutcomeUnknownClosure
    readonly endedByDaemon: boolean
    readonly now?: number
  },
): Promise<OwnerSnapshot> {
  assertOwnershipToken(input.token)
  assertVerifiedOutcomeUnknownClosure(input.proof)
  if (input.proof.taskId !== input.token.taskId || input.proof.epoch !== input.token.epoch) {
    throw new Error('outcome-unknown closure does not match ownership token')
  }
  const allowedOwnerStates: readonly TaskOwnerState[] = ['claimed', 'revoked', 'recovery-required']
  const now = input.now ?? Date.now()
  const closed = await withTaskExecutionAggregateWrite(db, async (tx) => {
    const owner = await lockAndAssertOwnerTx(
      tx,
      ownershipTuple(input.token),
      input.proof.ownerRevision,
      allowedOwnerStates,
      `task '${input.token.taskId}' outcome-unknown closure was fenced`,
    )
    await taskAggregateWrite.lockTaskAggregateRoot(tx, input.token.taskId)
    return await closeOutcomeUnknownAndReleaseTx({
      tx,
      owner,
      proof: input.proof,
      allowedOwnerStates,
      endedByDaemon: input.endedByDaemon,
      now,
    })
  })
  await publishCommittedEventsAfterCommit(db, closed.eventRefs)
  return closed.owner
}

/** Successor-daemon closure: a new daemon generation closes the old owner's ambiguous generation. */
export async function closeRecoveredOutcomeUnknownAndRelease(
  db: PersistenceDb,
  input: {
    readonly owner: OwnershipTuple
    readonly expectedRevision: number
    readonly lockProof: ExclusiveDaemonLockProof
    readonly proof: VerifiedOutcomeUnknownClosure
    readonly now?: number
  },
): Promise<OwnerSnapshot> {
  assertExclusiveDaemonLockProof(input.lockProof)
  assertVerifiedOutcomeUnknownClosure(input.proof)
  if (
    input.lockProof.daemonGeneration === input.owner.daemonGeneration ||
    input.proof.taskId !== input.owner.taskId ||
    input.proof.epoch !== input.owner.epoch ||
    input.proof.ownerRevision !== input.expectedRevision
  ) {
    throw new Error('recovered outcome closure does not match old daemon owner')
  }
  const allowedOwnerStates: readonly TaskOwnerState[] = ['revoked', 'recovery-required']
  const now = input.now ?? Date.now()
  const closed = await withTaskExecutionAggregateWrite(db, async (tx) => {
    const owner = await lockAndAssertOwnerTx(
      tx,
      input.owner,
      input.expectedRevision,
      allowedOwnerStates,
      `task '${input.owner.taskId}' recovery was fenced`,
    )
    await taskAggregateWrite.lockTaskAggregateRoot(tx, input.owner.taskId)
    return await closeOutcomeUnknownAndReleaseTx({
      tx,
      owner,
      proof: input.proof,
      allowedOwnerStates,
      endedByDaemon: true,
      now,
    })
  })
  await publishCommittedEventsAfterCommit(db, closed.eventRefs)
  return closed.owner
}

/** 接管者对一次 code-host 变更探针的确定性结论。`unknown` 的探针根本不进这里。 */
export interface RecoveredCodeHostMutation {
  readonly effectId: string
  readonly attemptId: string
  readonly outcome: 'applied' | 'definitely-not-applied'
  readonly receiptJson: string
  readonly nodeRunId: string | null
  readonly responseStatus: number
  readonly responseBody: string
}

export interface RecoveredCodeHostMutationOutcome {
  readonly appliedEffectIds: readonly string[]
  readonly retryAuthorizedEffectIds: readonly string[]
}

const MAX_EFFECT_RECEIPT_BYTES = 64 * 1024

function boundedReceipt(value: string): string {
  if (value.length === 0) throw new Error('code-host recovery requires a receipt')
  if (Buffer.byteLength(value) > MAX_EFFECT_RECEIPT_BYTES) {
    throw new Error('effect receipt exceeds the internal 64 KiB limit')
  }
  JSON.parse(value)
  return cleanJsonText(value)
}

/**
 * 把探针判定投影到被中断的 node_run 上：两个输出端口落回去，运行行从 interrupted / running 翻
 * done。合一前这一步在 SQLite 侧是 `onAppliedTx` 回调（签名钉死 `DbTxSync`）、在 PG 侧是内联代码；
 * 唯一的调用方两边写的是同一件事，因此这里收成实现的一部分。
 */
async function projectRecoveredCodeHostNodeRunTx(
  tx: PersistenceTx,
  taskId: string,
  resolution: RecoveredCodeHostMutation,
  now: number,
): Promise<void> {
  if (resolution.nodeRunId === null) return
  const { nodeRuns } = tablesOf(tx)
  const run = (
    await tx
      .select({ status: nodeRuns.status })
      .from(nodeRuns)
      .where(and(eq(nodeRuns.id, resolution.nodeRunId), eq(nodeRuns.taskId, taskId)))
      .limit(1)
  )[0]
  if (run === undefined || (run.status !== 'interrupted' && run.status !== 'running')) {
    throw new TaskExecutionError(
      'task-execution-recovery-required',
      `code-host recovery node '${resolution.nodeRunId}' is not an interrupted run`,
    )
  }
  for (const value of [
    { nodeRunId: resolution.nodeRunId, portName: 'response', content: resolution.responseBody },
    {
      nodeRunId: resolution.nodeRunId,
      portName: 'status',
      content: String(resolution.responseStatus),
    },
  ]) {
    await writeNodeRunOutputInTx(tx, resolution.nodeRunId, value, now)
  }
  // rfc053-allow-direct-status-write -- the code host's recorded answer settles its run in this recovery's transaction
  const projected = await tx
    .update(nodeRuns)
    .set({ status: 'done', finishedAt: now, errorMessage: null, failureCode: null })
    .where(
      and(
        eq(nodeRuns.id, resolution.nodeRunId),
        eq(nodeRuns.taskId, taskId),
        inArray(nodeRuns.status, ['interrupted', 'running']),
      ),
    )
    .returning({ id: nodeRuns.id })
  if (projected[0] === undefined) {
    throw new TaskExecutionError(
      'task-execution-recovery-required',
      `code-host recovery node '${resolution.nodeRunId}' projection lost`,
    )
  }
}

/**
 * 后继 daemon 拿着独占锁，把确定性的 code-host 探针结论落账：`applied` 的 attempt / effect 一起
 * 转 succeeded 并推进 watermark + 投影 node_run；`definitely-not-applied` 的只把 attempt 转
 * retry-authorized 并释放围栏，effect 留开着等同代重试。
 *
 * 合一前 SQLite 侧在 `sqliteTaskExecutionEffect.ts` 的 `resolveQuiescedCodeHostMutations`
 * （dbTxSync），PG 侧在 `postgresqlTaskExecutionRecovery.ts` 的私有 `resolveCodeHostMutations`；
 * 差异按强侧（SQLite）抬齐——PG 侧此前不校验接管者代际与静默证据非空
 * （缺口 04-pg-code-host-recovery-lock-proof）。
 */
export async function resolveQuiescedCodeHostMutations(
  db: PersistenceDb,
  input: {
    readonly owner: OwnershipTuple
    readonly expectedRevision: number
    readonly lockProof: ExclusiveDaemonLockProof
    readonly quiescenceEvidenceDigest: string
    readonly resolutions: readonly RecoveredCodeHostMutation[]
    readonly now?: number
  },
): Promise<RecoveredCodeHostMutationOutcome> {
  assertExclusiveDaemonLockProof(input.lockProof)
  if (input.lockProof.daemonGeneration === input.owner.daemonGeneration) {
    throw new Error('code-host successor recovery requires a new daemon generation')
  }
  if (input.quiescenceEvidenceDigest.length === 0) {
    throw new Error('code-host recovery requires quiescence evidence')
  }
  const seen = new Set<string>()
  const normalized = input.resolutions.map((resolution) => {
    const key = `${resolution.effectId}/${resolution.attemptId}`
    if (seen.has(key)) throw new Error('duplicate code-host recovery resolution')
    seen.add(key)
    if (
      !Number.isInteger(resolution.responseStatus) ||
      resolution.responseStatus < 100 ||
      resolution.responseStatus > 599
    ) {
      throw new Error('invalid code-host recovery response status')
    }
    return { resolution, receiptJson: boundedReceipt(resolution.receiptJson) }
  })
  const now = input.now ?? Date.now()
  const allowedOwnerStates: readonly TaskOwnerState[] = ['revoked', 'recovery-required']

  return await withTaskExecutionAggregateWrite(db, async (tx) => {
    await lockAndAssertOwnerTx(
      tx,
      input.owner,
      input.expectedRevision,
      allowedOwnerStates,
      `task '${input.owner.taskId}' code-host recovery was fenced`,
    )
    await taskAggregateWrite.lockTaskAggregateRoot(tx, input.owner.taskId)
    const appliedEffectIds: string[] = []
    const retryAuthorizedEffectIds: string[] = []
    const validated: {
      resolution: RecoveredCodeHostMutation
      receiptJson: string
      row: { attempt: AttemptRow; effect: EffectRow }
      nextState: 'succeeded' | 'retry-authorized'
      outcome: ReturnType<typeof aggregateEffectOutcome> | null
    }[] = []
    const { taskExecutionEffectAttempts, taskExecutionEffects } = tablesOf(tx)
    for (const { resolution, receiptJson } of normalized) {
      const row = (
        await tx
          .select({ attempt: taskExecutionEffectAttempts, effect: taskExecutionEffects })
          .from(taskExecutionEffectAttempts)
          .innerJoin(
            taskExecutionEffects,
            eq(taskExecutionEffects.id, taskExecutionEffectAttempts.effectId),
          )
          .where(eq(taskExecutionEffectAttempts.id, resolution.attemptId))
          .limit(1)
      )[0]
      if (
        row === undefined ||
        row.effect.id !== resolution.effectId ||
        row.effect.taskId !== input.owner.taskId ||
        row.effect.kind !== 'code-host-mutation' ||
        row.effect.state !== 'open' ||
        row.attempt.epoch !== input.owner.epoch ||
        (row.attempt.state !== 'acting' && row.attempt.state !== 'recovery-required') ||
        row.attempt.recoveryDescriptorJson === null
      ) {
        throw new TaskExecutionError(
          'task-execution-recovery-required',
          `code-host recovery target '${resolution.effectId}/${resolution.attemptId}' is not the exact open attempt`,
        )
      }
      let descriptor: CodeHostRecoveryDescriptor
      try {
        descriptor = decodeCodeHostRecoveryDescriptor(row.attempt.recoveryDescriptorJson)
      } catch {
        throw new TaskExecutionError(
          'task-execution-recovery-required',
          `code-host attempt '${row.attempt.id}' has no usable recovery descriptor`,
        )
      }
      const declaredRecoveryClass = codeHostRecoveryClass(descriptor.action, descriptor.method)
      if (
        descriptor.probe.kind === 'actor-replay' ||
        declaredRecoveryClass === 'R-ACTOR' ||
        declaredRecoveryClass === 'R-READ' ||
        row.attempt.recoveryClass !== declaredRecoveryClass ||
        !row.attempt.candidateId.startsWith(descriptor.candidateId) ||
        !/^:t[1-9]\d*$/.test(row.attempt.candidateId.slice(descriptor.candidateId.length)) ||
        descriptor.nodeRunId !== resolution.nodeRunId
      ) {
        throw new TaskExecutionError(
          'task-execution-recovery-required',
          `code-host attempt '${row.attempt.id}' is not eligible for deterministic recovery`,
        )
      }

      const nextState =
        resolution.outcome === 'applied' ? ('succeeded' as const) : ('retry-authorized' as const)
      assertAttemptTransition(row.attempt.state, nextState)

      let outcome: ReturnType<typeof aggregateEffectOutcome> | null = null
      if (resolution.outcome === 'applied') {
        const attempts = await tx
          .select({
            attemptNo: taskExecutionEffectAttempts.attemptNo,
            state: taskExecutionEffectAttempts.state,
            applicationEvidence: taskExecutionEffectAttempts.applicationEvidence,
          })
          .from(taskExecutionEffectAttempts)
          .where(eq(taskExecutionEffectAttempts.effectId, row.effect.id))
          .orderBy(asc(taskExecutionEffectAttempts.attemptNo))
        try {
          outcome = aggregateEffectOutcome(
            attempts.map(
              (attempt): AttemptEvidence =>
                attempt.attemptNo === row.attempt.attemptNo
                  ? {
                      attemptNo: attempt.attemptNo,
                      state: 'succeeded',
                      applicationEvidence: 'applied',
                    }
                  : {
                      attemptNo: attempt.attemptNo,
                      state: attempt.state,
                      applicationEvidence: attempt.applicationEvidence ?? 'ambiguous',
                    },
            ),
          )
        } catch {
          throw new TaskExecutionError(
            'task-execution-recovery-required',
            `code-host effect '${row.effect.id}' has inconsistent attempt history`,
          )
        }
        if (outcome.state !== 'succeeded') {
          throw new TaskExecutionError(
            'task-execution-recovery-required',
            `code-host attempt '${row.attempt.id}' did not produce a known applied outcome`,
          )
        }
      }

      validated.push({ resolution, receiptJson, row, nextState, outcome })
    }
    await lockEffectFamiliesTx(
      tx,
      validated.map(({ row }) => row.effect),
    )
    for (const { resolution, receiptJson, row, nextState, outcome } of validated) {
      const attemptUpdated = await tx
        .update(taskExecutionEffectAttempts)
        .set({
          state: nextState,
          applicationEvidence:
            resolution.outcome === 'applied' ? 'applied' : 'definitely-not-applied',
          retryAuthority: resolution.outcome === 'applied' ? 'none' : 'probe',
          receiptJson,
          failureCode:
            resolution.outcome === 'applied' ? null : 'code-host-probe-definitely-not-applied',
          settledAt: resolution.outcome === 'applied' ? now : null,
          updatedAt: now,
        })
        .where(
          and(
            eq(taskExecutionEffectAttempts.id, row.attempt.id),
            eq(taskExecutionEffectAttempts.epoch, input.owner.epoch),
            eq(taskExecutionEffectAttempts.state, row.attempt.state),
          ),
        )
        .returning({ id: taskExecutionEffectAttempts.id })
      if (attemptUpdated[0] === undefined) {
        throw new TaskExecutionError(
          'task-execution-stale-owner',
          `code-host attempt '${row.attempt.id}' recovery lost its compare-and-swap`,
        )
      }
      await releaseAttemptFencesTx(tx, row.attempt.id, input.owner.epoch, now)

      if (resolution.outcome === 'definitely-not-applied') {
        retryAuthorizedEffectIds.push(row.effect.id)
        continue
      }
      if (outcome === null) throw new Error('applied code-host recovery lacks an outcome')
      const effectUpdated = await tx
        .update(taskExecutionEffects)
        .set({
          state: 'succeeded',
          failureCode: null,
          receiptJson: JSON.stringify({
            v: 1,
            recovery: 'daemon-restart-code-host-probe',
            quiescenceEvidenceDigest: input.quiescenceEvidenceDigest,
            attemptId: row.attempt.id,
            attemptNo: row.attempt.attemptNo,
            nodeRunId: resolution.nodeRunId,
            responseStatus: resolution.responseStatus,
            appliedAttemptNo: outcome.appliedAttemptNo,
            priorAmbiguityCount: outcome.priorAmbiguityCount,
            probeReceipt: JSON.parse(receiptJson),
          }),
          settledAt: now,
          updatedAt: now,
        })
        .where(
          and(eq(taskExecutionEffects.id, row.effect.id), eq(taskExecutionEffects.state, 'open')),
        )
        .returning({ id: taskExecutionEffects.id })
      if (effectUpdated[0] === undefined) {
        throw new TaskExecutionError(
          'task-execution-stale-owner',
          `code-host effect '${row.effect.id}' recovery lost its compare-and-swap`,
        )
      }
      await upsertWatermarkTx(tx, row.effect, 'succeeded', now)
      await projectRecoveredCodeHostNodeRunTx(tx, input.owner.taskId, resolution, now)
      appliedEffectIds.push(row.effect.id)
    }
    return {
      appliedEffectIds: [...new Set(appliedEffectIds)].sort(),
      retryAuthorizedEffectIds: [...new Set(retryAuthorizedEffectIds)].sort(),
    }
  })
}
