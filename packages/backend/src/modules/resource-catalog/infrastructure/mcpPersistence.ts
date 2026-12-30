import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { McpSchema, mcpOperationConfigHashWith, NUL, type Mcp } from '@agent-workflow/shared'
import { and, eq, isNull } from 'drizzle-orm'
import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import { ValidationError } from '@/platform/errors/domainErrors'
import { sha256Hex } from '@/platform/contracts/hash'
import type { McpCreateRecord, McpProjection } from '../application/mcps/ports'
import type { McpCatalogResource } from '../public/types'

export interface McpPersistenceRow {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly ownerUserId: string | null
  readonly visibility: 'public' | 'private'
  readonly aclRevision: number
  readonly type: string
  readonly config: string
  readonly enabled: boolean
  readonly schemaVersion: number
  readonly createdAt: number
  readonly updatedAt: number
}

export function mcpFromPersistenceRow(row: McpPersistenceRow): Mcp {
  let config: unknown
  try {
    config = JSON.parse(row.config)
  } catch {
    config = {}
  }
  const parsed = McpSchema.safeParse({ ...row, config })
  if (!parsed.success) {
    throw new ValidationError(
      'mcp-row-corrupt',
      `mcp row '${row.name}' (id=${row.id}) failed schema validation`,
      { issues: parsed.error.issues },
    )
  }
  return parsed.data
}

export function mcpConfigHash(mcp: Mcp): string {
  return mcpOperationConfigHashWith(mcp, sha256Hex)
}

export function mcpCatalogResource(mcp: Mcp): McpCatalogResource {
  return Object.freeze({ ...mcp, operationConfigHash: mcpConfigHash(mcp) })
}

export const mcpProjection: McpProjection = Object.freeze({
  configHashOf: mcpConfigHash,
  resourceOf: mcpCatalogResource,
})

export type McpInsertRecord = Omit<McpCreateRecord, 'ownerUserId'> & {
  readonly ownerUserId: string | null
}

/** The caller retains its explicit schema version or database-default mechanism. */
export function createMcpInsertValues(record: McpInsertRecord) {
  return {
    id: record.id,
    name: record.input.name,
    description: record.input.description,
    type: record.input.type,
    config: JSON.stringify(record.input.config),
    enabled: record.input.enabled,
    ownerUserId: record.ownerUserId,
    visibility: record.visibility,
    aclRevision: record.aclRevision,
    createdAt: record.now,
    updatedAt: record.now,
  } satisfies Omit<PersistenceTables['mcps']['$inferInsert'], 'schemaVersion'>
}

export async function insertMcpRowInTx(
  tx: PersistenceTx,
  record: McpInsertRecord,
): Promise<McpPersistenceRow[]> {
  const { mcps } = tablesOf(tx)
  return await tx
    .insert(mcps)
    .values({
      ...createMcpInsertValues(record),
      schemaVersion: 1,
    })
    .returning()
}

function fullMcpRowWhere(db: object, row: PersistenceTables['mcps']['$inferSelect']) {
  const { mcps } = tablesOf(db)
  return and(
    eq(mcps.id, row.id),
    eq(mcps.name, row.name),
    // RFC-746 D: a text stored before this release can hold a NUL and a parameter cannot, so such a row would never
    // match itself again; the clock and the revisions below still tell whether somebody changed it.
    row.description.includes(NUL) ? undefined : eq(mcps.description, row.description),
    eq(mcps.type, row.type),
    eq(mcps.config, row.config),
    eq(mcps.enabled, row.enabled),
    row.ownerUserId === null ? isNull(mcps.ownerUserId) : eq(mcps.ownerUserId, row.ownerUserId),
    eq(mcps.visibility, row.visibility),
    eq(mcps.aclRevision, row.aclRevision),
    eq(mcps.schemaVersion, row.schemaVersion),
    eq(mcps.createdAt, row.createdAt),
    eq(mcps.updatedAt, row.updatedAt),
  )
}

/** Writes only while the row is still exactly the one the caller read. */
export async function updateMcpRowInTx(
  tx: PersistenceTx,
  captured: PersistenceTables['mcps']['$inferSelect'],
  set: Partial<PersistenceTables['mcps']['$inferInsert']>,
): Promise<McpPersistenceRow[]> {
  const { mcps } = tablesOf(tx)
  return await tx.update(mcps).set(set).where(fullMcpRowWhere(tx, captured)).returning()
}
