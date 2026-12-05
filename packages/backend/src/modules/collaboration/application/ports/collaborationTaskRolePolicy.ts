import type { Actor } from './actor'
import type { TaskActorRole } from '@agent-workflow/shared'

export interface CollaborationTaskRolePolicy {
  resolveTaskRole(actor: Actor, ownerUserId: string | null, isMember: boolean): TaskActorRole | null
  hasResourceAclBypass(actor: Actor): boolean
}
