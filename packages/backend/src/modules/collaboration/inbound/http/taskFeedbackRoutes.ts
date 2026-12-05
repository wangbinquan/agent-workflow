// RFC-041 — per-task feedback REST surface (PR2 scope).
//
//   GET  /api/tasks/:taskId/feedback   — task-viewers (RFC-036 visibility)
//   POST /api/tasks/:taskId/feedback   — task-viewers + memory:write_feedback
//
// Both endpoints 404 for a missing task AND for a task the caller cannot see
// (canViewTask) — RFC-285 B1 made the two byte-identical (pre-B1 the invisible
// branch was a 403, which leaked task existence). POST returns the persisted
// row + the distill_job_id so the frontend can show "queued" in the UI.

import { TaskFeedbackCreateSchema } from '@agent-workflow/shared'
import type { Context, Hono } from 'hono'
import { registerRoute } from '@/platform/http/routeRegistry'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import type { CollaborationCommandContext } from '@/modules/collaboration/public/types'
import {
  canViewTaskFeedback,
  createTaskFeedback,
  listTaskFeedback,
} from '../../application/taskFeedbackOperations'
import type { CollaborationMemoryDistillPort } from '../../application/ports/taskFeedbackMemoryDistill'
import { NotFoundError, ValidationError } from '@/platform/errors/domainErrors'

export function mountTaskFeedbackRoutes(
  app: Hono,
  deps: {
    readonly collaborationContext: CollaborationCommandContext
    // RFC-587: only the distill commands, typed by Collaboration's own port (the assembly root passes Memory's operations).
    readonly memoryOperations: { readonly distillCommands: CollaborationMemoryDistillPort }
  },
): void {
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/tasks/:taskId/feedback',
      permissions: ['memory:read'],
      tokenAccess: 'allow',
      summary: 'List task feedback',
    },
    async (c) => {
      const taskId = c.req.param('taskId')
      await assertVisible(c, deps, taskId)
      const items = await listTaskFeedback(deps.collaborationContext, taskId)
      return c.json({ items })
    },
  )

  registerRoute(
    app,
    {
      method: 'POST',
      path: '/api/tasks/:taskId/feedback',
      permissions: ['memory:create'],
      tokenAccess: 'allow',
      summary: 'Write task feedback',
    },
    async (c) => {
      const taskId = c.req.param('taskId')
      await assertVisible(c, deps, taskId)
      const body = await c.req.json().catch(() => ({}))
      const parsed = TaskFeedbackCreateSchema.safeParse(body)
      if (!parsed.success) {
        throw new ValidationError('invalid-body', 'invalid feedback body', parsed.error.format())
      }
      const actor = requestPrincipalOf<Actor>(c)
      const result = await createTaskFeedback(
        deps.collaborationContext,
        {
          actor,
          taskId,
          bodyMd: parsed.data.bodyMd,
        },
        deps.memoryOperations.distillCommands,
      )
      return c.json({ feedback: result.feedback, distillJobId: result.distillJobId }, 201)
    },
  )
}

async function assertVisible(
  c: Context,
  deps: { readonly collaborationContext: CollaborationCommandContext },
  taskId: string,
): Promise<void> {
  // RFC-285 B1：两分支文案与 tasks.ts visibilityCheck 中间件逐字节同形（带引号
  // 形）。byte-oracle 实测抓过残余可区分性：本路由挂在 /api/tasks/:id/* 中间件
  // 之下，「不可见」被中间件先拦（带引号文案）、「缺失」才落到本函数——此处
  // 若用无引号旧文案，两形态字节不同，探测面复活。
  const visible = await canViewTaskFeedback(deps.collaborationContext, {
    actor: requestPrincipalOf<Actor>(c),
    taskId,
  })
  if (!visible) throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
}
