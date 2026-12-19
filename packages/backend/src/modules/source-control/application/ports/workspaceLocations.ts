// RFC-725 (RFC-294 W5 step two, upper half) — where a workspace reference lives, for the named infrastructure adapters
// that need the last hop (a hosted helper command's volume and path). Only the selected owner interprets references;
// the tag makes a caller that needs one kind fail explicitly on the other instead of using a volume path as a host path.

import type { WorkspaceRef } from '../../domain/workspaceRef'

/**
 * A workspace reference, interpreted: a path on the daemon's host, or a path in a hosted task volume (`path` absolute in
 * the volume, `relative` to its root — the platform file API addresses the latter).
 */
export type WorkspaceLocation =
  | { readonly kind: 'host'; readonly path: string }
  | {
      readonly kind: 'volume'
      readonly owner: string
      readonly path: string
      readonly relative: string
    }

export interface WorkspaceLocations {
  /** Interpret `workspaceRef` (joined with `relative` when given); a malformed reference throws. RFC-726: `null` (unbound)
   * resolves as the stored empty reference always did — a host location with an empty path. */
  resolve(workspaceRef: WorkspaceRef | null, relative?: string): WorkspaceLocation
  /** The reference of `path` in the volume `owner` (hosted only). */
  reference(owner: string, path: string): WorkspaceRef
}
