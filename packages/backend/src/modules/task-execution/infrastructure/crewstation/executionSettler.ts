// RFC-370 §9.2 V1 — settle hosted executions that no node will adopt.
//
// Boot recovery never waits for a remote result. A node run that still
// expects its execution is put back to `pending` with its original id and
// the scheduler adopts it. Everything else is settled here, in the
// background, one binding at a time:
// - bindings of a node run that already ended, or whose task did (task
//   cancelled before adoption, a crash between projection and settlement): a
//   missing result is cancelled, since no run consumes it any more;
// - bindings restored from a database snapshot (§9.2 V5) — always stopped;
// - executions owned by no node (system agents, runtime smoke) whose
//   process ended; an owner that comes back reads the stored result;
// - executions owned by no node that their owner cancelled in this epoch.
// A detached observation (shutdown) or an unobservable outcome only affects
// the binding at hand; the next pass retries what is still unsettled.
import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq, inArray } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { waitOrAborted } from '@/platform/background/interruptibleWait'
import type { Logger } from '@/platform/logging/logger'
import type { CrewStationMutationFence } from '@/platform/crewstation/mutationFence'
import {
  HostedExecutionDetachedError,
  HostedExecutionUnknownError,
  nullHostedExecutionSink,
  type HostedExecution,
} from './execution'
import {
  AWAITING_RUN_STATES,
  OVER_TASK_STATES,
  type HostedExecutionBinding,
  type HostedExecutionStore,
} from './executionStore'

const SETTLEMENT_CONCURRENCY = 8

/** RFC-747: where the settler says how each pass ended, and which executions it could not settle or not even read. */
export interface HostedSettlementRounds {
  /** `open`: the executions that are being settled, or that found no free place. */
  ended(open: readonly string[]): void
  failed(error: unknown): void
  pieceFailed(executionId: string, error: unknown): void
}

export interface HostedExecutionSettler {
  /** Passes until the signal stops; failures of a pass are logged. */
  run(signal: AbortSignal, rounds: HostedSettlementRounds): Promise<void>
}

interface SettlementCandidate {
  readonly binding: HostedExecutionBinding
  readonly cancel: boolean
}

interface SettlementWork {
  readonly candidates: readonly SettlementCandidate[]
  /** The executions whose record cannot be read: nobody can settle them. */
  readonly unreadable: readonly string[]
}

export function createHostedExecutionSettler(input: {
  readonly db: PersistenceDb
  readonly store: HostedExecutionStore
  readonly executions: HostedExecution
  readonly fence: CrewStationMutationFence
  readonly log: Pick<Logger, 'info' | 'warn'>
  readonly intervalMs?: number
}): HostedExecutionSettler {
  const settleOne = async ({ binding, cancel }: SettlementCandidate, signal: AbortSignal) => {
    // The observation sends the (idempotent) platform cancel itself.
    if (cancel && binding.result === null && !binding.cancelRequested)
      await input.store.requestCancel(binding.executionId, 'user')
    const adopted = await input.executions.adopt(
      binding.executionId,
      nullHostedExecutionSink(),
      signal,
    )
    await adopted.settle()
  }
  const findWork = async (): Promise<SettlementWork> => {
    const unsettled = await input.store.unsettled()
    const unreadable = unsettled.filter((row) => 'unreadable' in row)
    const deferred = new Set(unreadable.map((row) => row.taskId))
    const bindings = unsettled.filter(
      (binding): binding is HostedExecutionBinding =>
        !('unreadable' in binding) && !input.executions.observing(binding.executionId),
    )
    const runIds = bindings.flatMap((binding) =>
      binding.nodeRunId === undefined ? [] : [binding.nodeRunId],
    )
    const { nodeRuns, tasks, taskExecutionOwners } = tablesOf(input.db)
    const runs = new Map(
      runIds.length === 0
        ? []
        : (
            await input.db
              .select({
                id: nodeRuns.id,
                status: nodeRuns.status,
                task: tasks.status,
                owner: taskExecutionOwners.state,
              })
              .from(nodeRuns)
              .innerJoin(tasks, eq(tasks.id, nodeRuns.taskId))
              .leftJoin(taskExecutionOwners, eq(taskExecutionOwners.taskId, nodeRuns.taskId))
              .where(inArray(nodeRuns.id, runIds))
          ).map((row) => [row.id, row] as const),
    )
    const epoch = input.fence.current().epoch
    const candidates = bindings.flatMap((binding) => {
      if (binding.cancelReason === 'restored') return [{ binding, cancel: true }]
      // An owner of this process is between preparing and observing its own
      // execution; only an earlier owner's executions are orphans. Their
      // owner may come back for the stored result, so they are not cancelled.
      // A cancel recorded in this epoch with nobody observing is an orphan too:
      // its owner gave up (a system agent that never got capacity) and will not
      // consume it. Waiting for the next epoch kept its volume in use and its
      // parent running (RFC-370 hosted acceptance, 2026-10-19).
      if (binding.nodeRunId === undefined)
        return binding.epoch < epoch || binding.cancelRequested
          ? [{ binding, cancel: binding.cancelRequested }]
          : []
      const run = runs.get(binding.nodeRunId)
      if (run && AWAITING_RUN_STATES.has(run.status) && !OVER_TASK_STATES.has(run.task)) return []
      // Interruption precedes handoff. A deferred owner may still adopt this exact
      // execution after repair. Only an explicit cancel can abandon it meanwhile.
      if (
        run?.status === 'interrupted' &&
        !binding.cancelRequested &&
        (deferred.has(binding.taskId) ||
          run.owner === 'revoked' ||
          run.owner === 'recovery-required')
      )
        return []
      return [{ binding, cancel: true }]
    })
    return { candidates, unreadable: unreadable.map((row) => row.executionId) }
  }
  const inFlight = new Set<SettlementCandidate>()
  /** The pass in which an execution was last taken up. Those that keep failing must not keep the places from the others. */
  const lastTaken = new Map<string, number>()
  let passes = 0
  const notSettled = (executionId: string, error: unknown, rounds: HostedSettlementRounds) => {
    input.log.warn('hosted execution settlement deferred', {
      executionId,
      reason: error instanceof Error ? error.message : String(error),
    })
    rounds.pieceFailed(executionId, error)
  }
  const settleTracked = async (
    candidate: SettlementCandidate,
    signal: AbortSignal,
    rounds: HostedSettlementRounds,
  ) => {
    inFlight.add(candidate)
    try {
      await settleOne(candidate, signal)
    } catch (error) {
      if (error instanceof HostedExecutionDetachedError) return
      if (error instanceof HostedExecutionUnknownError) {
        // The binding is already settled with a synthetic unknown result.
        input.log.info('hosted execution settled with an unknown outcome', {
          executionId: candidate.binding.executionId,
          reason: error.message,
        })
        return
      }
      notSettled(candidate.binding.executionId, error, rounds)
    } finally {
      inFlight.delete(candidate)
    }
  }
  /** Starts at most the free share of the global concurrency, those first that were not taken up for the longest time;
   * executions this process already observes are never picked twice. */
  const pass = async (signal: AbortSignal, rounds: HostedSettlementRounds) => {
    if (signal.aborted) return
    const free = Math.max(0, SETTLEMENT_CONCURRENCY - inFlight.size)
    const { candidates, unreadable } = await findWork()
    for (const executionId of unreadable)
      notSettled(executionId, new Error('the record of this execution cannot be read'), rounds)
    // RFC-747: the pass is over once it knows what there is to do. It cannot wait for its settlements: the next pass does
    // not either, and a slow old one would then take back what a newer one had reported.
    const open = [...inFlight, ...candidates].map(({ binding }) => binding.executionId)
    rounds.ended(open)
    const waiting = new Set(open)
    for (const executionId of lastTaken.keys())
      if (!waiting.has(executionId)) lastTaken.delete(executionId)
    passes += 1
    const taken = ({ binding }: SettlementCandidate) => lastTaken.get(binding.executionId) ?? 0
    const next = [...candidates].sort((left, right) => taken(left) - taken(right)).slice(0, free)
    for (const { binding } of next) lastTaken.set(binding.executionId, passes)
    await Promise.all(next.map((candidate) => settleTracked(candidate, signal, rounds)))
  }
  return {
    async run(signal, rounds) {
      const interval = input.intervalMs ?? 60_000
      while (!signal.aborted) {
        // A long remote result does not hold back the next pass: each pass
        // only starts settlements, bounded by the global concurrency.
        pass(signal, rounds).catch((error: unknown) => {
          input.log.warn('hosted execution settlement pass failed', {
            reason: error instanceof Error ? error.message : String(error),
          })
          rounds.failed(error)
        })
        await waitOrAborted(interval, signal)
      }
    },
  }
}
