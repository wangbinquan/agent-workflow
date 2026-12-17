import type { DatabaseMigrationCoordinatorPort } from './ports/databaseMigrationCoordinator'
import { DatabaseMigrationRunnerError } from './databaseMigrationRunner'
import { ConflictError, DomainError } from '@/platform/errors/domainErrors'
import type { DatabaseMigrationCommands } from '../public/commands'
import type { DatabaseMigrationQueries } from '../public/queries'
import {
  databaseMigrationArtifactInputSchema,
  databaseMigrationArtifactViewSchema,
  databaseMigrationLegacyChunkInputSchema,
  databaseMigrationLegacyTableInputSchema,
  databaseMigrationLegacyTableViewSchema,
  databaseMigrationListViewSchema,
  databaseMigrationPreflightViewSchema,
  databaseMigrationStatusViewSchema,
  databaseRuntimeOverviewSchema,
} from '@agent-workflow/shared'

export interface DatabaseMigrationApplication {
  readonly commands: DatabaseMigrationCommands
  readonly queries: DatabaseMigrationQueries
}

export function createDatabaseMigrationApplication(
  coordinator: DatabaseMigrationCoordinatorPort,
): DatabaseMigrationApplication {
  const commands: DatabaseMigrationCommands = {
    preflight: {
      async execute(_context, input) {
        return databaseMigrationPreflightViewSchema.parse(await coordinator.preflight(input))
      },
    },
    start: {
      async execute(_context, input) {
        return databaseMigrationStatusViewSchema.parse(await coordinator.start(input))
      },
    },
    resume: {
      async execute(_context, input) {
        return databaseMigrationStatusViewSchema.parse(await coordinator.resume(input))
      },
    },
    cancel: {
      async execute(_context, input) {
        return databaseMigrationStatusViewSchema.parse(await coordinator.cancel(input))
      },
    },
    rollback: {
      async execute(_context, input) {
        return databaseMigrationStatusViewSchema.parse(
          await coordinator.rollback(input).catch(rethrowExpectedRefusal),
        )
      },
    },
    finalize: {
      async execute(_context, input) {
        return databaseMigrationStatusViewSchema.parse(
          await coordinator.finalize(input).catch(rethrowExpectedRefusal),
        )
      },
    },
  }
  const queries: DatabaseMigrationQueries = {
    overview: {
      async execute() {
        return databaseRuntimeOverviewSchema.parse(await coordinator.overview())
      },
    },
    get: {
      async execute(_context, input) {
        return databaseMigrationStatusViewSchema.parse(await coordinator.get(input))
      },
    },
    list: {
      async execute() {
        return databaseMigrationListViewSchema.parse({ operations: await coordinator.list() })
      },
    },
    readArtifact: {
      async execute(_context, input) {
        return databaseMigrationArtifactViewSchema.parse(
          await coordinator.readArtifact(databaseMigrationArtifactInputSchema.parse(input)),
        )
      },
    },
    inspectLegacyTable: {
      async execute(_context, input) {
        return databaseMigrationLegacyTableViewSchema.parse(
          await coordinator.inspectLegacyTable(
            databaseMigrationLegacyTableInputSchema.parse(input),
          ),
        )
      },
    },
    readLegacyChunk: {
      async execute(_context, input) {
        return databaseMigrationArtifactViewSchema.parse(
          await coordinator.readLegacyChunk(databaseMigrationLegacyChunkInputSchema.parse(input)),
        )
      },
    },
  }
  return Object.freeze({ commands: Object.freeze(commands), queries: Object.freeze(queries) })
}

/** The `code` of a foreign error (an infrastructure or platform class this layer does not import), matched structurally. */
function foreignCode(error: unknown, name: string): string | null {
  if (!(error instanceof Error) || error.name !== name) return null
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : null
}

/**
 * RFC-714: a rollback or finalize the operation's state refuses is a conflict (409) with its reason; a freeze that ran
 * out of time, or a source still recovering from one, is unavailable for now (503, retryable). Before RFC-714 each
 * answered 500 (plain errors). Anything else stays as it is.
 */
export function rethrowExpectedRefusal(error: unknown): never {
  if (error instanceof DatabaseMigrationRunnerError) {
    if (error.code === 'database-migration-rollback-not-eligible')
      throw new ConflictError('database-migration-rollback-not-eligible', error.message, {
        reason: error.details?.reason ?? 'unknown',
      })
    if (error.code === 'database-migration-rollback-restart-required')
      throw new ConflictError('database-migration-rollback-restart-required', error.message, {
        reason: 'source-composition-released',
      })
    if (error.code === 'database-migration-finalize-not-ready')
      throw new ConflictError('database-migration-finalize-not-ready', error.message)
    throw error
  }
  // The operation's run still holds the operation-scoped target lock after the bounded wait.
  if (foreignCode(error, 'PostgresqlLogicalTargetError') === 'postgresql-target-lock-held')
    throw new ConflictError(
      'database-migration-operation-busy',
      'the migration run still holds the PostgreSQL target; retry once it has settled',
      { cause: 'run-in-progress' },
    )
  const admission = foreignCode(error, 'DatabaseMigrationDaemonAdmissionError')
  if (admission === null) throw error
  const message = (error as Error).message
  const details = (error as { readonly details?: unknown }).details
  switch (admission) {
    case 'database-admission-drain-timeout':
      throw new DomainError('database-admission-drain-timeout', message, 'unavailable', details)
    case 'database-admission-pause-timeout':
      throw new DomainError('database-admission-pause-timeout', message, 'unavailable', details)
    case 'database-admission-recovering':
      throw new DomainError('database-admission-recovering', message, 'unavailable', details)
    case 'database-admission-operation-conflict':
    case 'database-admission-state':
      throw new ConflictError('database-migration-operation-busy', message, { cause: admission })
  }
  throw error
}
