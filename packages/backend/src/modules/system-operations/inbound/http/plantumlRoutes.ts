// RFC-105 WP-B — POST /api/plantuml/render
//
// Server-side PlantUML proxy. Mounted under /api/* (multiAuth), with NO extra
// permission gate, so ANY logged-in user can render PlantUML — unlike
// /api/config (`settings:read`) which previously gated the endpoint.
// The configured endpoint + auth header stay server-side; the browser only
// receives the SVG (which it still DOMPurify-sanitizes).
//
// Response shapes (200 unless noted):
//   { svg, host }            — rendered
//   { unconfigured: true }   — no endpoint configured (browser shows source)
//   { errorSvg, host }       — PlantUML 4xx diagnostic (browser extracts msg)
//   { error } (400)          — missing source
//   { error } (413)          — oversized body or source
//   { error } (200)          — all render attempts failed (union member; api.post
//                              throws + drops the body on non-2xx, so 200 keeps
//                              `error` reachable on the browser)

import type { Hono } from 'hono'
import type { ApplicationConfigurationQueries } from '@/modules/system-operations/public/queries'
import { registerRoute } from '@/platform/http/routeRegistry'
import { PLANTUML_SOURCE_MAX, hostOf, renderPlantuml } from '@/platform/http/plantuml'
import { verifiedBodyLimit } from '@/platform/http/verifiedBodyLimit'
import { DomainError } from '@/platform/errors/domainErrors'

export interface PlantumlRouteDependencies {
  readonly configuration: ApplicationConfigurationQueries
}

const sourceTooLarge = () =>
  new DomainError(
    'plantuml-source-too-large',
    'plantuml source exceeds render limit',
    'payload-too-large',
  )

/** Refuses a body before it is read; the length of the source itself is checked once it is known. */
const plantumlBodyLimit = verifiedBodyLimit({
  maxSize: PLANTUML_SOURCE_MAX + 1024,
  tooLarge: sourceTooLarge,
})

export function mountPlantumlRoutes(app: Hono, deps: PlantumlRouteDependencies): void {
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/plantuml/render',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Render a PlantUML diagram',
    },
    plantumlBodyLimit,
    async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { source?: unknown }
      const source = typeof body.source === 'string' ? body.source : ''
      if (source.length === 0) {
        throw new DomainError(
          'plantuml-source-required',
          'plantuml source is empty',
          'invalid-request',
        )
      }
      if (source.length > PLANTUML_SOURCE_MAX) throw sourceTooLarge()
      const cfg = await deps.configuration.read()
      const endpoint = (cfg.plantumlEndpoint ?? '').trim()
      if (endpoint.length === 0) {
        return c.json({ unconfigured: true })
      }
      const result = await renderPlantuml({
        source,
        endpoint,
        authHeader: cfg.plantumlAuthHeader,
      })
      const host = hostOf(endpoint)
      if (result.kind === 'svg') return c.json({ svg: result.svg, host })
      if (result.kind === 'error-svg') return c.json({ errorSvg: result.errorSvg, host })
      // Upstream render failed: 200 with a discriminated { error } (NOT a non-2xx
      // status) — api.post throws + drops the body on non-2xx, so the browser
      // would lose `detail`. "render failed" is an expected outcome here, like
      // `unconfigured` / `errorSvg`, so the union member carries the reason.
      return c.json({ error: result.detail })
    },
  )
}
