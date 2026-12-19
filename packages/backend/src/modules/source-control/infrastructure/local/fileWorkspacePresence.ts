import { existsSync } from 'node:fs'
import type { WorkspacePresenceQueries } from '../../application/ports/workspacePresence'
import type { WorkspaceRef } from '../../domain/workspaceRef'

/** RFC-726: an unbound reference (`null`) is answered as the stored empty reference always was. */
export function createFileWorkspacePresenceQueries(): WorkspacePresenceQueries {
  return Object.freeze({
    exists: (workspaceRef: WorkspaceRef | null) => existsSync(workspaceRef ?? ''),
  })
}
