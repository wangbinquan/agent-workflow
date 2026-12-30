// RFC-303 / RFC-349 — lease/retry worker for durable MR/PR terminal effects.
// The worker owns retry behavior; provider-specific lease/CAS persistence is
// supplied through an exact Promise port.
import { ulid } from 'ulid'

import type { MrLaunchGuardCoordinator } from '@/modules/integration/application/mrLaunchGuard'
import type {
  MrControlEffectClaim,
  MrControlEffectStatus,
  MrTerminalEffectPersistencePort,
} from './ports/mrTerminalControlPersistence'
import type { TaskSourceTerminationParticipant } from '@/modules/task-execution/public/participants'
import type {
  MrTerminalControlRounds,
  SourceTerminationCapabilityMint,
} from './ports/mrTerminalControl'
import { createLogger } from '@/platform/logging/logger'
import { startInterval, type IntervalTimer } from '@/platform/background/intervalTimer'
import {
  effectiveE2eLeaseMs,
  effectiveE2eRetryBackoffMs,
  effectiveObserverPollIntervalMs,
} from '@/platform/background/daemonCadence'

const log = createLogger('webhook-mr-terminal-control')
const LEASE_MS = 30_000
const RECOVERY_SCAN_MS = 5_000
const WAITING_RETRY_MS = 250
const MAX_BACKOFF_MS = 60_000

type Receipt = Awaited<ReturnType<TaskSourceTerminationParticipant['apply']>>[number]

function retryDelay(attempt: number): number {
  return effectiveE2eRetryBackoffMs(
    Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(10, Math.max(0, attempt - 1))),
  )
}

function safeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/(?:https?:\/\/)[^\s]+/gi, '[redacted-url]').slice(0, 1000)
}

export class MrTerminalControlWorker {
  private readonly workerId = `mr-control-${ulid()}`
  private running: Promise<void> | null = null
  private requested = false
  private stopped = false
  private timer: IntervalTimer | null = null
  /** RFC-747: the effects whose last finished attempt failed, and what failed since the last round was reported. */
  private readonly undone = new Set<string>()
  private readonly failures = new Map<string, unknown>()

  constructor(
    private readonly persistence: MrTerminalEffectPersistencePort,
    private readonly launchGuards: MrLaunchGuardCoordinator,
    private readonly participant: TaskSourceTerminationParticipant,
    private readonly mintCapability: SourceTerminationCapabilityMint,
    private readonly rounds: MrTerminalControlRounds,
  ) {}

  start(): void {
    if (this.timer !== null) return
    this.timer = startInterval({
      owner: 'integration.mr-terminal-control',
      everyMs: effectiveObserverPollIntervalMs(RECOVERY_SCAN_MS),
      tick: () => this.wake(),
    })
    this.timer.unref()
  }

  wake(_effectId?: string | null): void {
    if (this.stopped) return
    this.requested = true
    if (this.running !== null) return
    this.running = this.drain()
      .catch((error: unknown) => {
        // `wake` is fire-and-forget (interval tick / webhook dispatch), so
        // nothing on the hot path awaits this promise. Without this handler a
        // drain failure becomes an unhandled rejection and takes the whole
        // daemon down — RFC-349 cutover reproduced exactly that when the
        // process-wide schema projection flipped under a still-armed worker.
        log.error('mr terminal control drain failed', { error: safeError(error) })
        this.rounds.failed(error)
      })
      .finally(() => {
        this.running = null
        if (this.requested && !this.stopped) this.wake()
      })
  }

  /**
   * Re-arm a worker that a provider pause stopped. `stop` stays terminal for a
   * retired session; only the RFC-349 rollback path — the frozen source session
   * resuming after a failed cutover — revives this exact instance.
   */
  resume(): void {
    this.stopped = false
    this.start()
  }

  async reconcileOnBoot(): Promise<void> {
    await this.launchGuards.reconcileStaleOnBoot()
    await this.drainAllDue()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.timer?.stop()
    this.timer = null
    this.launchGuards.supervisor.abortAll()
    await this.running
  }

  private async drain(): Promise<void> {
    do {
      this.requested = false
      await this.launchGuards.abortRevoked()
      await this.drainAllDue()
    } while (this.requested && !this.stopped)
    await this.reportRound()
  }

  /** An effect that is done, or gone, is not named any more: nothing of its merge request is left to report. */
  private async reportRound(): Promise<void> {
    const open: string[] = []
    if (this.undone.size > 0) {
      const mergeRequests = await this.persistence.unfinishedMergeRequests([...this.undone])
      for (const effectId of this.undone) {
        const mergeRequest = mergeRequests.get(effectId)
        if (mergeRequest === undefined) this.undone.delete(effectId)
        else if (this.failures.has(effectId))
          this.rounds.pieceFailed(mergeRequest, this.failures.get(effectId))
        else open.push(mergeRequest)
      }
    }
    this.failures.clear()
    this.rounds.ended(open)
  }

  private async drainAllDue(): Promise<void> {
    for (;;) {
      const effect = await this.claimNextDue()
      if (effect === null) return
      await this.applyClaimed(effect)
    }
  }

  private async claimNextDue(): Promise<MrControlEffectClaim | null> {
    return await this.persistence.claimNextDue({
      workerId: this.workerId,
      now: Date.now(),
      leaseMs: effectiveE2eLeaseMs(LEASE_MS),
    })
  }

  private async applyClaimed(effect: MrControlEffectClaim): Promise<void> {
    const input = {
      effectId: effect.id,
      binding: effect.binding,
      streamRevision: effect.revision,
      kind: effect.kind,
      deliveryId: effect.deliveryId,
    } as const
    try {
      // Stop visible tasks immediately; a slow pre-task launch must not delay
      // cancellation of work that already has an execution owner.
      await this.launchGuards.abortRevoked()
      const first = await this.participant.apply(this.mintCapability(input), input)
      await this.persistReceipts(effect.id, first)

      if (await this.launchGuards.hasLaunchBarrier(effect.binding, effect.revision)) {
        await this.finishAttempt(effect.id, {
          status: 'waiting-launches',
          nextAttemptAt: Date.now() + WAITING_RETRY_MS,
          lastError: null,
        })
        return
      }

      // Fixed-point sweep after the guard barrier closes. A task committed in
      // the second-gate→INSERT seam is now guaranteed to be visible.
      const final = await this.participant.apply(this.mintCapability(input), input)
      await this.persistReceipts(effect.id, final)
      const releaseOutcomes = await this.persistence.listReleaseOutcomes(effect.id)
      if (releaseOutcomes.some((outcome) => outcome === 'unreaped')) {
        await this.retryLater(
          effect,
          new Error('a task of this merge request was told to stop and is still running'),
          'task-driver-unreaped',
        )
        return
      }
      await this.finishAttempt(effect.id, {
        status: 'succeeded',
        nextAttemptAt: Date.now(),
        lastError: null,
      })
      this.undone.delete(effect.id)
    } catch (error) {
      await this.retryLater(effect, error, safeError(error))
    }
  }

  private async retryLater(
    effect: MrControlEffectClaim,
    error: unknown,
    lastError: string,
  ): Promise<void> {
    this.undone.add(effect.id)
    this.failures.set(effect.id, error)
    log.warn('terminal control attempt failed; retrying', {
      effectId: effect.id,
      attempt: effect.attemptCount,
      error: lastError,
    })
    await this.finishAttempt(effect.id, {
      status: 'retryable',
      nextAttemptAt: Date.now() + retryDelay(effect.attemptCount),
      lastError,
    })
  }

  private async persistReceipts(effectId: string, receipts: readonly Receipt[]): Promise<void> {
    const now = Date.now()
    await this.persistence.recordReceipts(
      effectId,
      receipts.map((receipt) => ({
        taskId: receipt.taskId,
        priorStatus: receipt.priorStatus,
        fenceOutcome: receipt.fenceOutcome,
        cancelOutcome: receipt.cancelOutcome,
        releaseOutcome:
          receipt.releaseOutcome === 'not-required' ? 'no-active-owner' : receipt.releaseOutcome,
        errorCode: receipt.errorCode,
      })),
      now,
    )
  }

  private async finishAttempt(
    effectId: string,
    state: Readonly<{
      status: MrControlEffectStatus
      nextAttemptAt: number
      lastError: string | null
    }>,
  ): Promise<void> {
    await this.persistence.finishAttempt({
      effectId,
      workerId: this.workerId,
      ...state,
      now: Date.now(),
    })
    if (
      this.timer !== null &&
      (state.status === 'waiting-launches' || state.status === 'retryable')
    ) {
      const delay = Math.max(0, state.nextAttemptAt - Date.now())
      const timeout = setTimeout(() => this.wake(effectId), delay)
      timeout.unref?.()
    }
  }
}
