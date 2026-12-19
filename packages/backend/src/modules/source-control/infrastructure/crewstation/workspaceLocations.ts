// RFC-725: the hosted interpretation of workspace references for the named last-hop adapters — the parsers the
// bootstrap closures (`locate` / `reference`) and `hostedWorkspaceOwnerFromReference` used, unchanged. A native
// reference (not `cs-workspace:`) has no platform owner: it resolves to a host location.
import type { WorkspaceRef } from '../../domain/workspaceRef'
import type {
  WorkspaceLocation,
  WorkspaceLocations,
} from '../../application/ports/workspaceLocations'
import {
  hostedWorkspaceReference,
  joinHostedWorkspaceReference,
  parseHostedWorkspaceReference,
} from './workspaceReference'

const PREFIX = 'cs-workspace:'

// RFC-726: an unbound reference (`null`) resolves as the stored empty reference always did (a host location).
function resolveHostedWorkspace(
  reference: WorkspaceRef | null,
  relative?: string,
): WorkspaceLocation {
  const workspaceRef: string = reference ?? ''
  if (!workspaceRef.startsWith(PREFIX))
    return {
      kind: 'host',
      path: relative === undefined ? workspaceRef : `${workspaceRef}/${relative}`,
    }
  const location = parseHostedWorkspaceReference(
    relative === undefined ? workspaceRef : joinHostedWorkspaceReference(workspaceRef, relative),
  )
  return {
    kind: 'volume',
    owner: location.taskId,
    path: location.path,
    relative: location.relative,
  }
}

export function createHostedWorkspaceLocations(): WorkspaceLocations {
  return Object.freeze<WorkspaceLocations>({
    resolve: resolveHostedWorkspace,
    reference: hostedWorkspaceReference,
  })
}
