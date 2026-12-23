import type {
  ResourceGrantLevel,
  ResourceVisibility,
  IntentResourceType,
} from '@agent-workflow/shared'

export interface IntentContextResourceAuthorizationRow {
  readonly resourceType: IntentResourceType
  readonly resourceId: string
  readonly name: string
  readonly ownerUserId: string | null
  readonly visibility: ResourceVisibility
}

/** Provider-transaction-bound reads used by one Intent context session. */
export interface IntentContextResourceAuthorizationReadPort {
  loadIdentity(
    resourceType: IntentResourceType,
    resourceId: string,
  ): Promise<IntentContextResourceAuthorizationRow | null>
  loadGrantLevel(
    resourceType: IntentResourceType,
    resourceId: string,
    userId: string,
  ): Promise<ResourceGrantLevel | null>
}
