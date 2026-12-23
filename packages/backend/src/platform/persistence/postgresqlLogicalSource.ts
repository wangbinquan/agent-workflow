import { registryFromContract } from './schema/contract'
import { runtimeHistoryAdmission, type SchemaHistoryRuntime } from './schema/history/runtime'
import { admitPostgresqlHistoryConnection } from './schema/history/admission'
import { projectLogicalSchemaContract } from './schema/logicalContract'
import { postgresqlHistoryConnection } from './schema/history/connection'
import { captureEpochMetadata, type EpochMetadataSnapshot } from './schema/history/metadataSnapshot'
// RFC-349 — bounded, provider-neutral logical reads from a live PostgreSQL
// generation. One reserved REPEATABLE READ / READ ONLY transaction provides a
// cross-table snapshot; a separate pool probe keeps the live generation fence
// observable while a long backup or reverse migration is running.

import { sha256Hex } from '@/platform/contracts/hash'
import {
  decodeLogicalValue,
  encodeLogicalRow,
  type CanonicalLogicalRow,
  type CanonicalLogicalValue,
} from './logicalDatabaseArtifact'
import type { PostgresqlDatabaseRuntime, PostgresqlReservedConnection } from './postgresqlRuntime'
import { POSTGRESQL_APPLICATION_SCHEMA, POSTGRESQL_METADATA_SCHEMA } from './schema/postgresqlPlan'
import type { LogicalSchemaContract, LogicalTableContract } from './schemaContract'

export interface PostgresqlLogicalSourceSnapshot {
  readonly databaseFingerprint: string
  readonly generationId: string
  readonly schemaDigest: string
  readonly totalRows: number
  readonly tableRows: Readonly<Record<string, number>>
}

export interface PostgresqlLogicalSource {
  readonly provider: 'postgresql'
  readonly generationId: string
  preflight(): Promise<PostgresqlLogicalSourceSnapshot>
  assertUnchanged(snapshot: PostgresqlLogicalSourceSnapshot): Promise<void>
  readChunk(
    table: LogicalTableContract,
    afterKey: readonly CanonicalLogicalValue[] | null,
    limit: number,
  ): Promise<readonly CanonicalLogicalRow[]>
  readMetadata?(): Promise<EpochMetadataSnapshot>
  close(): Promise<void>
}

export class PostgresqlLogicalSourceError extends Error {
  constructor(
    public readonly code:
      | 'postgresql-source-schema'
      | 'postgresql-source-generation'
      | 'postgresql-source-read'
      | 'postgresql-source-closed',
    message: string,
  ) {
    super(message)
    this.name = 'PostgresqlLogicalSourceError'
  }
}

const quote = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`
const applicationTable = (table: string): string =>
  `${quote(POSTGRESQL_APPLICATION_SCHEMA)}.${quote(table)}`
const metadataTable = (table: string): string =>
  `${quote(POSTGRESQL_METADATA_SCHEMA)}.${quote(table)}`

function providerValue(value: CanonicalLogicalValue): unknown {
  const decoded = decodeLogicalValue(value)
  return typeof decoded === 'number' && value.type === 'integer' ? BigInt(value.value) : decoded
}

function safeCount(value: unknown, table: string): number {
  let parsed: bigint
  try {
    parsed = BigInt(String(value))
  } catch {
    throw new PostgresqlLogicalSourceError(
      'postgresql-source-read',
      `PostgreSQL source returned an invalid row count for ${table}`,
    )
  }
  if (parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PostgresqlLogicalSourceError(
      'postgresql-source-read',
      `PostgreSQL source row count exceeds the logical artifact limit for ${table}`,
    )
  }
  return Number(parsed)
}

/**
 * RFC-359 W8 双引擎对拍：围栏复核按**值**判定，不按对象引用。
 *
 * 此前这里写的是 `expected !== snapshot`——只有把 `preflight()` 原样回传的那**一个对象**才认。
 * SQLite 侧同名方法一直是按值判定的，而且它**必须**如此：迁移读出跑在 Worker 线程里
 * （`sqliteLogicalSourceWorkerSupervisor.ts`），快照经 postMessage 结构化克隆往返之后早就不是
 * 同一个引用了。两侧要落成一份实现，只有值语义能同时服务两条传输形态；引用判等也没有多守住
 * 任何东西——下面逐字段的比对覆盖了快照的全部内容。
 */
function sameSnapshot(
  left: PostgresqlLogicalSourceSnapshot,
  right: PostgresqlLogicalSourceSnapshot,
): boolean {
  if (
    left.databaseFingerprint !== right.databaseFingerprint ||
    left.generationId !== right.generationId ||
    left.schemaDigest !== right.schemaDigest ||
    left.totalRows !== right.totalRows
  ) {
    return false
  }
  const tables = Object.keys(right.tableRows)
  return (
    Object.keys(left.tableRows).length === tables.length &&
    tables.every((table) => left.tableRows[table] === right.tableRows[table])
  )
}

async function rollback(connection: PostgresqlReservedConnection): Promise<void> {
  try {
    await connection.unsafe('ROLLBACK')
  } catch {
    // Releasing the reserved connection is the final snapshot cleanup.
  }
}

export async function openPostgresqlLogicalSource(input: {
  readonly runtime: PostgresqlDatabaseRuntime
  readonly generationId: string
  readonly contract: LogicalSchemaContract
  /** RFC-549: the binary's schema history (generation check, admission and metadata capture). */
  readonly schemaHistory: SchemaHistoryRuntime
}): Promise<PostgresqlLogicalSource> {
  const health = await input.runtime.readiness()
  const connection = await input.runtime.providerPool().reserve()
  let closed = false
  let snapshot: PostgresqlLogicalSourceSnapshot | undefined
  try {
    await connection.unsafe('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
  } catch (error) {
    connection.release()
    throw error
  }

  const readGeneration = async (
    query: (
      sql: string,
      parameters?: readonly unknown[],
    ) => PromiseLike<readonly Record<string, unknown>[]>,
  ): Promise<void> => {
    const rows = await query(
      `SELECT state, contract_digest FROM ${metadataTable('generations')} WHERE generation_id = $1`,
      [input.generationId],
    )
    if (
      rows.length !== 1 ||
      rows[0]?.state !== 'active' ||
      rows[0]?.contract_digest !== input.schemaHistory.head().contract.contract.digest
    ) {
      throw new PostgresqlLogicalSourceError(
        'postgresql-source-generation',
        'PostgreSQL logical source generation is not the active contract generation',
      )
    }
  }

  const source: PostgresqlLogicalSource = {
    provider: 'postgresql',
    generationId: input.generationId,
    readMetadata: () =>
      captureEpochMetadata(postgresqlHistoryConnection(connection), input.schemaHistory.metaTables),
    async preflight() {
      if (closed) {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-closed',
          'PostgreSQL logical source is closed',
        )
      }
      if (snapshot !== undefined) return snapshot
      const tableRows = await connection.unsafe(
        'SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = $2 ORDER BY table_name',
        [POSTGRESQL_APPLICATION_SCHEMA, 'BASE TABLE'],
      )
      const actual = tableRows.map((row) => String(row.table_name)).sort()
      const expected = input.contract.tables
        .filter((table) => table.disposition !== 'ARCHIVE_THEN_OMIT')
        .map((table) => table.providerTables.postgresql!)
        .sort()
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-schema',
          'PostgreSQL logical source table roster does not match the active contract',
        )
      }
      await connection.unsafe('SET LOCAL search_path TO agent_workflow, public')
      const admitted = await admitPostgresqlHistoryConnection(
        postgresqlHistoryConnection(connection),
        runtimeHistoryAdmission(input.schemaHistory),
      )
      const schema = admitted.contract.contract
      const recorded = projectLogicalSchemaContract(registryFromContract(schema))
      if (recorded.digest !== input.contract.digest) {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-schema',
          'PostgreSQL logical source migration history does not match the contract',
        )
      }
      await readGeneration(connection.unsafe.bind(connection))
      const counts: Record<string, number> = {}
      let totalRows = 0
      for (const table of input.contract.tables.filter(
        (candidate) => candidate.disposition !== 'ARCHIVE_THEN_OMIT',
      )) {
        const rows = await connection.unsafe(
          `SELECT count(*) AS count FROM ${applicationTable(table.providerTables.postgresql!)}`,
        )
        const count = safeCount(rows[0]?.count, table.id)
        counts[table.id] = count
        totalRows += count
        if (!Number.isSafeInteger(totalRows)) {
          throw new PostgresqlLogicalSourceError(
            'postgresql-source-read',
            'PostgreSQL logical source total row count exceeds the artifact limit',
          )
        }
      }
      const stable = JSON.stringify({
        databaseFingerprint: health.databaseFingerprint,
        generationId: input.generationId,
        schemaDigest: input.contract.digest,
        tableRows: counts,
      })
      snapshot = Object.freeze({
        databaseFingerprint: `pg:${sha256Hex(stable).slice(0, 24)}`,
        generationId: input.generationId,
        schemaDigest: input.contract.digest,
        totalRows,
        tableRows: Object.freeze(counts),
      })
      return snapshot
    },

    async assertUnchanged(expected) {
      if (closed) {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-closed',
          'PostgreSQL logical source is closed',
        )
      }
      if (
        snapshot === undefined ||
        !sameSnapshot(expected, snapshot) ||
        expected.generationId !== input.generationId ||
        expected.schemaDigest !== input.contract.digest
      ) {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-generation',
          'PostgreSQL logical source snapshot differs from the preflight snapshot',
        )
      }
      await readGeneration(input.runtime.providerPool().unsafe.bind(input.runtime.providerPool()))
    },

    async readChunk(table, afterKey, limit) {
      if (closed) {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-closed',
          'PostgreSQL logical source is closed',
        )
      }
      if (
        table.disposition === 'ARCHIVE_THEN_OMIT' ||
        table.providerTables.postgresql === undefined
      ) {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-schema',
          `PostgreSQL active source does not contain archive-only table ${table.id}`,
        )
      }
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-read',
          'PostgreSQL logical chunk limit must be between 1 and 10000',
        )
      }
      if (afterKey !== null && afterKey.length !== table.migrationKey.length) {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-read',
          `PostgreSQL logical cursor shape does not match ${table.id}`,
        )
      }
      const parameters = afterKey?.map(providerValue) ?? []
      const where =
        afterKey === null
          ? ''
          : ` WHERE (${table.migrationKey.map(quote).join(', ')}) > (${afterKey
              .map((_, index) => `$${index + 1}`)
              .join(', ')})`
      parameters.push(limit)
      let rows: readonly Record<string, unknown>[]
      try {
        rows = await connection.unsafe(
          `SELECT ${table.columns.map((column) => quote(column.name)).join(', ')} FROM ${applicationTable(
            table.providerTables.postgresql,
          )}${where} ORDER BY ${table.migrationKey.map(quote).join(', ')} LIMIT $${parameters.length}`,
          parameters,
        )
      } catch {
        throw new PostgresqlLogicalSourceError(
          'postgresql-source-read',
          `PostgreSQL logical read failed for ${table.id}`,
        )
      }
      return rows.map((row) => encodeLogicalRow(table, row))
    },

    async close() {
      if (closed) return
      closed = true
      try {
        await rollback(connection)
      } finally {
        connection.release()
      }
    },
  }
  return Object.freeze(source)
}
