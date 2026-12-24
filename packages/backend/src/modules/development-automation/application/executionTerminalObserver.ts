// RFC-509 — the execution terminal wake: find the mission of an execution, record one wake hint, then drive it.
import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import type { Logger } from '@/platform/logging/logger'
import type { MissionDriveOutcome } from './missionDriver'
import type { MissionPersistence } from './ports/missionStore'

/** RFC-714: the admitted work an execution's terminal observation (record the wake hint, drive the mission) runs as. */
const MISSION_TERMINAL_OBSERVATION_WORK_KIND = 'mission-terminal-observation'

export interface DevelopmentMissionExecutionTerminalObserver {
  agent(executionRef: string, options?: { readonly signal?: AbortSignal }): Promise<void>
  script(executionRef: string, options?: { readonly signal?: AbortSignal }): Promise<void>
}

export interface DevelopmentMissionExecutionTerminalObserverDependencies {
  readonly store: Pick<MissionPersistence, 'recordWakeHint'>
  readonly missionIdOfExecutionRef: (executionRef: string) => Promise<string | null>
  readonly drive: (
    missionId: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<Pick<MissionDriveOutcome, 'steps' | 'stop'>>
  readonly log: Pick<Logger, 'warn'>
  readonly newId: () => string
  readonly now: () => number
}

export function createMissionExecutionTerminalObserver(
  deps: DevelopmentMissionExecutionTerminalObserverDependencies,
): DevelopmentMissionExecutionTerminalObserver {
  const notify =
    (deliveryPrefix: 'agent-exec' | 'script-exec') =>
    async (
      executionRef: string,
      options: { readonly signal?: AbortSignal } = {},
    ): Promise<void> => {
      // RFC-714: closed before it started — write nothing; the wake sweep re-derives the collect from the attempt row.
      if (options.signal?.aborted === true) return
      const missionId = await deps.missionIdOfExecutionRef(executionRef)
      if (missionId === null) return
      await deps.store.recordWakeHint({
        id: deps.newId(),
        missionId,
        source: 'agent-execution',
        deliveryKey: `${deliveryPrefix}:${executionRef}`,
        now: deps.now(),
      })
      // The hint is recorded: whatever this drive leaves undone, the wake sweep takes up. So a failure is told, not raised.
      try {
        const outcome = await deps.drive(missionId, options)
        if (outcome.stop === 'step-budget')
          deps.log.warn('development mission drive reached its bounded step budget', {
            missionId,
            steps: outcome.steps,
          })
      } catch (error) {
        deps.log.warn('development mission drive after execution terminal failed', {
          missionId,
          err: error instanceof Error ? error.message : String(error),
        })
      }
    }
  return Object.freeze({
    agent: notify('agent-exec'),
    script: notify('script-exec'),
  })
}

/**
 * RFC-714: what the two launchers call when an execution has ended. The observation runs as admitted, abortable work;
 * refused, it writes nothing (the wake sweep re-derives the collect from the attempt row).
 */
export function createMissionTerminalObservations(input: {
  readonly work: Pick<ApplicationWork, 'launch'>
  readonly observer: DevelopmentMissionExecutionTerminalObserver
}): { agent(executionRef: string): void; script(executionRef: string): void } {
  const observe = (run: (signal: AbortSignal) => Promise<void>): void => {
    const launched = input.work.launch(MISSION_TERMINAL_OBSERVATION_WORK_KIND, run, {
      abortOnClose: true,
    })
    if (launched.admitted) void launched.settled.catch(() => undefined)
  }
  return {
    agent: (executionRef) => observe((signal) => input.observer.agent(executionRef, { signal })),
    script: (executionRef) => observe((signal) => input.observer.script(executionRef, { signal })),
  }
}
