// GET /api/worktree-files/:taskId/* — RFC-005 PR-B T13.
//
// The Reviews UI renders markdown that may reference images by relative path
// (e.g. `![](./img/diagram.png)`). The frontend resolves these to this
// endpoint so the browser can fetch them through the daemon's already
// authenticated channel (token middleware) instead of leaking direct
// filesystem access.
//
// Hardening:
//   - Path traversal: lexical containment check against the task's worktreePath.
//   - Method: GET only.
//   - Range: full file in v1; range requests are not needed for design docs.
//   - Content-Type: derived from extension; unknown → application/octet-stream
//     so the browser doesn't naively render exotic types as HTML.

import { isTaskWorkspaceUnbound } from '@agent-workflow/shared'
import { extname, isAbsolute, resolve, sep } from 'node:path'
import type { Hono } from 'hono'
import type { Actor } from '../../application/ports/actor'
import { requestPrincipalOf } from '@/platform/http/requestPrincipal'
import type {
  TaskWorktreeLocator,
  TaskWorktreeLocation,
} from '../../application/ports/taskWorktreeLocator'
import type {
  BoundedWorkspaceContent,
  WorkspaceReadRequest,
} from '@/modules/source-control/public/types'
import { registerRoute } from '@/platform/http/routeRegistry'
import { NotFoundError, ValidationError } from '@/platform/errors/domainErrors'

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

export interface WorktreeFilesRouteDeps {
  readonly locator: TaskWorktreeLocator
  readonly canViewTask: (actor: Actor, task: TaskWorktreeLocation) => Promise<boolean>
  /** RFC-370 §10 V15: bounded reads of the task's workspace through the
   * selected Source Control content (local files, or a hosted task volume
   * through the platform file API). */
  readonly content: (workspaceRef: string) => {
    read(request: WorkspaceReadRequest): Promise<BoundedWorkspaceContent>
  }
}

/** One bounded read per streamed page (the platform file API's page size). */
const PAGE_BYTES = 1024 * 1024

export function mountWorktreeFilesRoutes(app: Hono, deps: WorktreeFilesRouteDeps): void {
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/worktree-files/:taskId/*',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Stream a worktree file',
    },
    async (c) => {
      const taskId = c.req.param('taskId')
      // The owner supplies the workspace projection used by this legacy route.
      const task = await deps.locator.find(taskId)
      if (task === null) {
        throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
      }
      // RFC-099 (D20): tasks are member-only private. This proxy is NOT under the
      // /api/tasks/:id/* visibility middleware, so it must run its own gate — an
      // RFC-005-era single-user route that never got the multi-user check.
      // RFC-285 B1：不可见与不存在同形 404（字节同上面的 missing 分支）。
      const actor = requestPrincipalOf<Actor>(c)
      if (!(await deps.canViewTask(actor, task))) {
        throw new NotFoundError('task-not-found', `task '${taskId}' not found`)
      }

      // Hono's wildcard match — everything after the taskId segment.
      // c.req.path: "/api/worktree-files/{taskId}/{rel}"
      const prefix = `/api/worktree-files/${taskId}/`
      const path = c.req.path
      let rel = ''
      if (path.startsWith(prefix)) {
        try {
          rel = decodeURIComponent(path.slice(prefix.length))
        } catch {
          throw new ValidationError(
            'worktree-file-invalid-encoding',
            'relative file path has invalid URL encoding',
          )
        }
      }
      if (rel.length === 0) {
        throw new ValidationError(
          'worktree-file-missing-path',
          'relative file path must follow the task id',
        )
      }
      if (isAbsolute(rel)) {
        throw new ValidationError(
          'worktree-file-absolute-path',
          `path '${rel}' must be relative to the worktree`,
        )
      }

      // RFC-287 G7：任务可能**还没有工作树**——仓库准备移到任务行落库之后，准备
      // 窗口内 `worktreePath` 是空串（AC-10 把不变量从「有任务行就有工作树」改成
      // 「`__repo_prep__` 行 done 之后才有」）。
      //
      // 不挡住的话 `resolve('')` 返回的是 **daemon 进程的 cwd**，于是下面那道包含
      // 性检查会以 cwd 为根——一个准备中的任务就成了「读 daemon 工作目录下任意文件」
      // 的入口。G7 之前空串只在物化失败时出现（罕见终态），现在它是**每个**延后
      // 准备任务的正常中间态，暴露面完全不同。
      if (isTaskWorkspaceUnbound(task.worktreePath)) {
        throw new NotFoundError(
          'worktree-not-ready',
          `task '${task.taskId}' has no worktree yet (repository preparation has not completed)`,
        )
      }
      const rootAbs = resolve(task.worktreePath)
      const target = resolve(rootAbs, rel)
      if (!(target === rootAbs || target.startsWith(rootAbs + sep))) {
        throw new ValidationError(
          'worktree-file-escapes-worktree',
          `path '${rel}' resolves outside the task worktree`,
        )
      }

      // RFC-370 §10 V15: the bytes come through Source Control's workspace
      // content port, which owns existence, the regular-file check and symlink
      // containment (same error codes as the former local reads). A hosted task
      // volume is read through the platform file API instead of failing with 404.
      const content = deps.content(task.worktreePath)
      const first = await content.read({ relativeFile: rel, offset: 0, maxBytes: PAGE_BYTES })
      const ext = extname(rel).toLowerCase()
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream'
      let next = first.nextOffset
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            const bytes = Buffer.from(first.content, 'base64')
            if (bytes.length > 0) controller.enqueue(bytes)
            if (next === null) controller.close()
          },
          async pull(controller) {
            if (next === null) return
            try {
              const page = await content.read({
                relativeFile: rel,
                offset: next,
                maxBytes: PAGE_BYTES,
              })
              if (page.size !== first.size) throw new Error('worktree-file-changed-during-read')
              const bytes = Buffer.from(page.content, 'base64')
              if (bytes.length > 0) controller.enqueue(bytes)
              next = page.nextOffset
              if (next === null) controller.close()
            } catch (error) {
              controller.error(error)
            }
          },
        },
        { highWaterMark: 0 },
      )
      // Explicit Cache-Control since these are mutable design doc assets —
      // clients should re-check.
      return new Response(body, {
        headers: {
          'content-type': mime,
          'cache-control': 'no-cache',
          'content-length': String(first.size),
        },
      })
    },
  )

  // Keep the un-suffixed route reachable so the missing-path error is
  // produced via a normal 4xx rather than Hono's default 404.
  registerRoute(
    app,
    {
      method: 'GET',
      path: '/api/worktree-files/:taskId',
      permissions: ['tasks:read'],
      tokenAccess: 'allow',
      summary: 'Worktree file root (rejects, guidance only)',
    },
    () => {
      throw new ValidationError(
        'worktree-file-missing-path',
        'relative file path must follow the task id',
      )
    },
  )
}
