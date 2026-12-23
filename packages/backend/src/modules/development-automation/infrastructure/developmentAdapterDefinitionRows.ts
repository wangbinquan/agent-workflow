// RFC-680 (RFC-294 S17 batch 13): the development adapter definitions and their published revisions, as integration's
// adapter configuration, resource ACL path, runners and tool connection catalog read and write them.
//
// Development automation owns `development_adapter_definitions` and `development_adapter_definition_revisions`; the
// statements below moved here verbatim from `integration/infrastructure/developmentAdapterStore.ts` (RFC-310 T16,
// RFC-359 W4-D6). The identity row carries the ACL columns and the mutable draft; revision rows are immutable (primary
// key `(adapter_id, revision)`). `publish` inserts the revision row and advances `published_revision` in one transaction
// of the unified primitive (no half-published state). The name sits on the owner + name unique index; a collision is
// classified through the capability matrix and becomes a typed 409 (RFC-223). The ACL identity binds the catalog write
// transaction Resource Catalog hands over and answers for this table only.
//
// Structural: integration's `DevelopmentAdapterStore` is not imported — bootstrap hands this factory to integration's
// `DevelopmentAdapterDefinitionsFactory` port and the compiler checks the shape there. What an adapter's content means
// (contract, author and purpose rules, revision numbers and digests, authorization) stays with integration.

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { and, asc, eq, ne } from 'drizzle-orm'
import { ulid } from 'ulid'

import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import { postgresqlUniqueViolationConstraint } from '@/platform/persistence/capabilities'
import { ConflictError } from '@/platform/errors/domainErrors'

type DefinitionRow = PersistenceTables['developmentAdapterDefinitions']['$inferSelect']
type Purpose = DefinitionRow['purpose']

/** The identity projection (the columns the ACL rules and the configuration read). */
interface DefinitionIdentityRow {
  readonly id: string
  readonly name: string
  readonly purpose: Purpose
  readonly draftJson: string
  readonly publishedRevision: number | null
  readonly ownerUserId: string | null
  readonly visibility: 'private' | 'public'
  readonly createdAt: number
  readonly updatedAt: number
  readonly archivedAt: number | null
}

/** The ACL write's view of one row: collision probe and CAS write-back on the caller's transaction. */
interface DefinitionAclMutation {
  readonly current: {
    readonly id: string
    readonly name: string
    readonly ownerUserId: string | null
    readonly visibility: 'private' | 'public'
    readonly aclRevision: number
  }
  readonly ownerNameIsUnique: boolean
  hasOwnerNameCollision(nextOwnerUserId: string): Promise<boolean>
  update(input: {
    readonly ownerUserId: string | null
    readonly visibility: 'private' | 'public'
    readonly aclRevision: number
    readonly updatedAt: number
  }): Promise<boolean>
}

interface DefinitionAclIdentity {
  readonly type: 'development_adapter'
  getRevision(resourceId: string): Promise<number>
  loadForMutation(
    transaction: PersistenceTx,
    resourceId: string,
  ): Promise<DefinitionAclMutation | undefined>
}

const OWNER_NAME_CONSTRAINT = 'development_adapter_definitions_owner_name_unique'

function toIdentityRow(row: DefinitionRow): DefinitionIdentityRow {
  return {
    id: row.id,
    name: row.name,
    purpose: row.purpose,
    draftJson: row.draftJson,
    publishedRevision: row.publishedRevision,
    ownerUserId: row.ownerUserId,
    visibility: row.visibility,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    archivedAt: row.archivedAt,
  }
}

/** owner + name 撞库：先经能力矩阵判是不是唯一冲突，再核约束名（PG 带约束名，SQLite 只有一句 message）。 */
function isDevelopmentAdapterOwnerNameConstraintError(db: PersistenceDb, error: unknown): boolean {
  if (engineOf(db).classifyError(error) !== 'unique-violation') return false
  const constraint = postgresqlUniqueViolationConstraint(error)
  return constraint === undefined || constraint === OWNER_NAME_CONSTRAINT
}

function createDevelopmentAdapterAclIdentity(db: PersistenceDb): DefinitionAclIdentity {
  const identity: DefinitionAclIdentity = {
    type: 'development_adapter',
    async getRevision(resourceId) {
      const { developmentAdapterDefinitions } = tablesOf(db)
      const rows = await db
        .select({ aclRevision: developmentAdapterDefinitions.aclRevision })
        .from(developmentAdapterDefinitions)
        .where(eq(developmentAdapterDefinitions.id, resourceId))
        .limit(1)
      return rows[0]?.aclRevision ?? 0
    },
    async loadForMutation(
      transaction: PersistenceTx,
      resourceId: string,
    ): Promise<DefinitionAclMutation | undefined> {
      const { developmentAdapterDefinitions } = tablesOf(transaction)
      const row = (
        await transaction
          .select({
            id: developmentAdapterDefinitions.id,
            name: developmentAdapterDefinitions.name,
            ownerUserId: developmentAdapterDefinitions.ownerUserId,
            visibility: developmentAdapterDefinitions.visibility,
            aclRevision: developmentAdapterDefinitions.aclRevision,
          })
          .from(developmentAdapterDefinitions)
          .where(eq(developmentAdapterDefinitions.id, resourceId))
          .limit(1)
      )[0]
      if (row === undefined) return undefined
      const mutation: DefinitionAclMutation = {
        current: row,
        ownerNameIsUnique: true,
        async hasOwnerNameCollision(nextOwnerUserId) {
          const rows = await transaction
            .select({ id: developmentAdapterDefinitions.id })
            .from(developmentAdapterDefinitions)
            .where(
              and(
                eq(developmentAdapterDefinitions.ownerUserId, nextOwnerUserId),
                eq(developmentAdapterDefinitions.name, row.name),
                ne(developmentAdapterDefinitions.id, resourceId),
              ),
            )
            .limit(1)
          return rows[0] !== undefined
        },
        async update(input) {
          const updated = await transaction
            .update(developmentAdapterDefinitions)
            .set({
              ownerUserId: input.ownerUserId,
              visibility: input.visibility,
              aclRevision: input.aclRevision,
              updatedAt: input.updatedAt,
            })
            .where(
              and(
                eq(developmentAdapterDefinitions.id, resourceId),
                eq(developmentAdapterDefinitions.aclRevision, row.aclRevision),
              ),
            )
            .returning({ id: developmentAdapterDefinitions.id })
          return updated.length === 1
        },
      }
      return mutation
    },
  }
  return Object.freeze(identity)
}

export function createDevelopmentAdapterDefinitionRows(db: PersistenceDb) {
  const session = databaseSessionFor(db)
  return {
    resourceAclIdentity: createDevelopmentAdapterAclIdentity(db),

    async create(input: {
      readonly name: string
      readonly purpose: Purpose
      readonly draftJson: string
      readonly ownerUserId: string | null
      readonly now: number
    }): Promise<DefinitionIdentityRow> {
      const id = ulid()
      try {
        const { developmentAdapterDefinitions } = tablesOf(db)
        const rows = await db
          .insert(developmentAdapterDefinitions)
          .values({
            id,
            name: input.name,
            purpose: input.purpose,
            draftJson: input.draftJson,
            publishedRevision: null,
            ownerUserId: input.ownerUserId,
            visibility: 'private',
            aclRevision: 0,
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
          })
          .returning()
        const row = rows[0]
        if (row === undefined) throw new Error('insert visibility failure')
        return toIdentityRow(row)
      } catch (error) {
        if (isDevelopmentAdapterOwnerNameConstraintError(db, error)) {
          throw new ConflictError(
            'development-adapter-name-taken',
            `an adapter named '${input.name}' already exists for this owner`,
          )
        }
        throw error
      }
    },

    async getById(id: string): Promise<DefinitionIdentityRow | null> {
      const { developmentAdapterDefinitions } = tablesOf(db)
      const rows = await db
        .select()
        .from(developmentAdapterDefinitions)
        .where(eq(developmentAdapterDefinitions.id, id))
        .limit(1)
      const row = rows[0]
      return row === undefined ? null : toIdentityRow(row)
    },
    async list(): Promise<DefinitionIdentityRow[]> {
      const { developmentAdapterDefinitions } = tablesOf(db)
      const rows = await db
        .select()
        .from(developmentAdapterDefinitions)
        .orderBy(
          asc(developmentAdapterDefinitions.createdAt),
          asc(developmentAdapterDefinitions.id),
        )
      return rows.map(toIdentityRow)
    },

    async updateDraft(input: {
      readonly id: string
      readonly draftJson: string
      readonly name?: string
      readonly now: number
    }): Promise<void> {
      try {
        const { developmentAdapterDefinitions } = tablesOf(db)
        await db
          .update(developmentAdapterDefinitions)
          .set({
            ...(input.name === undefined ? {} : { name: input.name }),
            draftJson: input.draftJson,
            updatedAt: input.now,
          })
          .where(eq(developmentAdapterDefinitions.id, input.id))
      } catch (error) {
        if (isDevelopmentAdapterOwnerNameConstraintError(db, error)) {
          throw new ConflictError(
            'development-adapter-name-taken',
            `an adapter named '${input.name ?? ''}' already exists for this owner`,
          )
        }
        throw error
      }
    },

    async publish(input: {
      readonly id: string
      readonly revision: number
      readonly contentJson: string
      readonly contentDigest: string
      readonly publishedBy: string | null
      readonly now: number
    }): Promise<void> {
      await session.transaction(async (tx) => {
        const { developmentAdapterDefinitionRevisions, developmentAdapterDefinitions } =
          tablesOf(tx)
        await insertOne(tx, developmentAdapterDefinitionRevisions, {
          adapterId: input.id,
          revision: input.revision,
          contentJson: input.contentJson,
          contentDigest: input.contentDigest,
          publishedAt: input.now,
          publishedBy: input.publishedBy,
        })
        await tx
          .update(developmentAdapterDefinitions)
          .set({ publishedRevision: input.revision, updatedAt: input.now })
          .where(eq(developmentAdapterDefinitions.id, input.id))
      })
    },

    async archive(input: { readonly id: string; readonly now: number }): Promise<void> {
      const { developmentAdapterDefinitions } = tablesOf(db)
      await db
        .update(developmentAdapterDefinitions)
        .set({ archivedAt: input.now, updatedAt: input.now })
        .where(eq(developmentAdapterDefinitions.id, input.id))
    },

    async getRevision(
      id: string,
      revision: number,
    ): Promise<{ readonly contentJson: string; readonly contentDigest: string } | null> {
      const { developmentAdapterDefinitionRevisions } = tablesOf(db)
      const rows = await db
        .select({
          contentJson: developmentAdapterDefinitionRevisions.contentJson,
          contentDigest: developmentAdapterDefinitionRevisions.contentDigest,
        })
        .from(developmentAdapterDefinitionRevisions)
        .where(
          and(
            eq(developmentAdapterDefinitionRevisions.adapterId, id),
            eq(developmentAdapterDefinitionRevisions.revision, revision),
          ),
        )
        .limit(1)
      return rows[0] ?? null
    },
  }
}
