// GET /api/daemon — the daemon's EFFECTIVE runtime binding (host / port / url it
// is actually listening on right now), read from the run-info file.
//
// Deliberately separate from GET /api/config: that returns the PERSISTED
// bindHost/bindPort, which is blank for the default (ephemeral) port and is
// overridden — without being written back — when the daemon is launched with
// --host / --port. The Network settings tab shows this alongside the editable
// config so the operator can see the live address, not just the on-restart one.
//
// Returns null when the run-info file is absent/garbled (frontend hides the
// readout). Requires token auth (mounted under /api/*, behind the authentication middleware).

import type { Hono } from 'hono'
import { registerRoute } from '@/platform/http/routeRegistry'
import type { DaemonRuntimeQueries } from '@/modules/system-operations/public/queries'
import { readExecutionStatus } from '@/platform/http/executionAvailability'

export interface DaemonRouteDependencies {
  readonly runtime: DaemonRuntimeQueries
}

export function mountDaemonRoutes(app: Hono, deps: DaemonRouteDependencies): void {
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/daemon',
      permissions: ['settings:read'],
      tokenAccess: 'allow',
      summary: 'Daemon bind host/port and process info',
    },
    async (c) => {
      return c.json(await deps.runtime.readCurrent())
    },
  )
  // RFC-370 v2 H7: every work entrypoint in the UI reads this to tell a standby
  // CrewStation-hosted instance apart; standalone always reports `active`.
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/execution/status',
      permissions: [],
      tokenAccess: 'allow',
      publicReason: 'Execution availability is required by every authenticated work entrypoint',
      summary: 'Whether this instance is currently executing work',
    },
    (c) => c.json(readExecutionStatus(app)),
  )
}
