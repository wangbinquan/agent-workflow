import type { Hono, Context } from 'hono'
import { z } from 'zod'
import {
  EvaluationSpecSchema,
  EvaluationListSchema,
  EvaluationReportQuerySchema,
  EvaluationFreezeSchema,
  EvaluationChangeSchema,
  EvaluationRetrySchema,
  EvaluationVerdictSchema,
  EvaluationCandidateSchema,
  EvaluationCorrectionSchema,
} from '@agent-workflow/shared'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { registerRoute } from '@/platform/http/routeRegistry'
import { ValidationError } from '@/platform/errors/domainErrors'
import type { Actor } from '../../application/ports/actor'
import type { WorkflowEvaluations } from '../../application/workflowEvaluations'

const actor = (c: Context) => requestPrincipalOf<Actor>(c)
const body = (c: Context): Promise<unknown> => c.req.json<unknown>().catch(() => null)
function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value)
  if (!parsed.success)
    throw new ValidationError('evaluation-invalid', 'Check evaluation values', {
      issues: parsed.error.issues,
    })
  return parsed.data
}
export function mountWorkflowEvaluationRoutes(app: Hono, service: WorkflowEvaluations) {
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/workflow-evaluations',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'List evaluations owned by or assigned to the current user',
    },
    async (c) => c.json(await service.list(actor(c), parse(EvaluationListSchema, c.req.query()))),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations/preview',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Resolve a replayable dataset, differences and running budget',
    },
    async (c) =>
      c.json(await service.preview(actor(c), parse(EvaluationSpecSchema, await body(c)))),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Freeze an immutable paired evaluation',
    },
    async (c) =>
      c.json(await service.freeze(actor(c), parse(EvaluationFreezeSchema, await body(c)))),
  )
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/workflow-evaluations/:id',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Read a settled or running evaluation',
    },
    async (c) => {
      const query = parse(
        EvaluationReportQuerySchema.extend({ materials: z.literal('1').optional() }),
        c.req.query(),
      )
      return c.json(
        await service.detail(actor(c), c.req.param('id'), query.revision, !!query.materials),
      )
    },
  )
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/workflow-evaluations/:id/reviews',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Read the assigned blind review queue',
    },
    async (c) => c.json(await service.queue(actor(c), c.req.param('id'))),
  )
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/workflow-evaluations/:id/reviews/:reviewId/material',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Read frozen evidence for one blind result',
    },
    async (c) =>
      c.json(await service.material(actor(c), c.req.param('id'), c.req.param('reviewId'))),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations/:id/stop',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Stop launching new evaluation tasks',
    },
    async (c) =>
      c.json(
        await service.command(
          actor(c),
          c.req.param('id'),
          'stop',
          parse(EvaluationChangeSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations/:id/resume',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Resume unstarted cells in the frozen plan',
    },
    async (c) =>
      c.json(
        await service.command(
          actor(c),
          c.req.param('id'),
          'resume',
          parse(EvaluationChangeSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations/:id/finish',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Waive pending retries and settle results',
    },
    async (c) =>
      c.json(
        await service.command(
          actor(c),
          c.req.param('id'),
          'finish',
          parse(EvaluationChangeSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations/:id/reveal',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'End blind review and reveal the assignment',
    },
    async (c) =>
      c.json(
        await service.command(
          actor(c),
          c.req.param('id'),
          'reveal',
          parse(EvaluationChangeSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations/:id/cells/:cellId/retries',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Reserve one additional attempt in this cell',
    },
    async (c) =>
      c.json(
        await service.retry(
          actor(c),
          c.req.param('id'),
          c.req.param('cellId'),
          parse(EvaluationRetrySchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations/:id/verdicts',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Append a result judgment',
    },
    async (c) =>
      c.json(
        await service.verdict(
          actor(c),
          c.req.param('id'),
          parse(EvaluationVerdictSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations/:id/oracle',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Revise the independent oracle for all paired results',
    },
    async (c) =>
      c.json(
        await service.correct(
          actor(c),
          c.req.param('id'),
          parse(EvaluationCorrectionSchema, await body(c)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/workflow-evaluations/:id/candidate',
      permissions: ['tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Check current versions and prepare an editable candidate',
    },
    async (c) =>
      c.json(
        await service.candidate(
          actor(c),
          c.req.param('id'),
          parse(EvaluationCandidateSchema, await body(c)),
        ),
      ),
  )
}
