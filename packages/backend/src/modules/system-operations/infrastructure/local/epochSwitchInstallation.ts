// RFC-739: what an installation on this machine answers when a switch asks about it — where its data lies, what an earlier
// provider move left behind, which operation made a backup, and under which name this program is recorded.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseConfig } from '@agent-workflow/shared'
import { appVersion } from '@/platform/execution/version'
import { parseDatabaseGenerationText } from '@/platform/persistence/generationValidation'
import type { DatabaseProvisioningReceipt } from '@/platform/persistence/migration/databaseProvisioning'
import type {
  ContentRootSpec,
  EpochSourceLocation,
  EpochSwitchArtifactPort,
  SourceArchiveInput,
} from '@/platform/persistence/migration/run/types'
import type { EpochSwitchDependencies } from '../../application/epochSwitch/session'
import type {
  EpochSwitchJournalPort,
  EpochTargetProvisioningPort,
} from '../../application/ports/epochSwitch'
import { verifyDatabaseMigrationManifest } from '../../domain/databaseMigration'
import { EpochSwitchError, type EpochSwitchJournal } from '../../domain/epochSwitch/model'
import { createServerUpgradeProvisioning } from '../epochSwitch/autoUpgradeProvisioning'
import { epochSourceArchiveInput } from '../epochSwitch/sourceArchive'
import type { TargetEvidenceReader } from '../epochSwitch/targetEvidence'

type Environment = Readonly<Record<string, string | undefined>>

type ConfiguredDatabases = {
  readonly [Engine in DatabaseConfig['provider']]: Extract<DatabaseConfig, { provider: Engine }>
}

/** Where the data of an installation lies, for every engine it can be configured with. */
const CONFIGURED_SOURCE: {
  readonly [Engine in keyof ConfiguredDatabases]: (
    appHome: string,
    database: ConfiguredDatabases[Engine],
  ) => EpochSourceLocation
} = {
  // A database on a server is named by the variable that holds its address.
  postgresql: (_appHome, database) => ({
    kind: 'postgresql-database',
    profileRef: `env:${database.urlEnv}`,
  }),
  sqlite: (appHome) => ({
    kind: 'sqlite-file',
    path: join(appHome, 'db.sqlite'),
    pointerPath: join(appHome, 'database-generation.json'),
  }),
}

/** The database the installation is configured with: a server's, or the file in its home. */
export function installationSource<Engine extends keyof ConfiguredDatabases>(
  appHome: string,
  database: ConfiguredDatabases[Engine] & { readonly provider: Engine },
): EpochSourceLocation {
  const engine: Engine = database.provider
  return CONFIGURED_SOURCE[engine](appHome, database)
}

/**
 * RFC-398 §3: the databases an automatic upgrade is given. A server's are provisioned beforehand; a file needs none, for
 * activation creates its own. The session allocates with it, `db migration status` lists what earlier sessions left.
 */
export function createUpgradeProvisioning(input: {
  readonly appHome: string
  readonly env: Environment
  readonly database: DatabaseConfig
  /** Hears of every database given out; null for whoever only lists them. */
  readonly recordProvisioned: ((receipt: DatabaseProvisioningReceipt) => Promise<void>) | null
}): EpochTargetProvisioningPort | undefined {
  const { appHome, env, database, recordProvisioned } = input
  const source = installationSource(appHome, database)
  switch (source.kind) {
    case 'postgresql-database':
      return createServerUpgradeProvisioning({
        appHome,
        env,
        config: database,
        sourceProfileRef: source.profileRef,
        ...(recordProvisioned === null ? {} : { recordProvisioned }),
      })
    case 'sqlite-file':
    case 'backup':
      return undefined
  }
}

/**
 * RFC-349's archive of an installation that was moved to PostgreSQL. The current pointer becomes epoch 2 at activation, so
 * a replay must keep resolving it from the pointer the journal recorded.
 */
function retainedArchive(input: {
  readonly appHome: string
  readonly operation: EpochSwitchJournal
  readonly automatic: boolean
}): Extract<SourceArchiveInput, { kind: 'retained-epoch1-archive' }> | null {
  const bytes = input.operation.payload.source.pointer.bytesBase64
  const pointer =
    bytes === null
      ? null
      : parseDatabaseGenerationText(
          Buffer.from(bytes, 'base64').toString('utf8'),
          'epoch-switch source pointer',
        )
  if (pointer?.payload.version !== 1 || !pointer.payload.operationId) return null
  const path = join(input.appHome, 'database-migrations', pointer.payload.operationId)
  const migration = verifyDatabaseMigrationManifest(
    JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')),
  )
  const digest = migration.payload.legacyArchiveDigest
  if (digest) return { kind: 'retained-epoch1-archive', path, digest }
  if (!input.automatic) throw new EpochSwitchError('v3-postgresql-archive-required')
  return null
}

/**
 * The archive a PostgreSQL source of this installation is converted with. RFC-398 §3.7: an automatic session takes a source
 * without a recorded archive for one that was born on PostgreSQL; an operator has to say so.
 */
export function createInstallationArchive(input: {
  readonly appHome: string
  readonly env: Environment
  readonly automatic: boolean
}): NonNullable<EpochSwitchDependencies['postgresqlArchive']> {
  const { appHome, env, automatic } = input
  const bornOnPostgresql = automatic || env.AGENT_WORKFLOW_SOURCE_BORN_ON_POSTGRESQL === '1'
  return async (source, operation) =>
    epochSourceArchiveInput(source, {
      retained: retainedArchive({ appHome, automatic, operation }),
      bornOnPostgresql,
    })
}

/** A backup's files lie with the operation that made it, whichever operation asks for them. */
export function createBackupArtifactLookup(
  journal: EpochSwitchJournalPort,
): (receipt: { readonly id: string }) => Promise<EpochSwitchArtifactPort> {
  return async (receipt) => {
    const operation = (await journal.list()).find(
      ({ payload }) =>
        payload.backup?.id === receipt.id ||
        payload.artifacts?.some((ref) => ref.name.startsWith(`switch-backups/${receipt.id}/`)),
    )
    if (!operation) throw new EpochSwitchError('v3-backup-operation-missing')
    return journal.artifacts!(operation.payload.operationId)
  }
}

/** The state recorded in the target of the operation that made a generation; null when none is known to have made it. */
export function createGenerationState(input: {
  readonly journal: EpochSwitchJournalPort
  readonly targetEvidence: TargetEvidenceReader
}): (generationId: string) => Promise<'prepared' | 'active' | 'retired' | null> {
  return async (generationId) => {
    const operation = (await input.journal.list()).find(
      ({ payload }) => payload.target.generationId === generationId,
    )
    const location = operation?.payload.target.location
    if (!location) return null
    return (await input.targetEvidence(generationId, location))?.state ?? null
  }
}

/** The files of an installation lie in its home, those of the runs among them; none of them is an object of a platform. */
export function installationContentRoot(appHome: string): ContentRootSpec {
  return { kind: 'app-home', root: appHome, runsSupplied: true, objects: 'none' }
}

/** The name under which a run records the program that made it: a build's own, or what is known of an unnamed one. */
export function switchCandidate(env: Environment, automatic: boolean): string {
  if (env.AGENT_WORKFLOW_BUILD !== undefined) return env.AGENT_WORKFLOW_BUILD
  return automatic ? (env.AGENT_WORKFLOW_VERSION ?? appVersion()) : 'rfc395-epoch2-candidate'
}
