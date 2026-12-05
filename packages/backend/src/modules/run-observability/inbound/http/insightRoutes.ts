// RFC-616 §9 — reading and requesting the text-theme analysis of one workflow, workgroup
// or digital employee. Same gate as the statistics routes: `tasks:read`, tokens allowed;
// what the analysis reads is narrowed by the caller's `tasks:read:all` / `tasks:read:own`
// scope. RFC-630 moved the two routes out of the replaced process routes; their paths
// are unchanged.

import type { Context, Hono } from 'hono'
import type { z } from 'zod'
import {
  PROCESS_NO_SUBJECT,
  ProcessInsightQuerySchema,
  ProcessSubjectKindSchema,
  type ProcessSubjectKind,
} from '@agent-workflow/shared'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { ValidationError } from '@/platform/errors/domainErrors'
import { registerRoute } from '@/platform/http/routeRegistry'
import type { InsightAnalyses } from '../../application/process/insightAnalyses'

export interface InsightRouteDependencies {
  readonly insights: InsightAnalyses
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value)
  if (!parsed.success)
    throw new ValidationError('invalid-query', 'Invalid analysis request', parsed.error.flatten())
  return parsed.data
}

function kindOf(c: Context): ProcessSubjectKind {
  return parse(ProcessSubjectKindSchema, c.req.param('kind'))
}

/** `-` stands for units that have no source id. */
function subjectOf(c: Context): string | null {
  const value = c.req.param('subjectId')
  return value === undefined || value === PROCESS_NO_SUBJECT ? null : value
}

export function mountInsightRoutes(app: Hono, deps: InsightRouteDependencies): void {
  const gate = { permissions: ['tasks:read'] as const, tokenAccess: 'allow' as const }
  registerRoute(
    app,
    {
      ...gate,
      method: 'GET',
      path: '/api/observability/process/subjects/:kind/:subjectId/insight',
      summary: "Newest text-theme analysis of one subject within the caller's scope",
    },
    async (c) =>
      c.json(
        await deps.insights.view(
          requestPrincipalOf<Actor>(c),
          kindOf(c),
          subjectOf(c),
          parse(ProcessInsightQuerySchema, c.req.query()),
        ),
      ),
  )
  registerRoute(
    app,
    {
      ...gate,
      method: 'POST',
      path: '/api/observability/process/subjects/:kind/:subjectId/insight',
      summary: "Queue a text-theme analysis of one subject within the caller's scope",
    },
    async (c) =>
      c.json(
        await deps.insights.request(
          requestPrincipalOf<Actor>(c),
          kindOf(c),
          subjectOf(c),
          parse(ProcessInsightQuerySchema, await c.req.json().catch(() => null)),
        ),
        202,
      ),
  )
}
