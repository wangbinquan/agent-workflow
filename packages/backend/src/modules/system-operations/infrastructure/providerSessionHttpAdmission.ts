import { isDatabaseMaintenanceControlRequest } from '../domain/maintenanceControlRequest'
import { databaseMaintenanceResponse } from './databaseMaintenanceResponse'

export interface ProviderSessionHttpAdmission {
  /** What the provider session's runtime calls when it stops and starts serving. */
  readonly lifecycle: {
    readonly closeWriterAdmission: () => void
    readonly openWriterAdmission: () => void
  }
  readonly run: (request: Request, next: () => Promise<Response>) => Promise<Response>
}

/**
 * Provider-session HTTP fence. It is deliberately independent from the migration state machine
 * (`databaseMigrationDaemonAdmission.ts`): the runtime session closes this gate before it drains background writers and
 * opens it only after every selected-provider handle has started. Migration-control and health routes remain reachable
 * so a failed switch can report/recover without reopening business traffic. `bootstrap/daemonSession.ts` opens and
 * closes it and hands every request through; it does not look at one (RFC-734).
 */
export function createProviderSessionHttpAdmission(): ProviderSessionHttpAdmission {
  let open = false
  return Object.freeze({
    lifecycle: Object.freeze({
      closeWriterAdmission() {
        open = false
      },
      openWriterAdmission() {
        open = true
      },
    }),
    async run(request: Request, next: () => Promise<Response>) {
      // RFC-712: the same classification as the migration admission.
      if (open || isDatabaseMaintenanceControlRequest(request)) return await next()
      return databaseMaintenanceResponse(
        'database provider runtime is not accepting business requests',
      )
    },
  })
}
