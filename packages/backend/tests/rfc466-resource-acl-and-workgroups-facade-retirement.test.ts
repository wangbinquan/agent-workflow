// RFC-466 — 退役 resourceAcl 与 workgroups 兼容 facade（RFC-294 W9-D 第十三步）。
//
// 锁五件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 六个原消费方改取 owner 的合同：collaboration 评审写路径用自己的 `CollaborationTaskRolePolicy`；integration 取 resource-catalog
//    `public/queries`、knowledge-evolution 取 `public/types`；task-execution 的工作流同步两处用 `AgentLaunchResourceOperations.canViewWorkflow`
//    （实现处转交 resource-catalog 的可见性判定）；`services/taskLaunchGate.ts` 只留生产在用的快照校验。
// ③ resource-catalog `public/queries` 导出的 `isVisibleToAudienceSnapshot` 就是 domain 里那一个（同一个函数对象）；它的入参带受众
//    authority 投影，不经 `public/types` 转出（RFC-294 W0-R：authority 类型不得穿过 public/types）。
// ④ 只剩用例在用的两段代码不在 src：调用闭包预言与完整启动门。
// ⑤ facade 退役后失去模块外消费方的两个 public 符号收回（RFC-294 design §3.3）：intent 的 `canAuditIntentSessions` 落 intent
//    `domain/sessionAudit.ts`，两个调用方都取它；`callEdgeKey` 退出 resource-catalog `public/queries`。
import { describe, expect, test } from 'bun:test'
import type { Permission } from '@agent-workflow/shared'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import * as publicQueries from '@/modules/resource-catalog/public/queries'
import * as publicTypes from '@/modules/resource-catalog/public/types'
import * as resourceAccess from '@/modules/resource-catalog/domain/resourceAccess'
import { canAuditIntentSessions } from '@/modules/intent/domain/sessionAudit'
const SRC = resolve(import.meta.dir, '..', 'src')
const slash = (path: string) => path.split('\\').join('/')
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.[cm]?tsx?$/.test(name) ? [path] : []
  })
}

describe('RFC-466 —— 原消费方改取 owner 的合同', () => {
  test('collaboration 评审写路径用自己的任务角色端口', () => {
    // RFC-685: the admission moved with the review decision into collaboration's application layer; the task role
    // policy is the use case's dependency (no longer a field of the decision's arguments).
    const review = read('modules/collaboration/application/review/reviewDecision.ts')
    expect(review).toContain(
      'const role = taskRolePolicy.resolveTaskRole(actor, ownerUserId, isMember)',
    )
    expect(review).toContain(
      '  const role = assertActingMember(\n    taskRolePolicy,\n    args.actor,\n',
    )
    expect(review).toContain('dependencies.taskRolePolicy,')
    expect(review).not.toMatch(/import \{[^}]*\bresolveTaskRole\b[^}]*\} from/)
    // RFC-687: `review.ts` is deleted; its last family, the dispatch, resolves no role either.
    for (const path of [
      'modules/collaboration/application/review/reviewDispatch.ts',
      'modules/collaboration/infrastructure/review/reviewDispatchStore.ts',
    ])
      expect([path, read(path).includes('resolveTaskRole')]).toEqual([path, false])
  })

  test('integration 取 resource-catalog public/queries、knowledge-evolution 取 public/types', () => {
    expect(read('modules/integration/application/developmentToolConnectionCatalog.ts')).toContain(
      "import { isVisibleToAudienceSnapshot } from '@/modules/resource-catalog/public/queries'",
    )
    expect(read('modules/knowledge-evolution/inbound/http/fusionRoutes.ts')).toContain(
      "import { hasResourceAclBypass } from '@/modules/resource-catalog/public/types'",
    )
  })

  test('public 面导出的两个判定就是 domain 里那一个；受众可见性判定不经 public/types', () => {
    expect(publicQueries.isVisibleToAudienceSnapshot).toBe(
      resourceAccess.isVisibleToAudienceSnapshot,
    )
    expect(publicTypes.hasResourceAclBypass).toBe(resourceAccess.hasResourceAclBypass)
    expect(Object.keys(publicTypes)).not.toContain('isVisibleToAudienceSnapshot')
  })

  test('工作流同步两处经 AgentLaunchResourceOperations.canViewWorkflow，实现转交 resource-catalog 的可见性判定', () => {
    // RFC-681: the sync gate and the preview moved to task-execution's application, in one file.
    const routes = read('modules/task-execution/application/taskRoutes/syncWorkflow.ts')
    expect(routes.split('await dependencies.canViewWorkflow(actor, workflow)').length - 1).toBe(2)
    // RFC-682: the old route file is gone; its successors (factory, read use cases, read adapter, assembly) take none.
    for (const path of [
      'modules/task-execution/application/taskRoutes/taskRouteOperations.ts',
      'modules/task-execution/application/taskRoutes/taskRouteQueries.ts',
      'modules/task-execution/infrastructure/taskRouteReads.ts',
      'modules/task-execution/composition/taskRouteOperations.ts',
    ])
      expect(read(path)).not.toMatch(/\bcanViewResource\(/)
    expect(routes).not.toMatch(/\bcanViewResource\(/)
    expect(
      read('modules/task-execution/application/ports/agentLaunchResourceOperations.ts'),
    ).toContain(
      '  canViewWorkflow(actor: Actor, workflow: AgentLaunchWorkflowAclRow): Promise<boolean>\n',
    )
    // RFC-470: the implementation moved to resource-catalog (it satisfies task-execution's port structurally).
    expect(
      read('modules/resource-catalog/infrastructure/agentLaunchResourceOperations.ts'),
    ).toContain(") => authorization.canViewResource(actor, 'workflow', workflow),")
    expect(read('modules/task-execution/composition/providerRuntime.ts')).toContain(
      'taskRouteLaunchDependencies.agent.resources.canViewWorkflow(actor, workflow)',
    )
  })

  // RFC-470: the snapshot gate moved verbatim to resource-catalog (`services/taskLaunchGate.ts` is deleted).
  test('快照校验门只留生产在用的快照校验', () => {
    const gate = read('modules/resource-catalog/infrastructure/workflowSnapshotLaunchGate.ts')
    expect(gate).toContain('export async function assertWorkflowSnapshotLaunchable(')
    expect(gate).not.toContain('export async function assertWorkflowLaunchable(')
    expect(gate).not.toMatch(/\bcanViewResource\b/)
  })
})

describe('RFC-466 —— 只剩用例在用的代码在用例树里', () => {
  test('旧的调用闭包行走与完整启动门不在 src', () => {
    const productionDefiners = walk(SRC).filter((path) =>
      /export async function (?:freezeCallClosure|assertWorkflowLaunchable)\(/.test(
        readFileSync(path, 'utf8'),
      ),
    )
    expect(productionDefiners.map((path) => slash(relative(SRC, path)))).toEqual([])
  }, 30_000)
})

describe('RFC-466 —— 失去模块外消费方的两个 public 符号收回', () => {
  test('intent 的审计判定只看 intent:audit，两个调用方都取 domain 的这一份', () => {
    expect(canAuditIntentSessions({ permissions: new Set<Permission>(['intent:audit']) })).toBe(
      true,
    )
    expect(canAuditIntentSessions({ permissions: new Set<Permission>() })).toBe(false)
    for (const file of [
      'modules/intent/application/session.ts',
      'modules/intent/inbound/http/intentSessionRoutes.ts',
    ])
      expect([file, read(file)]).toEqual([
        file,
        expect.stringContaining(
          "import { canAuditIntentSessions } from '@/modules/intent/domain/sessionAudit'",
        ),
      ])
    expect(read('modules/resource-catalog/application/resourceDefaults.ts')).not.toContain(
      'canAuditIntentSessions',
    )
  }, 60_000)

  test('callEdgeKey 退出 resource-catalog public/queries（同一个 codec 的其余出口照旧）', () => {
    expect(Object.keys(publicQueries)).not.toContain('callEdgeKey')
    // RFC-477: `parseCallClosure` left with its last outside reader (the trigger preflight moved into resource-catalog).
    expect(Object.keys(publicQueries)).not.toContain('parseCallClosure')
    expect(Object.keys(publicQueries)).toContain('childClosureSubset')
  })
})
