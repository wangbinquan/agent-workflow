// RFC-739: the PostgreSQL databases a switch works with. Whatever needs one opens it here and closes it when done; whether
// that closes a pool is this file's answer, so a user of a database never asks which deployment it runs in.
import type { DatabaseConfig } from '@agent-workflow/shared'
import { closeOnFailure } from '@/platform/contracts/closing'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { postgresqlRuntimeFor } from '@/platform/persistence/migration/freeze/postgresqlDatabases'
import { openConversionTarget } from '@/platform/persistence/migration/target/connection'
import type {
  ConversionTargetConnection,
  EpochSourceLocation,
} from '@/platform/persistence/migration/run/types'

export interface SwitchDatabase {
  readonly runtime: PostgresqlDatabaseRuntime
  /** Which database this is: neither a target nor a scratch database may be the source. */
  fingerprint(): Promise<string>
  /** Ends this use. A pool that only this use opened is closed; one a whole job shares stays open. */
  close(): Promise<void>
}

export interface SwitchDatabases {
  /** The database the source lives in; null when it lives in none, or the job was given no address for it. */
  source(location: EpochSourceLocation): SwitchDatabase | null
  /** A target or a scratch database, by its profile reference. */
  open(profileRef: string): SwitchDatabase
}

type Environment = Readonly<Record<string, string | undefined>>
/** A server that a test plays instead of a real one. */
export interface SwitchDatabaseTestSeams {
  readonly poolFactory: Parameters<typeof postgresqlRuntimeFor>[0]['poolFactory']
}

const identify = async (runtime: PostgresqlDatabaseRuntime) =>
  (await runtime.readiness()).databaseFingerprint

/** A pool that only this use opened. */
const ownPool = (runtime: PostgresqlDatabaseRuntime): SwitchDatabase => ({
  runtime,
  fingerprint: () => identify(runtime),
  close: async () => await runtime.close(),
})

/** A pool the whole job shares: the job closes it at its end. */
const sharedPool = (
  runtime: PostgresqlDatabaseRuntime,
  fingerprint: () => Promise<string>,
): SwitchDatabase => ({ runtime, fingerprint, close: async () => undefined })

/** For a platform function that closes the runtime it is given: closing it ends this use, nothing more. */
export function handedOver(database: SwitchDatabase): PostgresqlDatabaseRuntime {
  return { ...database.runtime, close: () => database.close() }
}

/** An installation on this machine: each use has a pool of its own, made of the configured database settings. */
export function createInstallationDatabases(input: {
  readonly config: DatabaseConfig
  readonly env: Environment
  readonly testSeams?: SwitchDatabaseTestSeams
}): SwitchDatabases {
  const open = (profileRef: string) =>
    ownPool(
      postgresqlRuntimeFor({
        profileRef,
        base: input.config,
        generationId: 'dbg_epoch2_offline',
        env: input.env,
        poolFactory: input.testSeams?.poolFactory,
      }),
    )
  return {
    source(location) {
      switch (location.kind) {
        case 'postgresql-database':
          return open(location.profileRef)
        case 'sqlite-file':
        case 'backup':
          return null
      }
    },
    open,
  }
}

/** The names a hosted journal gives the job's two databases, and the variables that hold their addresses. */
export const HOSTED_SOURCE_PROFILE = 'crewstation:source'
export const HOSTED_TARGET_PROFILE = 'crewstation:target'
const HOSTED_ADDRESSES: Readonly<Record<string, string>> = {
  [HOSTED_SOURCE_PROFILE]: 'env:CS_DATABASE_MIGRATION_SOURCE_URL',
  [HOSTED_TARGET_PROFILE]: 'env:CS_DATABASE_MIGRATION_TARGET_URL',
}

export interface HostedJobDatabases extends SwitchDatabases {
  /** The connection the job keeps to its own target: its journal is a table there. */
  readonly connection: ConversionTargetConnection
  /** One job at a time per operation, decided by the target database; null when another one holds it. */
  lockOperation: PostgresqlDatabaseRuntime['acquireMigrationAdvisoryLock']
  close(): Promise<void>
}

/** A hosted job: its source and its target have one pool each for the whole job, and the source is identified at its start. */
export async function openHostedJobDatabases(input: {
  readonly generationId: string
  readonly env: Environment
  readonly testSeams?: SwitchDatabaseTestSeams
}): Promise<HostedJobDatabases> {
  const runtimeFor = (profileRef: string) =>
    postgresqlRuntimeFor({
      profileRef: HOSTED_ADDRESSES[profileRef] ?? profileRef,
      base: null,
      generationId: input.generationId,
      env: input.env,
      poolFactory: input.testSeams?.poolFactory,
    })
  const target = runtimeFor(HOSTED_TARGET_PROFILE)
  const source = input.env.CS_DATABASE_MIGRATION_SOURCE_URL
    ? runtimeFor(HOSTED_SOURCE_PROFILE)
    : null
  const connection = openConversionTarget({ runtime: target })
  const close = async () => {
    try {
      await connection.close()
    } finally {
      await target.close()
      await source?.close()
    }
  }
  return closeOnFailure({ close }, async () => {
    const sharedTarget = sharedPool(target, () => identify(target))
    let sharedSource: SwitchDatabase | null = null
    if (source) {
      const identity = await identify(source)
      sharedSource = sharedPool(source, async () => identity)
    }
    return {
      source: () => sharedSource,
      open: (profileRef) =>
        profileRef === HOSTED_TARGET_PROFILE ? sharedTarget : ownPool(runtimeFor(profileRef)),
      connection,
      lockOperation: (operationId) => target.acquireMigrationAdvisoryLock(operationId),
      close,
    }
  })
}
