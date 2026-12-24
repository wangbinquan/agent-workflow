// RFC-737: the ACL endpoints of every resource type behind one pair of functions. Most types are the catalog's own; the
// identity rows of the others belong to other contexts, whose endpoints check first that the resource can be seen.
import type { AclResourceType, ResourceAcl, UpdateResourceAclBody } from '@agent-workflow/shared'
import type { AclRow } from '../domain/resourceAccess'
import type { Actor } from './ports/actor'
import type { ResourceCatalogOwnedAclType } from './ports/providerResourceCatalogPersistence'
import type { ResourceAclApplication } from './resourceAcl'
import type { ResourceAuthorizationApplication } from './resourceAuthorization'

export interface ResourceAclEndpoints<Type extends AclResourceType = AclResourceType> {
  getResourceAcl(actor: Actor, type: Type, row: AclRow): Promise<ResourceAcl>
  updateResourceAcl(
    actor: Actor,
    type: Type,
    row: AclRow,
    body: UpdateResourceAclBody,
    options?: { readonly updatedAt?: number },
  ): Promise<ResourceAcl>
}

type ForeignAclType = Exclude<AclResourceType, ResourceCatalogOwnedAclType>

/** What cannot be seen does not exist: the ACL of such a resource answers like one that is not there. */
export function readVisibleResourceAcl(
  authorization: Pick<ResourceAuthorizationApplication, 'requireResourceView'>,
  acl: Pick<ResourceAclApplication<AclResourceType>, 'getResourceAcl'>,
): ResourceAclEndpoints['getResourceAcl'] {
  return async (actor, type, row) => {
    await authorization.requireResourceView(actor, type, row)
    return await acl.getResourceAcl(actor, type, row)
  }
}

export function joinResourceAclEndpoints(
  owned: ResourceAclEndpoints<ResourceCatalogOwnedAclType>,
  foreign: Readonly<Record<ForeignAclType, ResourceAclEndpoints>>,
): ResourceAclEndpoints {
  const isForeign = (type: AclResourceType): type is ForeignAclType => type in foreign
  return {
    getResourceAcl: (actor, type, row) =>
      isForeign(type)
        ? foreign[type].getResourceAcl(actor, type, row)
        : owned.getResourceAcl(actor, type, row),
    updateResourceAcl: (actor, type, row, body, options) =>
      isForeign(type)
        ? foreign[type].updateResourceAcl(actor, type, row, body, options)
        : owned.updateResourceAcl(actor, type, row, body, options),
  }
}
