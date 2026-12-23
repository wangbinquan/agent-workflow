/**
 * RFC-712 (design §0 item 7) and RFC-734 — which requests are answered while the database moves to another provider.
 * Three places ask, and none keeps a copy of the paths: the migration admission's business drain
 * (`infrastructure/databaseMigrationDaemonAdmission.ts`), the provider session's HTTP fence
 * (`infrastructure/providerSessionHttpAdmission.ts`) and the listener while the incoming composition is being built
 * (`bootstrap/daemonProviderRuntimeRouter.ts`, which only hands the request in and acts on the answer).
 */

/**
 * The migration control plane, health, and the maintenance status endpoint an operator (and the RFC-349 evidence run)
 * watches a migration through — it reads an in-memory maintenance projection plus in-memory pool telemetry, no database
 * work of its own, so refusing it only blinds the caller during the exact window it exists to describe.
 */
function isMaintenanceControlPath(path: string): boolean {
  return (
    path === '/api/database' ||
    path.startsWith('/api/database/') ||
    path === '/api/health' ||
    path === '/api/maintenance/status'
  )
}

/**
 * A control request passes both 503 gates while the source is frozen. Everything outside `/api/` and `/ws/` passes too:
 * the static frontend, `/.well-known`, and the code-host webhook ingress, whose recording runs through the
 * application's work admission (a delivery that arrives while it is closed is spooled and answered `deferred`).
 */
export function isDatabaseMaintenanceControlRequest(request: Request): boolean {
  const path = new URL(request.url).pathname
  return isMaintenanceControlPath(path) || (!path.startsWith('/api/') && !path.startsWith('/ws/'))
}

/**
 * Read-only migration observation the outgoing composition keeps answering while the target is composed: the
 * `/api/database*` control plane, health and maintenance status. RFC-349 requires migration status to stay live through
 * the cutover, and the epoch-2 PostgreSQL composition build grows with the dataset (4.9 s on the weekly evidence corpus,
 * postgresql-evidence run 40893688180). Since RFC-395 I-b binds tables to the session handle, the outgoing composition
 * still agrees with its own client; it has served exactly these requests through every earlier frozen phase. Writes
 * still wait, so a mid-switch rollback or cancel cannot race the switch.
 */
export function servesDuringProviderHandover(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  return isMaintenanceControlPath(new URL(request.url).pathname)
}
