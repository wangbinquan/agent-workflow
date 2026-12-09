// RFC-678 (RFC-294 S17 batch 12, entry G) — the one part of the workgroup task room that is Resource Catalog's: when a
// config update adds agent members, which of them the caller may reference. The room moved to task-execution; its port
// (`WorkgroupTaskRoomAgentVisibilityInTx`) is declared there and this file implements it structurally (it does not import
// task-execution: resource-catalog → task-execution is not an offered edge). Bootstrap hands the factory to the room,
// which binds it to its own transaction. The read and the two refusals moved verbatim from the room
// (`visibleAgentRows` and the `assertNoMissingResourceRefs` call after it, HEAD d661055b): an agent the caller cannot see
// fails first, then one that does not exist; both as `acl-missing-refs` with `{ missing }`.
import { and, eq, inArray } from 'drizzle-orm'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { ValidationError } from '@/platform/errors/domainErrors'
import {
  hasPrivateResourceAccess,
  hasResourceAclBypass,
  isVisibleRow,
} from '../domain/resourceAccess'
import type { WorkgroupOperationContext } from '../public/participants'
import { assertNoMissingResourceRefs } from './referenceUsability'

export interface WorkgroupRoomAgentVisibility {
  resolveAddedAgents(
    authority: WorkgroupOperationContext,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, Readonly<{ id: string; name: string }>>>
}

async function visibleAgentRows(
  transaction: PersistenceTx,
  authority: WorkgroupOperationContext,
  ids: readonly string[],
): Promise<ReadonlyMap<string, Readonly<{ id: string; name: string }>>> {
  if (ids.length === 0) return new Map()
  const { agents } = tablesOf(transaction)
  const { resourceGrants } = tablesOf(transaction)
  const rows = await transaction
    .select({
      id: agents.id,
      name: agents.name,
      ownerUserId: agents.ownerUserId,
      visibility: agents.visibility,
    })
    .from(agents)
    .where(inArray(agents.id, [...ids]))
  let granted = new Set<string>()
  if (!hasResourceAclBypass(authority) && hasPrivateResourceAccess(authority)) {
    granted = new Set(
      (
        await transaction
          .select({ resourceId: resourceGrants.resourceId })
          .from(resourceGrants)
          .where(
            and(
              eq(resourceGrants.resourceType, 'agent'),
              eq(resourceGrants.userId, authority.user.id),
              inArray(resourceGrants.resourceId, [...ids]),
            ),
          )
      ).map((row) => row.resourceId),
    )
  }
  const visible = hasResourceAclBypass(authority)
    ? rows
    : rows.filter((row) =>
        hasPrivateResourceAccess(authority)
          ? isVisibleRow(authority, row, granted)
          : row.visibility === 'public',
      )
  const visibleIds = new Set(visible.map((row) => row.id))
  const hidden = ids.filter((id) => rows.some((row) => row.id === id) && !visibleIds.has(id))
  if (hidden.length > 0) {
    throw new ValidationError(
      'acl-missing-refs',
      `you do not have access to: ${hidden.map((id) => `agent '${id}'`).join(', ')}`,
      { missing: hidden.map((id) => ({ type: 'agent', name: id })) },
    )
  }
  return new Map(visible.map((row) => [row.id, { id: row.id, name: row.name }]))
}

/** The room's agent visibility check, bound to the transaction the room holds. */
export function createWorkgroupRoomAgentVisibility(
  transaction: PersistenceTx,
): WorkgroupRoomAgentVisibility {
  return Object.freeze({
    async resolveAddedAgents(authority: WorkgroupOperationContext, ids: readonly string[]) {
      const addedAgents = await visibleAgentRows(transaction, authority, ids)
      assertNoMissingResourceRefs(
        ids
          .filter((id) => !addedAgents.has(id))
          .map((id) => ({ type: 'agent' as const, name: id })),
      )
      return addedAgents
    },
  })
}
