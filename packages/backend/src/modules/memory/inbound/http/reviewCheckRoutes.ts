import type { Hono, Context } from 'hono'
import { z } from 'zod'
import {
  ReviewCheckSourceRefSchema,
  ReviewCheckCreateSchema,
  ReviewCheckListSchema,
  ReviewCheckActionSchema,
  ReviewCheckRevisionRequestSchema,
  ReviewTrialPreviewSchema,
  ReviewTrialRequestSchema,
  ReviewTrialObservationSchema,
  ReviewJudgmentSchema,
  ReviewCheckSuggestSchema,
  experimentRequest,
} from '@agent-workflow/shared'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { registerRoute } from '@/platform/http/routeRegistry'
import { ValidationError } from '@/platform/errors/domainErrors'
import type { Actor } from '../../application/ports/actor'
import type { ReviewChecks } from '../../application/reviewChecks'

const actor = (c: Context) => requestPrincipalOf<Actor>(c)
function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value)
  if (!result.success)
    throw new ValidationError('review-check-invalid', 'Check the highlighted fields', {
      issues: result.error.issues,
    })
  return result.data
}
const body = (c: Context): Promise<unknown> => c.req.json<unknown>().catch(() => null)
export function mountReviewCheckRoutes(app: Hono, checks: ReviewChecks) {
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/review-checks/source',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Preview an archived comment and its existing check',
    },
    async (c) =>
      c.json(await checks.source(actor(c), parse(ReviewCheckSourceRefSchema, c.req.query()))),
  )
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/review-checks',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'List repository checks by state and source',
    },
    async (c) => c.json(await checks.list(actor(c), parse(ReviewCheckListSchema, c.req.query()))),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/review-checks',
      permissions: ['tasks:update'],
      tokenAccess: 'allow',
      summary: 'Keep one submitted comment as a check draft',
    },
    async (c) =>
      c.json(await checks.create(actor(c), parse(ReviewCheckCreateSchema, await body(c)))),
  )
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/review-checks/:id',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Read all check revisions and visible trials',
    },
    async (c) =>
      c.json(
        c.req.query('lookup') === 'designs'
          ? await checks.designTargets(actor(c), c.req.param('id'), c.req.query('designName') ?? '')
          : await checks.detail(actor(c), c.req.param('id'), c.req.query('originalFor')),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/review-checks/:id/revisions',
      permissions: ['tasks:update'],
      tokenAccess: 'allow',
      summary: 'Append a draft without replacing the active check',
    },
    async (c) =>
      c.json(
        await checks.revise(
          actor(c),
          c.req.param('id'),
          parse(ReviewCheckRevisionRequestSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/review-checks/:id/actions',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Record a disposition, handoff or selection',
    },
    async (c) => {
      const action = parse(ReviewCheckActionSchema, await body(c))
      if (action.action === 'suggest')
        throw new ValidationError('review-suggestion-route', 'Use the suggestion command')
      if (action.action === 'shown' || action.action === 'selected')
        return c.json(await checks.encounter(actor(c), c.req.param('id'), action))
      return c.json(await checks.action(actor(c), c.req.param('id'), action))
    },
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/review-checks/:id/suggestions',
      executionGroup: 'memory',
      permissions: ['tasks:update', 'tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Suggest draft fields without modifying a revision',
    },
    async (c) =>
      c.json(
        await checks.suggest(actor(c), c.req.param('id'), {
          action: 'suggest',
          ...parse(ReviewCheckSuggestSchema, await body(c)),
        }),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/review-checks/:id/trials/preview',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Check the active method and candidate before a trial',
    },
    async (c) =>
      c.json(
        await checks.preview(
          actor(c),
          c.req.param('id'),
          parse(ReviewTrialPreviewSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/review-checks/:id/trials',
      executionGroup: 'task',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Record a manual or isolated trial intent',
    },
    async (c) =>
      c.json(
        await checks.start(
          actor(c),
          c.req.param('id'),
          parse(ReviewTrialRequestSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/check-trials/:id',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Read an exact trial and its judgments',
    },
    async (c) => {
      const id = c.req.param('id')
      const row = await checks.detail(actor(c), id.split('~')[0]!)
      const trial = row.trials.find((t) => t.id === id)
      if (!trial) throw new ValidationError('review-trial-not-found', 'Trial not found')
      return c.json(trial)
    },
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/check-trials/:id/observations',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Submit a manual observation and its required evidence',
    },
    async (c) =>
      c.json(
        await checks.trialCommand(
          actor(c),
          c.req.param('id'),
          parse(ReviewTrialObservationSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/check-trials/:id/judgments',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Append or replace a business judgment',
    },
    async (c) =>
      c.json(
        await checks.trialCommand(
          actor(c),
          c.req.param('id'),
          parse(ReviewJudgmentSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/check-trials/:id/cancel',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Request trial cancellation without changing the source',
    },
    async (c) =>
      c.json(
        await checks.trialCommand(
          actor(c),
          c.req.param('id'),
          parse(z.object(experimentRequest).strict(), await body(c)),
        ),
      ),
  )
}
