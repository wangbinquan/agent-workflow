import type { WorkspaceRef } from '../../domain/workspaceRef'

/** Physical workspace presence; only the selected adapter interprets the reference (RFC-726: `null` is an unbound
 * workspace, answered as the stored empty reference always was). */
export interface WorkspacePresenceQueries {
  exists(workspaceRef: WorkspaceRef | null): boolean | Promise<boolean>
}
