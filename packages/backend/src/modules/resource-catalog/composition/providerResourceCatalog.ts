import type { Actor } from '../application/ports/actor'
import type { QueryContext } from '@/modules/identity-access/public/participants'
import {
  createResourceAclApplication,
  type ResourceAclApplication,
} from '../application/resourceAcl'
import {
  createResourceAuthorizationApplication,
  type ResourceAuthorizationApplication,
} from '../application/resourceAuthorization'
import { createResourceCatalogQueryApplication } from '../application/resourceCatalogQuery'
import type {
  ResourceCatalogAclPersistence,
  ResourceCatalogSummaryReadPort,
} from '../application/ports/providerResourceCatalogPersistence'
import type { ResourceCatalogQuery } from '../public/queries'
import { createResourceCatalogSummaryReadPort } from '../infrastructure/catalogQuery'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createResourceAclReadPort,
  createResourceCatalogAclIdentityReadPort,
} from '../infrastructure/aclReadRepository'
import {
  createResourceAclMutationPort,
  type ResourceAclMutationLifecycle,
} from '../infrastructure/resourceAclRepository'
import { createResourceGrantReadPort } from '../infrastructure/resourceVisibility'
import type { ResourceCatalogAccountReadsFactory } from '../application/ports/accountReads'
import type { ResourceAclContributions } from '../application/ports/resourceAclContributions'

export interface ResourceCatalogQueryFactory {
  createQuery(input: {
    readonly resolveActor: (context: QueryContext) => Actor
  }): ResourceCatalogQuery
}

export interface ProviderResourceCatalogComposition extends ResourceCatalogQueryFactory {
  readonly persistence: ResourceCatalogAclPersistence
  readonly authorization: ResourceAuthorizationApplication
  readonly acl: ResourceAclApplication
}

/** Pure application composition over one provider-selected persistence bundle. */
export function composeProviderResourceCatalog(
  persistence: ResourceCatalogAclPersistence,
  summaries: ResourceCatalogSummaryReadPort,
): ProviderResourceCatalogComposition {
  const authorization = createResourceAuthorizationApplication(persistence.grants)
  return Object.freeze({
    persistence,
    authorization,
    acl: createResourceAclApplication({
      authorization,
      mutation: persistence.mutations,
      read: persistence.reads,
    }),
    createQuery(input: { readonly resolveActor: (context: QueryContext) => Actor }) {
      return createResourceCatalogQueryApplication({
        summaries,
        resolveActor: input.resolveActor,
      })
    },
  })
}

/**
 * RFC-359 W4-D3：目录自有 ACL 类型的读 / 写 / owner-name 预检端口只有一份中立实现，两个 provider 装同一份。
 * 非自有类型（development_adapter / employee_*）仍由各 owner 的 identity persistence 经 composition/resourceAcl.ts 承担。
 * RFC-667：表在他域的五类由 owner 在目录事务里回答 identity 行（`aclContributions`，bootstrap 汇总，必填）。
 */
export function composeResourceCatalogFor(input: {
  readonly db: PersistenceDb
  /** RFC-659: identity-access's account reads (bootstrap binds the factory) for the ACL snapshot and write. */
  readonly accounts: ResourceCatalogAccountReadsFactory
  /** RFC-667: Code Capability's and Development Automation's identity rows for their ACL types (bootstrap assembles them). */
  readonly aclContributions: ResourceAclContributions
  readonly lifecycle?: ResourceAclMutationLifecycle
}): ProviderResourceCatalogComposition {
  return composeProviderResourceCatalog(
    Object.freeze({
      grants: createResourceGrantReadPort(input.db),
      reads: createResourceAclReadPort(input.db, input.accounts, input.aclContributions),
      mutations: createResourceAclMutationPort(
        input.db,
        input.accounts,
        input.aclContributions,
        input.lifecycle,
      ),
      identities: createResourceCatalogAclIdentityReadPort(input.db),
    }),
    createResourceCatalogSummaryReadPort(input.db),
  )
}
