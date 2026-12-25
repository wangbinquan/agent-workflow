// RFC-739: the target of a hosted job. The platform gives the job an empty database and the job keeps its journal in it, so
// that one table is not what "occupied" means; and the next target, after a conversion wrote into this one, is the platform's
// to name.
import type {
  ConversionTargetConnection,
  EpochTargetLocation,
  TargetPreflight,
} from '@/platform/persistence/migration/run/types'
import { compileMetaTables } from '@/platform/persistence/schema/history/meta'
import type { EpochSwitchDependencies } from '../../application/epochSwitch/session'
import type { TargetGenerationPort } from '../../application/ports/epochSwitch'
import { EpochSwitchError } from '../../domain/epochSwitch/model'
import { environmentProfile } from '../../domain/epochSwitch/supportMatrix'
import { phaseIndex } from '../../domain/epochSwitch/transitions'
import {
  createMetaEpochSwitchJournal,
  type HostedEpochArtifacts,
  type HostedEpochSwitchJournal,
} from '../epochSwitch/metaJournal'
import { HOSTED_TARGET_PROFILE, type HostedJobDatabases } from '../epochSwitch/switchDatabases'
import { EPOCH2_META_TABLES } from '../persistence/migrationMetaTables'

type Environment = Readonly<Record<string, string | undefined>>

const usable = (checked: TargetPreflight): boolean =>
  checked.empty && checked.canCreate && checked.blocks.length === 0

/** The job's own target counts as empty while it holds nothing but the journal of this operation. */
export function createOwnTargetJudge(input: {
  readonly connection: Pick<ConversionTargetConnection, 'execute'>
  readonly operationId: string
}): (profileRef: string, checked: TargetPreflight) => Promise<TargetPreflight> {
  const { connection, operationId } = input
  return async (profileRef, checked) => {
    if (profileRef !== HOSTED_TARGET_PROFILE) return checked
    const tables = await connection.execute(
      "SELECT n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind IN ('r','p','v','m','S','f')",
    )
    if (
      tables.length !== 1 ||
      tables[0]?.schema !== 'agent_workflow_meta' ||
      tables[0]?.name !== 'migration_operations'
    )
      return checked
    const rows = await connection.execute(
      'SELECT operation_id FROM agent_workflow_meta.migration_operations',
    )
    if (!rows.every((row) => row.operation_id === operationId)) return checked
    return {
      ...checked,
      empty: true,
      blocks: checked.blocks.filter((block) => block.code !== 'postgresql-target-not-empty'),
    }
  }
}

/** The journal of a hosted job is a table in its target. The first job of an operation creates it, in an empty database. */
export async function openHostedJournal(input: {
  readonly databases: HostedJobDatabases
  readonly artifacts: HostedEpochArtifacts
  readonly scratchRoot: string
  readonly checkOwnTarget: () => Promise<TargetPreflight>
}): Promise<HostedEpochSwitchJournal> {
  const { connection } = input.databases
  const existing = await connection.execute(
    "SELECT to_regclass('agent_workflow_meta.migration_operations') AS name",
  )
  if (!existing[0]?.name) {
    if (!usable(await input.checkOwnTarget()))
      throw new EpochSwitchError('v3-hosted-target-not-empty-or-incompatible', {
        category: 'target-not-empty',
      })
    for (const sql of compileMetaTables(
      'postgresql',
      EPOCH2_META_TABLES.filter((table) => table.name === 'migration_operations'),
    ))
      await connection.execute(sql)
  }
  return createMetaEpochSwitchJournal({
    connection,
    artifacts: input.artifacts,
    scratchRoot: input.scratchRoot,
    async acquireOperationLock(operationId) {
      const lock = await input.databases.lockOperation(operationId)
      if (!lock)
        throw new EpochSwitchError('v3-operation-locked', {
          category: 'owner-conflict',
          retryable: true,
        })
      return lock
    },
  })
}

/** Where a new run of the operation writes: the database the platform names, or the same one while nothing was written. */
export function createNextHostedTarget(input: {
  readonly env: Environment
  readonly target: Pick<TargetGenerationPort, 'preflight'>
}): NonNullable<EpochSwitchDependencies['nextTargetLocation']> {
  return async (current) => {
    const name = input.env.CS_DATABASE_MIGRATION_NEXT_TARGET_URL_ENV
    if (!name && phaseIndex(current.payload.phase) >= phaseIndex('converting'))
      throw new EpochSwitchError('v3-new-run-target-required', { category: 'target-not-empty' })
    const location: EpochTargetLocation = name
      ? { kind: 'postgresql-target', profileRef: environmentProfile(name) }
      : current.payload.target.location!
    const checked = await input.target.preflight({
      provider: 'postgresql',
      location,
      sourceFingerprint: null,
    })
    if (!usable(checked))
      throw new EpochSwitchError('v3-new-run-target-not-empty', { category: 'target-not-empty' })
    return location
  }
}
