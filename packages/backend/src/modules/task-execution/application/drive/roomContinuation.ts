// RFC-387: room admission is durable; an immediate drive is only a best-effort wake.
import type { TaskRoundFailure } from '../ports/periodicRounds'
import type { TaskExecutionTopologyLogger } from '../ports/taskExecutionTopology'
import type { RoomWakePersistence, RoomWakeRef } from '../ports/roomWake'

const MAX_RETRIES = 3
const FIRST_WAKE_GRACE_MS = 1_000

export function createRoomContinuation(input: {
  readonly assertResumable: (taskId: string, verb: string) => Promise<void>
  readonly canResume: (taskId: string) => Promise<boolean>
  readonly gateContinuation: (
    continuation: Readonly<{ taskId: string; continuationRef: string }>,
  ) => Promise<void>
  readonly log: TaskExecutionTopologyLogger
  readonly now?: () => number
}) {
  // RFC-708. This instance owns only wakes submitted here, never another
  // application's pending rows. The database owns admission and completion.
  const clock = input.now ?? (() => performance.now())
  const wakes = new Map<string, { ref: RoomWakeRef; eligibleAt: number; retries: number }>()

  const drive = async (ref: RoomWakeRef, taskFailed?: TaskRoundFailure): Promise<void> => {
    try {
      await input.gateContinuation({ taskId: ref.taskId, continuationRef: ref.intentId })
    } catch (error) {
      input.log.warn('room continuation wake failed', {
        ...ref,
        error: error instanceof Error ? error.message : String(error),
      })
      taskFailed?.(ref.taskId, error)
    }
  }

  return Object.freeze({
    assertResumable: input.assertResumable,
    canResume: input.canResume,
    async driveAfterCommit(ref: RoomWakeRef): Promise<void> {
      if (wakes.has(ref.intentId)) return
      // Register before awaiting. A late acknowledgement cannot reset the budget.
      wakes.set(ref.intentId, { ref, eligibleAt: clock() + FIRST_WAKE_GRACE_MS, retries: 0 })
      await drive(ref)
    },
    // One round of the daemon's `workgroup-room-continuation` job, one at a time. An early
    // return from the driver (busy task) is not evidence of a durable claim. `open`: the tasks
    // whose message is too fresh for this round.
    async reconcile(
      persistence: RoomWakePersistence,
      taskFailed: TaskRoundFailure,
    ): Promise<{ readonly open: readonly string[] }> {
      const now = clock()
      const open: string[] = []
      for (const wake of [...wakes.values()]) {
        const { ref } = wake
        if (now < wake.eligibleAt) {
          open.push(ref.taskId)
          continue
        }
        try {
          if (!(await persistence.isPending(ref))) {
            wakes.delete(ref.intentId)
          } else if (wake.retries < MAX_RETRIES) {
            wake.retries += 1
            await drive(ref, taskFailed)
          } else if (await persistence.interruptPending(ref)) {
            wakes.delete(ref.intentId)
          }
        } catch (error) {
          // Keep this item, including its spent attempts, for the next read.
          input.log.warn('room continuation reconciliation failed', {
            ...ref,
            error: error instanceof Error ? error.message : String(error),
          })
          taskFailed(ref.taskId, error)
        }
      }
      return { open }
    },
  })
}
