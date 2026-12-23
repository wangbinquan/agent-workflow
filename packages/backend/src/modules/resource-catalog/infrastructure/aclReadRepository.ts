// RFC-359 W4-D3 —— resource-catalog 自有 ACL 类型的读端口：一份实现，两个 provider 共用。
// 快照读在同一个目录写事务原语里（SERIALIZABLE：identity / grants / users 三张表一致），owner / name 预检直接读。

import { tablesOf } from '@/platform/persistence/sessionTables'
import type { AclResourceType, UserPublic } from '@agent-workflow/shared'
import { and, eq } from 'drizzle-orm'

import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type {
  ResourceCatalogAclIdentityReadPort,
  ResourceCatalogAclReadPort,
  ResourceCatalogTableAclType,
} from '../application/ports/providerResourceCatalogPersistence'
import type { ResourceAclIdentityPersistence } from '../application/ports/resourceAclPersistence'
import type {
  ContributedAclResourceType,
  ResourceAclContribution,
  ResourceAclContributions,
} from '../application/ports/resourceAclContributions'
import type { ResourceCatalogAccountReadsFactory } from '../application/ports/accountReads'
import { ACL_TABLES } from './aclRegistry'
import { runResourceCatalogTransaction } from './resourceCatalogTransaction'
import { catalogResourcePredicate } from './workflowCatalogPredicate'

/** RFC-667: the types whose identity table is in the catalog's own roster (`ACL_TABLES`). */
export type OwnedAclResourceType = ResourceCatalogTableAclType

export function isOwnedAclResourceType(
  db: object,
  type: AclResourceType,
): type is OwnedAclResourceType {
  return type in ACL_TABLES(db)
}

/** RFC-667: the contributed types, each exactly once (the keys are checked against the union). */
const CONTRIBUTED_ACL_TYPES = {
  capability_template: true,
  action_template: true,
  verification_profile: true,
  digital_employee: true,
  automation_policy: true,
} as const satisfies Readonly<Record<ContributedAclResourceType, true>>

/**
 * RFC-667: the owner that answers a contributed type's identity row. `contributions` is `null` only where a port never
 * serves a contributed type (the foreign path, and the per-call helpers over the catalog's own tables): the type then
 * reaches `ownedAclTable`, which refuses it as it refuses a foreign type.
 */
export function aclContributionFor(
  contributions: ResourceAclContributions | null,
  type: AclResourceType,
): ResourceAclContribution | undefined {
  return contributions !== null && type in CONTRIBUTED_ACL_TYPES
    ? contributions[type as ContributedAclResourceType]
    : undefined
}

/**
 * 非目录自有的类型（development_adapter / employee_*）由各自 owner 的 identity persistence 承担，这里不认；
 * RFC-667：他域交来的五类（`aclContributionFor`）也不在名册里，同样不认。
 */
export function ownedAclTable(db: object, type: AclResourceType) {
  if (!isOwnedAclResourceType(db, type)) {
    throw new Error(`ACL identity persistence is required for ${type}`)
  }
  return ACL_TABLES(db)[type]
}

async function getAclResourceOwner(
  db: PersistenceDb,
  type: AclResourceType,
  id: string,
): Promise<string | null | undefined> {
  const table = ownedAclTable(db, type)
  const rows = await db
    .select({ ownerUserId: table.ownerUserId })
    .from(table)
    .where(catalogResourcePredicate(type, table.id, eq(table.id, id)))
    .limit(1)
  return rows[0]?.ownerUserId
}

/**
 * RFC-659: the snapshot's users, read from identity-access on the snapshot's transaction (a helper takes the factory and
 * the handle, as RFC-658's launch checks do, so the transaction callback only passes the factory on).
 */
async function snapshotUsers(
  transaction: PersistenceTx,
  accounts: ResourceCatalogAccountReadsFactory,
  userIds: readonly string[],
): Promise<readonly UserPublic[]> {
  return userIds.length === 0 ? [] : await accounts(transaction).publicUsers(userIds)
}

/**
 * RFC-359 W4-D6：非目录自有的类型由 owner 的 identity persistence 给 aclRevision，identity 行取调用方交来的
 * fallback（路由已经加载并授权过的那一行）；目录自有类型直接读 ACL_TABLES。grants / users 两条路径同一份。
 * RFC-667：他域交来的五类在同一个快照事务里由 owner 读 identity 行（与目录自有类型同列、同次序）。
 */
export function createResourceAclReadPort(
  db: PersistenceDb,
  /** RFC-659: identity-access's account reads (bootstrap binds them), bound to the snapshot's transaction. */
  accounts: ResourceCatalogAccountReadsFactory,
  /** RFC-667: the contributed types' owners (bootstrap assembles them); `null` where none is served (see `aclContributionFor`). */
  contributions: ResourceAclContributions | null,
  identityPersistence?: ResourceAclIdentityPersistence,
): ResourceCatalogAclReadPort<AclResourceType> {
  const port: ResourceCatalogAclReadPort<AclResourceType> = {
    async readSnapshot(type, resourceId, fallbackIdentity) {
      if (identityPersistence !== undefined && identityPersistence.type !== type) {
        throw new Error(
          `ACL identity persistence type ${identityPersistence.type} cannot serve ${type}`,
        )
      }
      const contribution =
        identityPersistence === undefined ? aclContributionFor(contributions, type) : undefined
      const table =
        identityPersistence === undefined && contribution === undefined
          ? ownedAclTable(db, type)
          : null
      return runResourceCatalogTransaction(db, async (transaction) => {
        const identity =
          contribution !== undefined
            ? await contribution.readSnapshotRow(transaction, resourceId)
            : table === null
              ? {
                  ...fallbackIdentity,
                  aclRevision: await identityPersistence!.getRevision(resourceId),
                }
              : (
                  await transaction
                    .select({
                      id: table.id,
                      ownerUserId: table.ownerUserId,
                      visibility: table.visibility,
                      aclRevision: table.aclRevision,
                    })
                    .from(table)
                    .where(catalogResourcePredicate(type, table.id, eq(table.id, resourceId)))
                    .limit(1)
                )[0]
        if (identity === undefined) return null
        const { resourceGrants } = tablesOf(transaction)
        const grants = await transaction
          .select({ userId: resourceGrants.userId, level: resourceGrants.level })
          .from(resourceGrants)
          .where(
            and(eq(resourceGrants.resourceType, type), eq(resourceGrants.resourceId, resourceId)),
          )
        const userIds = [
          ...new Set([
            ...(typeof identity.ownerUserId === 'string' ? [identity.ownerUserId] : []),
            ...grants.map((grant) => grant.userId),
          ]),
        ]
        const userRows = await snapshotUsers(transaction, accounts, userIds)
        return {
          identity: {
            id: identity.id,
            ownerUserId: identity.ownerUserId ?? null,
            visibility: identity.visibility ?? 'public',
          },
          aclRevision: identity.aclRevision,
          grants,
          users: new Map<string, UserPublic>(userRows.map((row) => [row.id, row])),
        }
      })
    },
  }
  return Object.freeze(port)
}

/** Internal owner/name preflight reads used by Intent apply preflight. */
export function createResourceCatalogAclIdentityReadPort(
  db: PersistenceDb,
): ResourceCatalogAclIdentityReadPort {
  const port: ResourceCatalogAclIdentityReadPort = {
    getOwner: (type, id) => getAclResourceOwner(db, type, id),
  }
  return Object.freeze(port)
}
