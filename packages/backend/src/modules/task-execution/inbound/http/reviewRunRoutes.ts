import type { Hono } from 'hono'
import { ReviewTargetSearchSchema } from '@agent-workflow/shared'
import { registerRoute } from '@/platform/http/routeRegistry'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { ValidationError } from '@/platform/errors/domainErrors'
import type { Actor } from '../../application/ports/actor'
import type { createReviewRuns } from '../../application/reviewRuns'

export function mountReviewRunRoutes(app: Hono, runs: ReturnType<typeof createReviewRuns>) {
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/review-runs/methods',
      permissions: ['workflows:read'],
      tokenAccess: 'allow',
      summary: 'Resolve catalog review workflows and replay limitations',
    },
    async (c) => c.json({ items: await runs.available(requestPrincipalOf<Actor>(c)) }),
  )
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/review-runs/targets',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Find visible repository tasks that can supply a review snapshot',
    },
    async (c) => {
      const params = ReviewTargetSearchSchema.safeParse(c.req.query())
      if (!params.success)
        throw new ValidationError('invalid-review-search', 'Check the task filter')
      return c.json({ items: await runs.choices(requestPrincipalOf<Actor>(c), params.data) })
    },
  )
}
