// RFC-642 — the actor a memory move acts for, composed from the account facts that `currentActor` (memory's
// infrastructure) re-reads inside the move's transaction. This is the composition the retired `auth/actor.ts`
// `buildActor` made for that one caller, kept as a pure rule so the infrastructure only does the re-read
// (RFC-294 S13: rules that do no IO leave infrastructure):
//   - account permissions from the role and the stored grants;
//   - a personal access token narrowed to memory's one scope, `memory:update`, with the default purpose `mcp_only`;
//   - the account record frozen as re-read (it carries `accessRevision`), the revision doubling as the authority fence.
// RFC-659: the re-read goes through identity-access's account reads (bound to the move's transaction), so memory no
// longer touches identity-access's tables; an in-transaction current-authority participant could later replace the
// re-read and this composition together.
import {
  resolveEffectiveAccountPermissions,
  resolveTokenPermissions,
  type Permission,
} from '@agent-workflow/shared'
import type { Actor, ActorSource } from './ports/actor'

export function actorFromAccount(input: {
  readonly user: Actor['user'] & { readonly accessRevision: number }
  readonly source: ActorSource
  readonly additionalPermissions: ReadonlyArray<Permission>
}): Actor {
  const accountPermissions = resolveEffectiveAccountPermissions({
    role: input.user.role,
    additionalPermissions: input.additionalPermissions,
  })
  return Object.freeze({
    user: Object.freeze({ ...input.user }),
    source: input.source,
    permissions:
      input.source === 'pat'
        ? resolveTokenPermissions({ accountPermissions, matrix: ['memory:update'] })
        : accountPermissions,
    ...(input.source === 'pat' ? { purpose: 'mcp_only' as const } : {}),
    authorityRevision: input.user.accessRevision,
  })
}
