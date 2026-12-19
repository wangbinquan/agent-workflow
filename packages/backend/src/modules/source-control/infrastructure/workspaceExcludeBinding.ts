import type { WorkspaceExcludeParticipant } from '../public/participants'
import { ensureWorkspaceExcludeProfile } from './workspaceExcludeManager'

/** RFC-308: the per-worktree exclude profile binder (RFC-725: module-internal; selections and the materializer bind it). */
export function bindWorkspaceExcludeParticipant(input: {
  worktreePath: string
  appHome?: string
}): WorkspaceExcludeParticipant {
  return {
    ensure: (request = {}) =>
      ensureWorkspaceExcludeProfile({
        ...input,
        directChildMounts: request.directChildMounts ?? [],
      }),
  }
}
