import { DomainError } from './domainErrors'

/**
 * RFC-713 — what a request answers when the application's work admission refused the work it was about to launch: a
 * database provider switch is freezing the source. The same code and message as the migration admission's maintenance
 * answer for a request that arrives during the freeze (503). Its own file: `domainErrors.ts` keeps the export set
 * RFC-575 moved there (`rfc575-util-errors-hash-log-into-platform-boundary` locks it).
 */
export function databaseMaintenanceError(): DomainError {
  return new DomainError(
    'database-maintenance',
    'database migration maintenance is in progress',
    'unavailable',
  )
}
