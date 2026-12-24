import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { sha256Hex } from '@/platform/contracts/hash'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import type { ExclusiveDaemonLockProof } from '../../domain/ownership'
import type { BootExecutionRecoveryFactory } from '../../application/ports/bootExecutionRecovery'
import {
  deferConflictingRecovery,
  prepareTaskExecutionRecovery,
  finalizeTaskExecutionRecovery,
} from '../../application/recoverTaskExecutions'
import { TaskExecutionError } from '../../application/taskExecutionError'
import { taskAggregateWrite } from '../taskDefinitionWriteParticipant'
import { HOSTED_EXECUTION_RECOVERY_CLASS } from '../../domain/executionEffect'
import { canonicalTaskLineageScope } from '../../domain/executionIntent'
import { decodeCanonicalRunSlot } from '../../domain/runSelection/slotKey'
import { compareAndWriteNodeRunInTx } from '../nodeRunWriteProtocol'
import { undecidedReplays } from '../taskContinuationAdmission'
import { taskReadColumns } from '../taskRepositorySql'
import { repairRuntimeSessionLeasesAfterOrphanReap } from '../../application/runtimeSessionLease'
import {
  OVER_TASK_STATES,
  type HostedExecutionBinding,
  type HostedExecutionStore,
} from './executionStore'

/** What is stored about one task and cannot be read keeps this task back, as a record in conflict does, not the service. */
function readRecord<T>(taskId: string, what: string, read: () => T): T {
  try {
    return read()
  } catch (error) {
    throw new TaskExecutionError(
      'task-continuation-stale',
      `the ${what} of task '${taskId}' cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

const waitingFor = ({ nodeRuns }: PersistenceTables, adoptableRuns: ReadonlySet<string>) =>
  and(inArray(nodeRuns.id, [...adoptableRuns]), eq(nodeRuns.status, 'interrupted'))

async function tasksWaitingFor(
  db: PersistenceDb,
  adoptableRuns: ReadonlySet<string>,
): Promise<readonly string[]> {
  if (adoptableRuns.size === 0) return []
  const tables = tablesOf(db)
  const owners = await db
    .selectDistinct({ taskId: tables.nodeRuns.taskId })
    .from(tables.nodeRuns)
    .where(waitingFor(tables, adoptableRuns))
  return owners.map((row) => row.taskId).sort()
}

/** Puts the runs of a task that wait for these executions back to `pending`; `true` when the task waits for nothing else. */
async function putBackWaitingRuns(
  tx: PersistenceTx,
  taskId: string,
  adoptableRuns: ReadonlySet<string>,
): Promise<boolean> {
  const tables = tablesOf(tx)
  const { nodeRuns, tasks } = tables
  await taskAggregateWrite.lockTaskAggregateRoot(tx, taskId)
  const [task] = await tx.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId))
  if (task === undefined || OVER_TASK_STATES.has(task.status)) return false
  const waiting = and(waitingFor(tables, adoptableRuns), eq(nodeRuns.taskId, taskId))!
  const runs = await tx
    .select({ id: nodeRuns.id, slotKey: nodeRuns.slotKey })
    .from(nodeRuns)
    .where(waiting)
  for (const { id, slotKey } of runs) {
    const slot =
      slotKey === null
        ? null
        : readRecord(taskId, `place of run ${id}`, () => decodeCanonicalRunSlot(slotKey))
    // Put back to `pending`, such a run would wait for ever, and its execution with it.
    if (slot?.kind === 'synthetic') continue
    await compareAndWriteNodeRunInTx(
      tx,
      id,
      waiting,
      // It goes on: what the stopping service noted about its end no longer holds.
      { status: 'pending', finishedAt: null, errorMessage: null },
      { runtime: { pid: null, spawnBinaryPath: null, spawnLaunchNonce: null } },
    )
  }
  // A task that waits for a review or an answer goes on when the person has given it, and takes these runs up then.
  return task.status === 'interrupted' && runs.length > 0
}

/** Whether a person has to say first if one of the task's operations may be repeated. */
async function waitsForDecision(tx: PersistenceTx, taskId: string): Promise<boolean> {
  const { tasks } = tablesOf(tx)
  const { executionLineageId, lineageSlotPathJson } = taskReadColumns(tx)
  const [task] = await tx
    .select({ executionLineageId, lineageSlotPathJson })
    .from(tasks)
    .where(eq(tasks.id, taskId))
  if (task === undefined) return true
  const scope = readRecord(taskId, 'lineage', () => canonicalTaskLineageScope(taskId, task))
  return (await undecidedReplays(tx, scope)).length > 0
}

/** What the service recovers by: the lease it holds, where a standalone daemon shows the lock it has taken. */
export function leaseRecoveryReceipt(lease: ReturnType<CrewStationMutationFence['current']>) {
  return {
    daemonGeneration: lease.instanceId,
    acquiredAt: Date.now(),
    receiptDigest: sha256Hex(JSON.stringify(lease)),
  }
}

/** RFC-370 §9.2 V1 — boot recovery never waits on the platform.
 *
 * A remote execution outlives the service process that started it. On boot:
 * - every open hosted process effect attempt is handed off (its writer is the
 *   remote subtask, which the successor run re-registers when it adopts it);
 * - orphan tasks and runs are interrupted exactly as standalone does;
 * - a run whose execution is still unsettled (and not restored from a
 *   snapshot) goes back to `pending` with its ORIGINAL id, so the scheduler
 *   adopts the same platform subtask instead of starting a second model call.
 *   That holds until its task goes on or is over: also when an earlier start
 *   put the run back and went away before it took it up, when the task waits
 *   for a review or an answer beside which the agent works, and when it waits
 *   for a person because another of its operations may or may not have been
 *   applied — whoever lets it go on finds the agent's work;
 * - everything no run will adopt is settled by the background settler: a
 *   merge agent, a commit message session and the workflow generator get a
 *   new run when their owner starts over, so theirs stay interrupted. */
export function createHostedBootRecovery(input: {
  readonly db: PersistenceDb
  readonly fence: CrewStationMutationFence
  readonly store: HostedExecutionStore
  readonly proof: () => ExclusiveDaemonLockProof
}): {
  readonly factory: BootExecutionRecoveryFactory
  readonly recoveredTaskIds: () => readonly string[]
} {
  const recovered = new Set<string>()
  return {
    recoveredTaskIds: () => [...recovered],
    factory: {
      create(boot) {
        const proof = input.proof()
        const reapRef = Object.freeze({})
        const finalizationRef = Object.freeze({})
        let repaired = 0
        const counts = { tasks: 0, runs: 0 }
        const adoptableRuns = new Set<string>()
        const deferred = new Set<string>()
        const handedOffEffects: string[] = []
        return {
          prepare: () =>
            prepareTaskExecutionRecovery({
              persistence: boot.persistence.recovery,
              lockProof: proof,
            }),
          async reap() {
            const unsettled = await input.store.unsettled()
            const bindings: HostedExecutionBinding[] = []
            for (const row of unsettled) {
              if (!('unreadable' in row)) {
                bindings.push(row)
                continue
              }
              deferred.add(row.taskId)
              boot.log.warn('hosted execution binding unreadable; task recovery deferred', {
                taskId: row.taskId,
                executionId: row.executionId,
              })
            }
            for (const binding of bindings) {
              if (binding.nodeRunId === undefined || binding.cancelReason === 'restored') continue
              adoptableRuns.add(binding.nodeRunId)
            }
            const lease = input.fence.current()
            // Replay: SQLite replays the whole callback on writer contention, so the attempt collects its own
            // hand-offs and only the committed attempt's are kept (2026-12-11).
            const handedOff = await databaseSessionFor(input.db).transaction(async (tx) => {
              const attemptHandedOff: string[] = []
              await input.fence.assertHeld(tx, lease)
              const {
                taskExecutionEffectAttempts,
                taskExecutionEffects,
                taskExecutionEffectFences,
              } = tablesOf(tx)
              const attempts = await tx
                .select({ attempt: taskExecutionEffectAttempts, effect: taskExecutionEffects })
                .from(taskExecutionEffectAttempts)
                .innerJoin(
                  taskExecutionEffects,
                  eq(taskExecutionEffects.id, taskExecutionEffectAttempts.effectId),
                )
                .where(
                  and(
                    eq(taskExecutionEffectAttempts.recoveryClass, HOSTED_EXECUTION_RECOVERY_CLASS),
                    inArray(taskExecutionEffectAttempts.state, [
                      'prepared',
                      'acting',
                      'recovery-required',
                    ]),
                  ),
                )
              for (const { attempt, effect } of attempts) {
                // A damaged binding cannot prove either handoff or non-submission.
                if (deferred.has(effect.taskId)) continue
                const binding = bindings.find(
                  (candidate) =>
                    candidate.nodeRunId !== undefined &&
                    attempt.candidateId ===
                      `${candidate.request.kind === 'agent' ? 'agent' : 'script'}:${candidate.nodeRunId}`,
                )
                // The binding is committed before the first platform submit,
                // so its absence proves the attempt never reached the platform.
                const receiptJson = JSON.stringify({
                  v: 2,
                  phase:
                    binding === undefined ? 'crewstation-not-submitted' : 'crewstation-handed-off',
                  executionId: binding?.executionId,
                })
                await tx
                  .update(taskExecutionEffectAttempts)
                  .set({
                    state: binding === undefined ? 'failed-not-applied' : 'succeeded',
                    applicationEvidence:
                      binding === undefined ? 'definitely-not-applied' : 'applied',
                    receiptJson,
                    failureCode: null,
                    settledAt: Date.now(),
                    updatedAt: Date.now(),
                  })
                  .where(eq(taskExecutionEffectAttempts.id, attempt.id))
                await tx
                  .update(taskExecutionEffects)
                  .set({
                    state: binding === undefined ? 'failed' : 'succeeded',
                    receiptJson,
                    failureCode: null,
                    settledAt: Date.now(),
                    updatedAt: Date.now(),
                  })
                  .where(eq(taskExecutionEffects.id, effect.id))
                await tx
                  .update(taskExecutionEffectFences)
                  .set({ releasedAt: Date.now() })
                  .where(
                    and(
                      eq(taskExecutionEffectFences.effectAttemptId, attempt.id),
                      isNull(taskExecutionEffectFences.releasedAt),
                    ),
                  )
                attemptHandedOff.push(effect.id)
              }
              return attemptHandedOff
            })
            handedOffEffects.push(...handedOff)
            const snapshot = await boot.persistence.recoveryAdministration.loadBootOrphanSnapshot()
            for (const task of snapshot.tasks) {
              try {
                if (
                  await boot.persistence.recoveryAdministration.interruptBootOrphanTask({
                    taskId: task.id,
                    from: task.status,
                    now: Date.now(),
                    failureCode: 'daemon-restart',
                    errorMessage: 'remote execution retained; the next owner adopts it',
                  })
                )
                  counts.tasks += 1
              } catch (error) {
                deferConflictingRecovery(deferred, task.id, 'interrupt', error)
              }
            }
            for (const run of snapshot.runs) {
              if (run.pid !== null) throw new Error('hosted-recovery-unexpected-local-process')
              await boot.persistence.recoveryAdministration.interruptNodeRun({
                nodeRunId: run.id,
                now: Date.now(),
              })
              counts.runs += 1
            }
            return { counts, reapRef }
          },
          async repair(reference) {
            if (reference !== reapRef) throw new Error('hosted-recovery-reference-mismatch')
            // Interrupted runs are terminal: their session leases are released
            // and an adopting run claims them again with its own nonce.
            repaired += await repairRuntimeSessionLeasesAfterOrphanReap(
              boot.runtimeSessionLeases,
              true,
            )
            return { leases: repaired, finalizationRef }
          },
          async finalize(reference) {
            if (reference !== finalizationRef) throw new Error('hosted-recovery-reference-mismatch')
            const finalized = await finalizeTaskExecutionRecovery({
              persistence: boot.persistence.recovery,
              lockProof: proof,
              deferredTaskIds: [...deferred],
              processEvidence: {
                orphanReaperCompleted: true,
                transport: 'crewstation-v3-handoff',
                ...counts,
                repairedRuntimeLeases: repaired,
              },
              ...(boot.codeHostProbe === undefined ? {} : { codeHostProbe: boot.codeHostProbe }),
            })
            const lease = input.fence.current()
            const inTransaction = <T>(act: (tx: PersistenceTx) => Promise<T>) =>
              databaseSessionFor(input.db).transaction(async (tx) => {
                await input.fence.assertHeld(tx, lease)
                return act(tx)
              })
            // Each task by itself: what is wrong with the records of one keeps no other from going on.
            const keptBack = new Set(finalized.deferredTaskIds)
            for (const taskId of await tasksWaitingFor(input.db, adoptableRuns)) {
              // Its runs stay as they are, and the settler keeps their executions: no driver can take the task up
              // before a later start has settled what is in its way.
              if (keptBack.has(taskId)) continue
              try {
                // Only tasks that really kept remote work are resumed at boot.
                if (
                  (await inTransaction((tx) => putBackWaitingRuns(tx, taskId, adoptableRuns))) &&
                  !(await inTransaction((tx) => waitsForDecision(tx, taskId)))
                )
                  recovered.add(taskId)
              } catch (error) {
                deferConflictingRecovery(keptBack, taskId, 'finalize', error)
              }
            }
            return {
              ...finalized,
              ...(keptBack.size === 0 ? {} : { deferredTaskIds: [...keptBack].sort() }),
              recoveredProcessEffectIds: [
                ...finalized.recoveredProcessEffectIds,
                ...handedOffEffects,
              ],
            }
          },
        }
      },
    },
  }
}
