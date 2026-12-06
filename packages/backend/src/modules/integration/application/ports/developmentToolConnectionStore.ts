// RFC-502 (RFC-294 S10 step 9): the read port of the Digital Employee tool connection catalog, moved here unchanged
// from infrastructure/developmentToolConnectionStore.ts so the catalog in application can take it; the store implements it.

import type { DevelopmentAdapterIdentityRow } from '../developmentAdapterCommands'

/**
 * RFC-660 (RFC-294 S17 batch 7): the users granted on a development adapter. Resource Catalog owns `resource_grants` and
 * implements this read; bootstrap hands it to the store.
 */
export interface DevelopmentToolGrantees {
  granteeUserIds(type: 'development_adapter', resourceId: string): Promise<readonly string[]>
}

export interface DevelopmentToolConnectionStore {
  identity(id: string): Promise<DevelopmentAdapterIdentityRow | null>
  identities(): Promise<readonly DevelopmentAdapterIdentityRow[]>
  revision(
    id: string,
    revision: number,
  ): Promise<{ readonly contentJson: string; readonly contentDigest: string } | null>
  grantedUserIds(id: string): Promise<ReadonlySet<string>>
}
