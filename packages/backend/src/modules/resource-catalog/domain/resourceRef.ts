import type { CatalogSelectorKind, GrantTargetKind } from './resourceKinds'

/** Identity-only resource reference over the largest canonical target roster. */
export interface ResourceRef<K extends GrantTargetKind = GrantTargetKind> {
  readonly kind: K
  readonly id: string
}

export type CatalogResourceRef<K extends CatalogSelectorKind = CatalogSelectorKind> = ResourceRef<K>

export function resourceRef<K extends GrantTargetKind>(kind: K, id: string): ResourceRef<K> {
  return Object.freeze({ kind, id })
}
