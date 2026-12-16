/**
 * RFC-712 (design §0 item 7) — the one request classification both HTTP gates of a provider switch read: the
 * migration admission's business drain (`infrastructure/databaseMigrationDaemonAdmission.ts`) and the provider
 * session's HTTP fence (`bootstrap/daemonSession.ts`). Each used to keep its own copy.
 *
 * A control request passes both gates while the source is frozen: the migration control plane, health, and the
 * maintenance status endpoint an operator (and the RFC-349 evidence run) watches a migration through — it reads an
 * in-memory maintenance projection plus in-memory pool telemetry, no database work of its own, so refusing it only
 * blinds the caller during the exact window it exists to describe. Everything outside `/api/` and `/ws/` passes too:
 * the static frontend, `/.well-known`, and the code-host webhook ingress, whose recording runs through the
 * application's work admission (a delivery that arrives while it is closed is spooled and answered `deferred`).
 */
export function isDatabaseMaintenanceControlRequest(request: Request): boolean {
  const path = new URL(request.url).pathname
  return (
    path === '/api/database' ||
    path.startsWith('/api/database/') ||
    path === '/api/health' ||
    path === '/api/maintenance/status' ||
    (!path.startsWith('/api/') && !path.startsWith('/ws/'))
  )
}
