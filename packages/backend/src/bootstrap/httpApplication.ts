// The HTTP application of one daemon: the steps every request passes through, in their order (RFC-734, from `server.ts`).
//
// This file only puts steps in a row. It reads nothing of a request and builds no answer, like all of `bootstrap/`
// (`tests/architecture/bootstrapRequests.ts`): what a step decides about one belongs to the platform's HTTP mechanisms or
// to the module that owns the decision. Which routes exist and in which order they are mounted is `httpRoutes.ts`.
import { Hono } from 'hono'
import {
  mountApiRoutes,
  type AppHttpProviderCore,
  type AppPublicRouteMounts,
  type AppRouteMount,
  type ComposedAppDeps,
} from '@/bootstrap/httpRoutes'
import {
  composeHttpAuthenticationMiddleware,
  composeTokenCallRecordMiddleware,
} from '@/modules/identity-access/composition/authentication'
import { mountWhoamiRoute } from '@/modules/identity-access/composition/routes'
import type { HttpAuthenticationParticipant } from '@/modules/identity-access/public/participants'
import { IS_EMBEDDED } from '@/platform/embedded/embeddedFiles'
import { errorHandler } from '@/platform/http/errorResponse'
import { createRequestLogMiddleware } from '@/platform/http/requestLog'
import { assertRouteMetaCoverage } from '@/platform/http/routeRegistry'
import { createEmbeddedPageHandler, routeNotFound } from '@/platform/http/unmatchedRequest'
import { mountMcpTransport } from '@/platform/mcp/server'
import { registerMcpToolSurface } from '@/platform/mcp/tools'
import {
  createBoundOperationInvoker,
  declaredExactPathMiddleware,
} from '@/platform/operations/boundOperationInvoker'
import { assertOperationCatalogClosed } from '@/platform/operations/catalog'

/** Shared request transport; callers supply already-composed route bindings. */
export interface HttpRequestAppDeps {
  readonly authentication: HttpAuthenticationParticipant
  readonly core: AppHttpProviderCore
  readonly publicRoutes: AppPublicRouteMounts
  readonly mountApi: AppRouteMount
  /** RFC-370 M0 — states the deployment to the embedded SPA; RFC-425: null for a standalone page. */
  readonly frontendMarker: string | null
}

/**
 * The order is behaviour. The log wraps everything; the public routes answer before any identity exists; the record of a
 * token call sits inside authentication, so a refused credential leaves none; the page and the JSON 404 come last.
 */
export function createHttpRequestApp(deps: HttpRequestAppDeps): Hono {
  const app = new Hono()

  app.use('*', createRequestLogMiddleware())

  deps.publicRoutes.health(app)
  deps.publicRoutes.wellKnown(app)
  deps.publicRoutes.webhookIngress(app)
  deps.publicRoutes.crewStationEvents(app)

  app.use('/api/*', composeHttpAuthenticationMiddleware(deps.authentication))
  app.use('/api/*', composeTokenCallRecordMiddleware(deps.core))

  mountWhoamiRoute(app)
  deps.mountApi(app)
  app.onError(errorHandler)

  if (IS_EMBEDDED) app.get('*', createEmbeddedPageHandler(deps.frontendMarker))
  app.notFound(routeNotFound)
  return app
}

/** Build the HTTP/MCP application from already-selected provider ports. */
export function createComposedApp(deps: ComposedAppDeps): Hono {
  return createHttpRequestApp({
    authentication: deps.authentication,
    core: deps.core,
    publicRoutes: deps.publicRoutes,
    frontendMarker: deps.frontendMarker,
    mountApi(app) {
      mountApiRoutes(app, deps)
      mountMcpTransport(app, {
        // RFC-672: the tool surface bootstrap assembled from its owners for this application.
        tools: deps.mcpTools,
        tokenCallAudit: deps.core.tokenCallAudit,
        // RFC-712: tool executions outlive the response headers; the application's work admission drains them (their
        // audit rows included).
        work: deps.applicationWork,
        configuration: deps.configuration,
        operationInvokerFor: (actor) =>
          createBoundOperationInvoker(
            app,
            deps.core.identityAccess.directAuthority.authenticatedAuthorityForLegacyProjection(
              actor,
            ),
          ),
      })
      // RFC-672: its catalog projection, once the routes above have declared every operation it names.
      registerMcpToolSurface(deps.mcpTools)

      assertRouteMetaCoverage(
        app.routes.map((route) => ({ method: route.method, path: route.path })),
        // RFC-721: the exact-path middleware mounts their owners declared on this application.
        declaredExactPathMiddleware(app),
      )
      assertOperationCatalogClosed()
    },
  })
}
