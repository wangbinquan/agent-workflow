import type { WorkspaceRef } from '@/modules/source-control/public/types'

/**
 * A mount is relative to the recorded workspace, independently of the SQL provider. RFC-726: the mount's reference is
 * derived from the root's (stored spelling in, stored spelling out: no root is `''`); the one task-execution derivation of
 * a reference, named by the RFC-726 minting guard — moving it behind Source Control is the isolation step's.
 */
export function taskMountWorktreePath(
  root: WorkspaceRef | '' | null,
  mountPath: string,
): WorkspaceRef | '' {
  if (root === null) return ''
  if (mountPath === '') return root
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  return (root.replace(/[/\\]+$/u, '') +
    separator +
    mountPath.split('/').join(separator)) as WorkspaceRef
}
