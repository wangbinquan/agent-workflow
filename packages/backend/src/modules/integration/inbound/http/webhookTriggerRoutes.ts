// RFC-257 T8/T9 — 触发器管理面路由（薄壳）。RFC-284 T28：全部业务判定与
// db/schema 访问下沉触发器服务（RFC-437 起为 application/webhookTriggers.ts；权限语义/owner 制/保存期校验
// 的领域注释也在那里）；本文件只剩 registerRoute 元数据 + actor/param/query/body
// 抽取。方法级权限门在 registerRoute，行级
// owner∨`event-automation-rules:override-owner` 门在服务层。
// RFC-437：自 routes/webhookTriggers.ts 归入 integration 的 inbound/http。
import type { Hono, Context } from 'hono'

import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import { registerRoute } from '@/platform/http/routeRegistry'
import {
  createWebhookTrigger,
  deleteWebhookTrigger,
  getWebhookTrigger,
  listWebhookTriggerFires,
  listWebhookTriggers,
  resetWebhookTriggerStream,
  updateWebhookTrigger,
  type WebhookTriggerServiceDeps,
} from '../../application/webhookTriggers'
import { safeJsonOrThrowInvalid } from '@/platform/http/requestParsing'
import type { DirectAuthorityBinding } from '@/modules/identity-access/public/participants'
import type { TaskExecutionResourceBinding } from '@/modules/task-execution/public/commands'
import type { IntegrationTriggerResourceQueries } from '../../application/ports/scheduledTaskPersistence'

interface WebhookTriggerRouteIdentityAccess {
  readonly directAuthority: DirectAuthorityBinding
  readonly integrationTriggerResources: IntegrationTriggerResourceQueries
  readonly taskExecutionResources: TaskExecutionResourceBinding
}

export function mountWebhookTriggerRoutes(
  app: Hono,
  deps: { readonly webhookTriggerService: WebhookTriggerServiceDeps },
  identityAccess: WebhookTriggerRouteIdentityAccess,
): void {
  const svcDeps = deps.webhookTriggerService
  const resourceAuthority = (c: Context) => {
    const actor = requestPrincipalOf<Actor>(c)
    return Object.freeze({
      actor,
      authority: identityAccess.directAuthority.authorityForLegacyProjection(actor),
      resources: identityAccess.integrationTriggerResources,
      taskExecutionResources: identityAccess.taskExecutionResources,
    })
  }

  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/webhook-triggers',
      permissions: ['event-automation-rules:read'],
      tokenAccess: 'allow',
      summary: 'List webhook triggers visible to the caller',
    },
    async (c) => c.json(await listWebhookTriggers(svcDeps)),
  )

  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/webhook-triggers',
      permissions: ['event-automation-rules:create', 'tasks:execute'],
      tokenAccess: 'allow',
      summary: 'Create a webhook trigger (arms event-driven launches)',
    },
    async (c) =>
      c.json(
        await createWebhookTrigger(
          svcDeps,
          requestPrincipalOf<Actor>(c),
          resourceAuthority(c),
          await safeJsonOrThrowInvalid(c.req.raw),
        ),
        201,
      ),
  )

  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/webhook-triggers/:id',
      permissions: ['event-automation-rules:read'],
      tokenAccess: 'allow',
      summary: 'Get one webhook trigger',
    },
    async (c) => c.json(await getWebhookTrigger(svcDeps, c.req.param('id'))),
  )

  registerRoute(
    app,
    {
      method: 'PUT',
      path: '/api/webhook-triggers/:id',
      permissions: ['event-automation-rules:update'],
      tokenAccess: 'allow',
      summary: 'Update a webhook trigger (kind/endpoint immutable)',
    },
    async (c) =>
      c.json(
        await updateWebhookTrigger(
          svcDeps,
          requestPrincipalOf<Actor>(c),
          resourceAuthority(c),
          c.req.param('id'),
          await safeJsonOrThrowInvalid(c.req.raw),
        ),
      ),
  )

  registerRoute(
    app,
    {
      method: 'DELETE',
      path: '/api/webhook-triggers/:id',
      permissions: ['event-automation-rules:delete'],
      tokenAccess: 'allow',
      summary: 'Delete a webhook trigger (fires/streams cascade)',
    },
    async (c) => {
      await deleteWebhookTrigger(svcDeps, requestPrincipalOf<Actor>(c), c.req.param('id'))
      return c.json({ ok: true })
    },
  )

  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/webhook-triggers/:id/fires',
      permissions: ['event-automation-rules:read'],
      tokenAccess: 'allow',
      summary: 'Fire history of one trigger (owner-facing troubleshooting)',
    },
    async (c) => {
      const limit = Math.min(200, Number(c.req.query('limit') ?? 50) || 50)
      return c.json(await listWebhookTriggerFires(svcDeps, c.req.param('id'), limit))
    },
  )

  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/webhook-triggers/:id/streams/reset',
      permissions: ['event-automation-rules:update'],
      tokenAccess: 'allow',
      summary: 'Reset the circuit counter of one stream (D22 manual reset)',
    },
    async (c) => {
      await resetWebhookTriggerStream(
        svcDeps,
        requestPrincipalOf<Actor>(c),
        c.req.param('id'),
        await safeJsonOrThrowInvalid(c.req.raw),
      )
      return c.json({ ok: true })
    },
  )
}
