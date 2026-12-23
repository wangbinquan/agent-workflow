// RFC-725 (RFC-294 W5 step two, upper half): the hosted adapters' last hop — the volume and path a workspace reference
// names, through `WorkspaceLocations` (it replaced the `locate` closure bootstrap handed over). A native reference has no
// volume: the adapters refuse it with the error the closure threw. RFC-733: moved here from task-execution, because
// development automation's hosted adapters make the same hop.
import { workspaceRefOrNull, type WorkspaceRef } from '../domain/workspaceRef'
import type { WorkspaceLocations } from './ports/workspaceLocations'

export interface HostedVolumeLocation {
  readonly taskId: string
  readonly path: string
  readonly relative: string
}

export function hostedVolumeLocation(
  locations: WorkspaceLocations,
  workspaceRef: WorkspaceRef | '',
  relative?: string,
): HostedVolumeLocation {
  // RFC-728: only branded references reach this last hop (the content receivers decode their dialect themselves); the
  // stored spelling's `''` is unbound (`null`) and refused as before.
  const location = locations.resolve(workspaceRefOrNull(workspaceRef), relative)
  if (location.kind !== 'volume') throw new Error('hosted-workspace-reference-required')
  return { taskId: location.owner, path: location.path, relative: location.relative }
}
