// RFC-371 v2 §5 — CNY price lines per runtime and actual model. They follow the runtime
// settings surface (`settings:write`, tokens allowed). RFC-630 moved them out of the
// statistics routes unchanged: same paths, gates and bodies.

import type { Hono } from 'hono'
import { SaveObservationPriceSchema } from '@agent-workflow/shared'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { registerRoute } from '@/platform/http/routeRegistry'
import { DomainError, ValidationError } from '@/platform/errors/domainErrors'
import { ObservationPriceError, type ObservationPricing } from '../../application/pricing'

export interface PricingRouteDependencies {
  readonly pricing: ObservationPricing
}

export function mountPricingRoutes(app: Hono, deps: PricingRouteDependencies): void {
  const priceGate = { permissions: ['settings:write'] as const, tokenAccess: 'allow' as const }
  registerRoute(
    app,
    {
      ...priceGate,
      method: 'GET',
      path: '/api/observability/pricing',
      summary: 'CNY price lines per runtime and actual model',
    },
    async (c) => c.json(await deps.pricing.directory()),
  )
  registerRoute(
    app,
    {
      ...priceGate,
      method: 'GET',
      path: '/api/observability/pricing/:runtimeId/history',
      summary: 'Immutable CNY price versions of one runtime model',
    },
    async (c) => {
      const model = c.req.query('model')
      if (!model) throw new ValidationError('invalid-query', 'model is required')
      return c.json(await deps.pricing.history(c.req.param('runtimeId'), model))
    },
  )
  registerRoute(
    app,
    {
      ...priceGate,
      method: 'POST',
      path: '/api/observability/pricing/:runtimeId',
      summary: 'Append a CNY price version for one runtime model',
    },
    async (c) => {
      const parsed = SaveObservationPriceSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success)
        throw new ValidationError(
          'invalid-price',
          'Invalid CNY price version',
          parsed.error.flatten(),
        )
      try {
        return c.json(
          await deps.pricing.save(
            c.req.param('runtimeId'),
            parsed.data,
            requestPrincipalOf<Actor>(c).user.id,
          ),
          201,
        )
      } catch (error) {
        if (!(error instanceof ObservationPriceError)) throw error
        throw new DomainError(
          error.code,
          error.message,
          error.code === 'runtime-not-found' ? 'not-found' : 'conflict',
        )
      }
    },
  )
}
