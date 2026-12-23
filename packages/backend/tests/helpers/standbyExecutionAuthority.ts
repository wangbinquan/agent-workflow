// RFC-733 (RFC-294 W9-D) — a test double of the execution authority: an instance that never becomes active and names why.
// RFC-370 M0 ran it in production until the platform's execution lease replaced it; the cases that need "a hosted instance
// without the lease" (the backup route, the deployment profile) keep it here. The real standby state is the CrewStation
// authority's (`crewStationExecutionAuthority.ts`), covered by `rfc370-m0-hosted-control-plane` and `rfc370-m1-execution-authority`.
import type {
  ExecutionAuthorityPort,
  ExecutionAuthorityState,
  ExecutionFence,
} from '@/modules/system-operations/application/ports/executionAuthority'

export function createStandbyExecutionAuthority(input: {
  readonly reason: string
}): ExecutionAuthorityPort {
  const state: ExecutionAuthorityState = Object.freeze({ kind: 'standby', reason: input.reason })
  const never = new Promise<ExecutionFence>(() => {})
  return Object.freeze({
    current: () => state,
    whenActive: () => never,
    onLost: () => () => {},
    close: async () => {},
  })
}
