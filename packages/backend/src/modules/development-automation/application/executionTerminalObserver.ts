// RFC-509 — the execution terminal wake: find the mission of an execution, record one wake hint, then drive it.
import type { MissionPersistence } from './ports/missionStore'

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
  ) => Promise<unknown>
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
      await deps.drive(missionId, options).then(
        () => undefined,
        () => undefined,
      )
    }
  return Object.freeze({
    agent: notify('agent-exec'),
    script: notify('script-exec'),
  })
}
