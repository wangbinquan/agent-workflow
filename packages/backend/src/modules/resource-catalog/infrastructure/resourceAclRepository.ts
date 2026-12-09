// RFC-359 W4-D3 —— resource-catalog 自有 ACL 类型的写端口：一份实现，两个 provider 共用。
// identity 行的 CAS（aclRevision）、grants 整体替换与 owner 侧的 after-write 钩子在同一个目录写事务原语里
// （SERIALIZABLE：PG 抬升隔离级别并重试，SQLite 独占事务）。owner + name 撞库经引擎能力矩阵归类。

import { tablesOf } from '@/platform/persistence/sessionTables'
import type { AclResourceType } from '@agent-workflow/shared'
import { and, eq, ne } from 'drizzle-orm'

import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { postgresqlUniqueViolationConstraint } from '@/platform/persistence/capabilities'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import { ConflictError } from '@/platform/errors/domainErrors'
import type {
  ResourceCatalogAclMutationChange,
  ResourceCatalogAclMutationPort,
} from '../application/ports/providerResourceCatalogPersistence'
import type {
  ResourceAclIdentityMutation,
  ResourceAclIdentityPersistence,
} from '../application/ports/resourceAclPersistence'
import type { ResourceCatalogAccountReadsFactory } from '../application/ports/accountReads'
import type { ResourceAclContributions } from '../application/ports/resourceAclContributions'
import { OWNER_NAME_UNIQUE_CONSTRAINTS, OWNER_NAME_UNIQUE_TYPES } from './aclRegistry'
import { aclContributionFor, ownedAclTable } from './aclReadRepository'
import { runResourceCatalogTransaction } from './resourceCatalogTransaction'
import { catalogResourcePredicate } from './workflowCatalogPredicate'

export interface ResourceAclMutationLifecycle {
  afterWriteInTransaction?(
    transaction: PersistenceTx,
    change: ResourceCatalogAclMutationChange<AclResourceType>,
  ): Promise<void> | void
}

/**
 * owner + name 唯一键撞库：先经能力矩阵判定是不是唯一冲突，再核对约束名（PG 带约束名；SQLite 的驱动错误
 * 只有一句 `UNIQUE constraint failed: <table>.<col>`，没有约束名——与此前 SQLite 侧的判据一致，视为撞库）。
 */
export function isOwnerNameConstraintError(db: PersistenceDb, error: unknown): boolean {
  if (engineOf(db).classifyError(error) !== 'unique-violation') return false
  const constraint = postgresqlUniqueViolationConstraint(error)
  return (
    constraint === undefined ||
    (OWNER_NAME_UNIQUE_CONSTRAINTS as readonly string[]).includes(constraint)
  )
}

/** 目录自有类型：identity 行就在 ACL_TABLES 里，撞名判定与 CAS 写回都由本文件做。 */
async function ownedIdentityForMutation(
  transaction: PersistenceTx,
  type: AclResourceType,
  resourceId: string,
): Promise<ResourceAclIdentityMutation | undefined> {
  const table = ownedAclTable(transaction, type)
  const current = (
    await transaction
      .select({
        id: table.id,
        name: table.name,
        ownerUserId: table.ownerUserId,
        visibility: table.visibility,
        aclRevision: table.aclRevision,
      })
      .from(table)
      .where(catalogResourcePredicate(type, table.id, eq(table.id, resourceId)))
      .limit(1)
  )[0]
  if (current === undefined) return undefined
  return {
    current,
    ownerNameIsUnique: (OWNER_NAME_UNIQUE_TYPES as ReadonlySet<AclResourceType>).has(type),
    async hasOwnerNameCollision(nextOwnerUserId) {
      const rows = await transaction
        .select({ id: table.id })
        .from(table)
        .where(
          catalogResourcePredicate(
            type,
            table.id,
            and(
              eq(table.ownerUserId, nextOwnerUserId),
              eq(table.name, current.name),
              ne(table.id, resourceId),
            ),
          ),
        )
        .limit(1)
      return rows[0] !== undefined
    },
    async update(input) {
      // identity 行的 CAS：aclRevision 变了就是有人先写了，整个事务回滚。
      const updated = await transaction
        .update(table)
        .set(input)
        .where(and(eq(table.id, resourceId), eq(table.aclRevision, current.aclRevision)))
        .returning({ id: table.id })
      return updated.length === 1
    },
  }
}

/**
 * RFC-667: the write's identity row — a contributed type's owner answers on this transaction (its own table, owner × name
 * index and CAS write); the catalog's own types are read here. An unknown type is refused inside the transaction, as before.
 */
async function catalogIdentityForMutation(
  transaction: PersistenceTx,
  contributions: ResourceAclContributions | null,
  type: AclResourceType,
  resourceId: string,
): Promise<ResourceAclIdentityMutation | undefined> {
  const contribution = aclContributionFor(contributions, type)
  return contribution === undefined
    ? await ownedIdentityForMutation(transaction, type, resourceId)
    : await contribution.loadForMutation(transaction, resourceId)
}

/**
 * RFC-659: the referenced users that are active, read from identity-access on the write's transaction (a helper takes the
 * factory and the handle, as RFC-658's launch checks do, so the transaction callback only passes the factory on).
 */
async function activeReferencedUserIds(
  transaction: PersistenceTx,
  accounts: ResourceCatalogAccountReadsFactory,
  referencedUserIds: readonly string[],
): Promise<readonly string[]> {
  return referencedUserIds.length === 0
    ? []
    : await accounts(transaction).activeUserIds(referencedUserIds)
}

/**
 * RFC-359 W4-D6：非目录自有的类型（development_adapter / employee_*）由 owner 交来的 identity persistence
 * 在同一个目录写事务里读 / 写自己那张表；grants / users 仍归目录。两条路径共用同一份决策与 grants 替换。
 * RFC-667：他域交来的五类走目录路径，identity 行由 owner 在同一个写事务里读 / 撞名 / CAS 写回。
 */
export function createResourceAclMutationPort(
  db: PersistenceDb,
  /** RFC-659: identity-access's account reads (bootstrap binds them), bound to the write's transaction. */
  accounts: ResourceCatalogAccountReadsFactory,
  /** RFC-667: the contributed types' owners (bootstrap assembles them); `null` where none is served (see `aclContributionFor`). */
  contributions: ResourceAclContributions | null,
  lifecycle: ResourceAclMutationLifecycle = {},
  identityPersistence?: ResourceAclIdentityPersistence,
): ResourceCatalogAclMutationPort<AclResourceType> {
  const port: ResourceCatalogAclMutationPort<AclResourceType> = {
    async mutate(request, decide) {
      if (identityPersistence !== undefined && identityPersistence.type !== request.type) {
        throw new Error(
          `ACL identity persistence type ${identityPersistence.type} cannot serve ${request.type}`,
        )
      }
      return runResourceCatalogTransaction(db, async (transaction) => {
        const identity =
          identityPersistence === undefined
            ? await catalogIdentityForMutation(
                transaction,
                contributions,
                request.type,
                request.resourceId,
              )
            : await identityPersistence.loadForMutation(transaction, request.resourceId)
        if (identity === undefined) return undefined
        const current = identity.current

        const { resourceGrants } = tablesOf(transaction)
        const grantRows = await transaction
          .select({ userId: resourceGrants.userId, level: resourceGrants.level })
          .from(resourceGrants)
          .where(
            and(
              eq(resourceGrants.resourceType, request.type),
              eq(resourceGrants.resourceId, request.resourceId),
            ),
          )
        const currentGrants = new Map(
          grantRows.map((grant) => [grant.userId, grant.level] as const),
        )

        const activeIds = await activeReferencedUserIds(
          transaction,
          accounts,
          request.referencedUserIds,
        )
        const candidateOwner = request.candidateOwnerUserId
        const ownerNameCollision =
          typeof candidateOwner === 'string' && identity.ownerNameIsUnique
            ? await identity.hasOwnerNameCollision(candidateOwner)
            : false
        const decision = decide({
          current,
          ownerNameIsUnique: identity.ownerNameIsUnique,
          ownerNameCollision,
          activeUserIds: new Set(activeIds),
          currentGrants,
          actorGrantLevel: currentGrants.get(request.actorUserId) ?? null,
        })

        if (!(await identity.update(decision.update))) {
          throw new ConflictError(
            'acl-revision-conflict',
            'resource ACL changed while saving; reload and retry',
          )
        }

        await transaction
          .delete(resourceGrants)
          .where(
            and(
              eq(resourceGrants.resourceType, request.type),
              eq(resourceGrants.resourceId, request.resourceId),
            ),
          )
        if (decision.grants.size > 0) {
          await transaction.insert(resourceGrants).values(
            [...decision.grants].map(([userId, level]) => ({
              resourceType: request.type,
              resourceId: request.resourceId,
              userId,
              level,
              addedBy: decision.addedBy,
              addedAt: decision.addedAt,
            })),
          )
        }

        await lifecycle.afterWriteInTransaction?.(transaction, {
          type: request.type,
          resourceId: request.resourceId,
          ownerUserId: decision.update.ownerUserId,
          visibility: decision.update.visibility,
          aclRevision: decision.update.aclRevision,
          grantedUserIds: new Set(decision.grants.keys()),
          now: decision.update.updatedAt,
        })
        return decision.result
      })
    },
    isOwnerNameConstraintError: (error) => isOwnerNameConstraintError(db, error),
  }
  return Object.freeze(port)
}
