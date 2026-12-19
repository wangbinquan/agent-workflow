// RFC-725 (RFC-294 W5 step two, upper half): the hosted adapters' last hop — the volume and path a workspace reference
// names, through Source Control's `WorkspaceLocations` (it replaced the `locate` closure bootstrap handed over). A native
// reference has no volume: the adapters refuse it with the error the closure threw.
import type { WorkspaceLocations } from '@/modules/source-control/public/participants'

export interface HostedVolumeLocation {
  readonly taskId: string
  readonly path: string
  readonly relative: string
}

export function hostedVolumeLocation(
  locations: WorkspaceLocations,
  workspaceRef: string,
  relative?: string,
): HostedVolumeLocation {
  const location = locations.resolve(workspaceRef, relative)
  if (location.kind !== 'volume') throw new Error('hosted-workspace-reference-required')
  return { taskId: location.owner, path: location.path, relative: location.relative }
}
