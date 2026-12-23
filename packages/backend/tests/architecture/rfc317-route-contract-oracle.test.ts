// RFC-317 T52 · findings TP-01 —— 契约登记与挂载的接口两个方向都相等，问的是**组好的应用**。
//
// 原来的做法是用正则扫源码找路由（`api-contract-coverage.test.ts` 的那一半，RFC-735 删去）。正则要求 `path: '<字面量>'`，计算
// 出来的路径整族看不见：研发配置的六路由家族用 `path: cfg.base` 注册、挂了五次，四十来个端点从未进入视野，而盲点自查同样看不见
// 它们，一直报“全部已注册”。`allRouteMeta()` 是框架实际持有的声明表，计算路径、helper 挂载与文件的位置都逃不掉。
//
// 缺契约的端点写成**只减不增**的账本。

import { describe, expect, test } from 'bun:test'
import { allRouteMeta } from '@/platform/http/routeRegistry'
import { buildContractHarness } from '../contracts/harness'
import { ENDPOINTS } from '../contracts/registry'

/**
 * 挂载了、但 `tests/contracts/registry.ts` 里没有契约条目的端点。
 *
 * **只减不增**：新增一条 ⇒ 红（新路由必须带契约）；补上一条却不销账 ⇒ 也红
 * （差额会变成下一个人的免费槽位）。
 *
 * 成因高度集中：研发配置的六路由通用家族被挂了 5 次，每次带一对 ACL 端点，当年的扫描看不见计算出来的路径。
 */
const ENDPOINTS_WITHOUT_CONTRACT: readonly string[] = [
  'GET /api/code/action-templates',
  'GET /api/code/action-templates/:id',
  'GET /api/code/action-templates/:id/acl',
  'GET /api/code/automation-policies',
  'GET /api/code/automation-policies/:id',
  'GET /api/code/automation-policies/:id/acl',
  'GET /api/code/digital-employees',
  'GET /api/code/digital-employees/:id',
  'GET /api/code/digital-employees/:id/acl',
  'GET /api/code/verification-profiles',
  'GET /api/code/verification-profiles/:id',
  'GET /api/code/verification-profiles/:id/acl',
  'GET /api/integrations/development-adapters',
  'GET /api/integrations/development-adapters/:id',
  'GET /api/integrations/development-adapters/:id/acl',

  'POST /api/code/action-templates',
  'POST /api/code/action-templates/:id/archive',
  'POST /api/code/action-templates/:id/publish',
  'POST /api/code/automation-policies',
  'POST /api/code/automation-policies/:id/archive',
  'POST /api/code/automation-policies/:id/publish',
  'POST /api/code/digital-employees',
  'POST /api/code/digital-employees/:id/archive',
  'POST /api/code/digital-employees/:id/publish',
  'POST /api/code/verification-profiles',
  'POST /api/code/verification-profiles/:id/archive',
  'POST /api/code/verification-profiles/:id/publish',
  'POST /api/digital-employee-types/:typeRef/work-items/:workItemRef/tools/:toolId/publish',
  'POST /api/digital-employee-types/:typeRef/work-items/:workItemRef/tools/:toolId/validate',
  'POST /api/integrations/development-adapters',
  'POST /api/integrations/development-adapters/:id/archive',
  'POST /api/integrations/development-adapters/:id/publish',
  'PUT /api/code/action-templates/:id',
  'PUT /api/code/action-templates/:id/acl',
  'PUT /api/code/automation-policies/:id',
  'PUT /api/code/automation-policies/:id/acl',
  'PUT /api/code/digital-employees/:id',
  'PUT /api/code/digital-employees/:id/acl',
  'PUT /api/code/verification-profiles/:id',
  'PUT /api/code/verification-profiles/:id/acl',
  'PUT /api/integrations/development-adapters/:id',
  'PUT /api/integrations/development-adapters/:id/acl',
]

describe('RFC-317 T52 —— 每个挂载的端点都该有契约条目（运行期预言）', () => {
  test('语料非空：确实取到了框架的声明表（取空即假绿）', async () => {
    await buildContractHarness()
    expect(allRouteMeta().length).toBeGreaterThan(400)
    expect(ENDPOINTS.length).toBeGreaterThan(400)
  })

  test('缺契约的端点与账本**逐条相等**', async () => {
    await buildContractHarness()
    const contracts = new Set(ENDPOINTS.map((entry) => `${entry.method} ${entry.path}`))
    const uncovered = allRouteMeta()
      .map((meta) => `${meta.method} ${meta.path}`)
      .filter((key) => !contracts.has(key))
      .sort()
    expect(
      uncovered,
      '新挂了一个没有契约条目的端点（去 tests/contracts/registry.ts 补一条），' +
        '或者补上了一条却没把账本一起改小',
    ).toEqual([...ENDPOINTS_WITHOUT_CONTRACT].sort())
  })

  // 反方向：契约写了、应用却没挂。技能来源追溯的路由 2026-09-04 声明、绑定、登记了契约，唯独没有挂上，页面拿了
  // 将近四个月的 404——上面两条只问「挂了的有没有契约」。契约套件自己看不出来：没有凭据的请求在认证处就被拒了，
  // 路由存不存在都是 401。
  test('每条契约都挂着；只在托管部署才有的逐条标在契约上，单机版确实没有它们', async () => {
    const harness = await buildContractHarness()
    const mounted = new Set(harness.app.routes.map((route) => `${route.method} ${route.path}`))
    const missing = ENDPOINTS.filter((entry) => !mounted.has(`${entry.method} ${entry.path}`))
    const keys = (entries: typeof ENDPOINTS) =>
      entries.map((entry) => `${entry.method} ${entry.path}`).sort()
    expect(
      keys(missing),
      '有契约却没有挂上的端点（去 `bootstrap/httpRoutes.ts` 的 `mountApiRoutes` 挂上），或者一条标成 hosted 的契约单机版也有',
    ).toEqual(keys(ENDPOINTS.filter((entry) => entry.hosted === true)))
  })

  test('账本里的每一条**今天确实挂着**（写错路径的条目会永久占坑）', async () => {
    await buildContractHarness()
    const mounted = new Set(allRouteMeta().map((meta) => `${meta.method} ${meta.path}`))
    const phantom = ENDPOINTS_WITHOUT_CONTRACT.filter((entry) => !mounted.has(entry))
    expect(phantom, '账本里有已经不存在的端点——它占着一个永远不会被销的坑').toEqual([])
  })
})
