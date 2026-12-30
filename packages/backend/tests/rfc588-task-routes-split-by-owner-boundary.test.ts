// RFC-588 — 任务路由与工作区洞察路由的分工（RFC-294 W9-D）。
//
// 八个洞察端点只在 workspace-insight 的绑定里注册；`/api/tasks/:id/*` 的可见性中间件只在任务路由里注册，Hono 只让它管住后挂的路由，
// 所以 tasks 一步里任务路由必须先挂。把次序反过来，2026-12-23 时没有一条行为用例会红，因此由这里锁住。带负对照。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const BACKEND = resolve(import.meta.dir, '..')
const SRC = join(BACKEND, 'src')

const TASKS = 'modules/task-execution/inbound/http/taskRoutes'
const INSIGHT = 'modules/workspace-insight/inbound/http/taskWorkspaceInsightRoutes'
/**
 * The paths of seven of the eight workspace-insight endpoints (the narrative is read and generated at one path). The eighth,
 * canceling the narrative, takes its path from its shared contract (RFC-743).
 */
const INSIGHT_PATHS = [
  '/api/tasks/:id/structural-diff',
  '/api/tasks/:id/change-narrative',
  '/api/tasks/:id/file-content',
  '/api/tasks/:id/file-symbols',
  '/api/tasks/:id/code-intel',
  '/api/tasks/:id/call-targets',
] as const

/** The `tasks` step body in `bootstrap/httpRoutes.ts`: the arrow function after `tasks: (app: Hono) =>`. */
function tasksStep(text: string): string {
  const start = text.indexOf('tasks: (app: Hono) =>')
  if (start < 0) return ''
  const end = text.indexOf('\n    taskCatalog:', start)
  return text.slice(start, end < 0 ? undefined : end)
}

describe('RFC-588 —— 端点、中间件与挂载顺序', () => {
  test('八个端点只在工作区洞察绑定里注册；可见性中间件只在任务路由里注册', () => {
    const tasks = readFileSync(join(SRC, `${TASKS}.ts`), 'utf8')
    const insight = readFileSync(join(SRC, `${INSIGHT}.ts`), 'utf8')
    for (const path of INSIGHT_PATHS) {
      expect([path, insight.includes(`path: '${path}'`)]).toEqual([path, true])
      expect([path, tasks.includes(`path: '${path}'`)]).toEqual([path, false])
    }
    expect(insight).toContain('registerEndpointRoute(app, cancelChangeNarrativeEndpoint)(')
    expect(tasks).not.toContain('cancelChangeNarrativeEndpoint')
    expect(tasks).not.toContain('/change-narrative')
    expect(tasks).toContain("registerRouteMiddleware(app, '/api/tasks/:id/*'")
    expect(insight).not.toContain('registerRouteMiddleware(')
    expect(insight).not.toContain('app.use(')
  })

  test('bootstrap/httpRoutes.ts 从两个 composition 取挂载函数，tasks 一步里任务路由先挂', () => {
    const text = readFileSync(join(SRC, 'bootstrap/httpRoutes.ts'), 'utf8')
    expect(text).toMatch(
      /\bmountTaskRoutes,\n[\s\S]*?\} from '@\/modules\/task-execution\/composition'/,
    )
    expect(text).toContain(
      "import { mountTaskWorkspaceInsightRoutes } from '@/modules/workspace-insight/composition'",
    )
    const step = tasksStep(text)
    const first = step.indexOf('mountTaskRoutes(app')
    const second = step.indexOf('mountTaskWorkspaceInsightRoutes(app')
    expect([first >= 0, second > first]).toEqual([true, true])
  })

  test('负对照：顺序反过来或少挂一个都会被认出', () => {
    const reversed = tasksStep(
      'tasks: (app: Hono) => {\n      mountTaskWorkspaceInsightRoutes(app, x)\n      mountTaskRoutes(app, x)\n    },\n    taskCatalog: (app: Hono) => y,',
    )
    expect(
      reversed.indexOf('mountTaskWorkspaceInsightRoutes(app') >
        reversed.indexOf('mountTaskRoutes(app'),
    ).toBe(false)
    const missing = tasksStep(
      'tasks: (app: Hono) => mountTaskRoutes(app, x),\n    taskCatalog: (app: Hono) => y,',
    )
    expect(missing.indexOf('mountTaskWorkspaceInsightRoutes(app')).toBe(-1)
  })
})
