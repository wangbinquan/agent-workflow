import type { IntentResourceType, GrantResourceType } from '@agent-workflow/shared'

/** Identity-only resource reference over the largest canonical target roster. */
export interface ResourceRef<K extends GrantResourceType = GrantResourceType> {
  readonly kind: K
  readonly id: string
}

export type CatalogResourceRef<K extends IntentResourceType = IntentResourceType> = ResourceRef<K>
