import { registryFromContract } from '../contract'
import type { LogicalSchemaContract } from '../../schemaContract'
import type { PostgresqlSchemaPlan } from '../postgresqlPlan'
import type {
  PostgresqlMigrationHistory,
  PostgresqlMigrationVersion,
} from '../../postgresqlMigrationSequence'
import type { SchemaHistoryRuntime } from './runtime'
import type { HistoryVersion } from './types'
import { projectLogicalSchemaContract } from '../logicalContract'
const historyVersions = (binding: SchemaHistoryRuntime) => binding.history?.() ?? [binding.head()]

/** What the row bridge folds: one recorded version as its logical contract, its head and its reviewed edge. */
export function logicalMigrationVersion(version: HistoryVersion): PostgresqlMigrationVersion {
  const schema = version.contract.contract
  const contract = projectLogicalSchemaContract(registryFromContract(schema))
  const plan: PostgresqlSchemaPlan = {
    version: 1,
    baselineId: '0000_rfc395_epoch2',
    schemaEpoch: 2,
    contractDigest: contract.digest,
    activeTableCount: schema.tables.length,
    archiveOnlyTableCount: 0,
    statements: version.postgresql.head.map((statement) => ({
      ...statement,
      kind: statement.kind as PostgresqlSchemaPlan['statements'][number]['kind'],
    })),
    digest: version.postgresql.digest,
  }
  return {
    contract,
    plan,
    // RFC-401: the row bridge folds these reviewed edges (`postgresqlMigrationSequence.ts`).
    schemaEdge: version.contract.edge,
  }
}
export async function loadPostgresqlMigrationHistory(input: {
  headContract: LogicalSchemaContract
  plan?: PostgresqlSchemaPlan
  migrationsFolder?: string
  /** RFC-549: the binary's schema history, handed in by the caller. */
  schemaHistory: SchemaHistoryRuntime
}): Promise<PostgresqlMigrationHistory> {
  const versions = historyVersions(input.schemaHistory).map(logicalMigrationVersion)
  const head = versions.at(-1)!
  if (head.contract.digest !== input.headContract.digest)
    throw new Error('live-logical-history-contract-mismatch')
  return { head, versions }
}

export async function recordedLiveLogicalContract(
  digest: string,
  current: LogicalSchemaContract,
  schemaHistory: SchemaHistoryRuntime,
): Promise<LogicalSchemaContract | null> {
  if (digest === current.digest) return current
  const lineage = await loadPostgresqlMigrationHistory({ headContract: current, schemaHistory })
  return lineage.versions.find((version) => version.contract.digest === digest)?.contract ?? null
}

/** The schema version a recorded contract belongs to; null for one that is not of this history. */
export async function recordedLiveSchemaVersion(
  digest: string,
  current: LogicalSchemaContract,
  schemaHistory: SchemaHistoryRuntime,
): Promise<number | null> {
  const { versions } = await loadPostgresqlMigrationHistory({
    headContract: current,
    schemaHistory,
  })
  const index = versions.findIndex((version) => version.contract.digest === digest)
  return historyVersions(schemaHistory)[index]?.contract.version ?? null
}
