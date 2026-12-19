// RFC-725: the hosted interpretation of workspace references for the named last-hop adapters — the parsers the
// bootstrap closures (`locate` / `reference`) and `hostedWorkspaceOwnerFromReference` used, unchanged. A native
// reference (not `cs-workspace:`) has no platform owner: it resolves to a host location.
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

function resolveHostedWorkspace(workspaceRef: string, relative?: string): WorkspaceLocation {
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
