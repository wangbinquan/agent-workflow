import { DomainError } from './domainErrors'

/**
 * RFC-713 — what a request answers when the application's work admission refused the work it was about to launch: a
 * database provider switch is freezing the source. The same code and message as the migration admission's maintenance
 * answer for a request that arrives during the freeze (503). Its own file, next to the error classes of `domainErrors.ts`.
 */
export function databaseMaintenanceError(): DomainError {
  return new DomainError(
    'database-maintenance',
    'database migration maintenance is in progress',
    'unavailable',
  )
}
