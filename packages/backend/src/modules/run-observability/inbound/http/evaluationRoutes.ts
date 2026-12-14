import type { Hono, Context } from 'hono'
import type { z } from 'zod'
import {
  ObservationScopesQuerySchema,
  CapabilityDraftSchema,
  CapabilityRevisionQuerySchema,
  CapabilitySaveSchema,
  EvaluationReportQuerySchema,
} from '@agent-workflow/shared'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { registerRoute } from '@/platform/http/routeRegistry'
import { ValidationError } from '@/platform/errors/domainErrors'
import type { Actor } from '../../application/ports/actor'
import type { EvaluationReports } from '../../application/evaluationReports'
const actor = (c: Context) => requestPrincipalOf<Actor>(c)
function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value)
  if (!result.success)
    throw new ValidationError('evaluation-query-invalid', 'Check window, scope and revision', {
      issues: result.error.issues,
    })
  return result.data
}
export function mountEvaluationReports(app: Hono, service: EvaluationReports) {
  const gate = { permissions: ['tasks:read'] as const, tokenAccess: 'allow' as const }
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/evaluations/:id/report',
      summary: 'Read one evaluation report at a fixed revision and denominator',
    },
    async (c) =>
      c.json(
        await service.report(
          actor(c),
          c.req.param('id'),
          parse(EvaluationReportQuerySchema, c.req.query()),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/capability-groups',
      summary: 'Project named capability groups in the selected observation window',
    },
    async (c) =>
      c.json(await service.list(actor(c), parse(ObservationScopesQuerySchema, c.req.query()))),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/capability-groups/:id',
      summary: 'Read the saved membership and evidence for a group revision',
    },
    async (c) =>
      c.json(
        await service.revision(
          actor(c),
          c.req.param('id'),
          parse(CapabilityRevisionQuerySchema, c.req.query()).revision,
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'POST',
      path: '/api/observability/capability-groups/preview',
      summary: 'Preview group members, overlaps and distinct units',
    },
    async (c) =>
      c.json(
        await service.preview(
          actor(c),
          parse(CapabilityDraftSchema, await c.req.json().catch(() => null)),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'POST',
      path: '/api/observability/capability-groups',
      summary: 'Save a revision of a named capability group',
    },
    async (c) =>
      c.json(
        await service.save(
          actor(c),
          parse(CapabilitySaveSchema, await c.req.json().catch(() => null)),
        ),
      ),
  )
}
