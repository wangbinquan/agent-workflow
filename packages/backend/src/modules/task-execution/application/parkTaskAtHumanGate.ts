// RFC-349 — provider-neutral human-gate park command.

import type { PreparedHumanGateRef } from '../domain/humanGateContinuation'
import type {
  HumanGateTaskLifecycle,
  HumanGateTaskParkResult,
} from './ports/humanGateTaskLifecycle'
import type { TaskExecutionContextRef } from './ports/taskExecutionTopology'
import { assertTaskExecutionContext } from './taskExecutionContext'

export type ParkTaskAtHumanGateResult = HumanGateTaskParkResult

export async function parkTaskAtHumanGate(
  persistence: HumanGateTaskLifecycle,
  input: {
    readonly prepared: PreparedHumanGateRef
    /** The drive that parks its task: it has to be this task's. */
    readonly executionContext?: TaskExecutionContextRef
    readonly now?: number
  },
): Promise<ParkTaskAtHumanGateResult> {
  const { executionContext, prepared } = input
  if (executionContext !== undefined) assertTaskExecutionContext(executionContext, prepared.taskId)
  return await persistence.parkPrepared({
    prepared,
    ...(executionContext === undefined ? {} : { token: executionContext.token }),
    now: input.now ?? Date.now(),
  })
}
