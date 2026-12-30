// RFC-317 T52 · findings TP-01 —— 契约登记与挂载的接口两个方向都相等，问的是**组好的应用**。
//
// 原来的做法是用正则扫源码找路由（`api-contract-coverage.test.ts` 的那一半，RFC-735 删去）。正则要求 `path: '<字面量>'`，计算
// 出来的路径整族看不见：研发配置的六路由家族用 `path: cfg.base` 注册、挂了五次，四十来个端点从未进入视野，而盲点自查同样看不见
// 它们，一直报“全部已注册”。`allRouteMeta()` 是框架实际持有的声明表，计算路径、helper 挂载与文件的位置都逃不掉。
//
// 没有登记的端点写成**只减不增**的账本。
//
// RFC-743 —— 另问两件事：前端要用的新端点，方法、路径、输入与应答写成一份**合同**（`packages/shared/src/api/`），登记引用它，或者写明
// 为什么没有；登记引用的那份合同，就是应用里那条路由绑的那份。此处“登记”指 `registry.ts` 的条目，“合同”指 shared 的那一份。

import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { defineEndpoint, type EndpointContract } from '@agent-workflow/shared/api/endpoint'
import { allRouteMeta } from '@/platform/http/routeRegistry'
import { ENDPOINTS_BEFORE_CONTRACTS } from '../contracts/endpointsBeforeContracts'
import { buildContractHarness } from '../contracts/harness'
import { ENDPOINTS, type EndpointSpec } from '../contracts/registry'

/**
 * 挂载了、但 `tests/contracts/registry.ts` 里没有登记的端点（RFC-743 改名，免得与“没有合同”混淆）。
 *
 * **只减不增**：新增一条 ⇒ 红（新路由必须带登记）；补上一条却不销账 ⇒ 也红
 * （差额会变成下一个人的免费槽位）。条数另写在下面：往这里加一行，要改两处才过，不能拿它绕开登记与合同。
 *
 * 成因高度集中：研发配置的六路由通用家族被挂了 5 次，每次带一对 ACL 端点，当年的扫描看不见计算出来的路径。
 */
const ENDPOINTS_WITHOUT_ENTRY: readonly string[] = [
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
/** Exactly, not at most: a gap left by a shorter list would be room for a new line. */
const ENDPOINTS_WITHOUT_ENTRY_COUNT = 42
/** The same for `contracts/endpointsBeforeContracts.ts`. */
const ENDPOINTS_BEFORE_CONTRACTS_COUNT = 545

const nameOf = (entry: EndpointSpec): string => `${entry.method} ${entry.path}`

const THREE_WAYS =
  '新的“方法加路径”就是新端点，登记里三选一：' +
  '① 前端要用：在 packages/shared/src/api/<后台模块>.ts 写合同，路由用 registerEndpointRoute 登记，这里写 ...ofContract(<合同>)；' +
  "② 前端不用（探针、外部回调、只给 MCP 或命令行）：noContract: { why: 'not-for-frontend', note: '<理由>' }；" +
  "③ 下载、上传、原始字节：noContract: { why: 'not-json', note: '<理由>' }。" +
  '旧端点名单 endpointsBeforeContracts.ts 只减不增：删掉旧端点或给它补了合同，名单与条数一起改小'

/** What the entries leave open about their contracts, against the endpoints that existed before contracts did. */
function contractAnswerGaps(
  entries: readonly EndpointSpec[],
  before: readonly string[],
  beforeCount: number,
): string[] {
  const unanswered = entries
    .filter((entry) => entry.contract === undefined && entry.noContract === undefined)
    .map(nameOf)
  const old = new Set(before)
  return [
    ...unanswered
      .filter((name) => !old.has(name))
      .map((name) => `${name}: neither a contract nor a reason`),
    ...before
      .filter((name) => !unanswered.includes(name))
      .map((name) => `${name}: in the old list, but gone or answered`),
    ...(before.length === beforeCount
      ? []
      : [`the old list has ${before.length} lines, not ${beforeCount}`]),
    ...entries.flatMap((entry) => [
      ...(entry.contract !== undefined && entry.noContract !== undefined
        ? [`${nameOf(entry)}: a contract and a reason for having none`]
        : []),
      ...(entry.noContract !== undefined && entry.noContract.note.trim() === ''
        ? [`${nameOf(entry)}: an empty reason`]
        : []),
      ...(entry.contract !== undefined && entry.happy?.schema !== undefined
        ? [`${nameOf(entry)}: happy.schema next to a contract, which is the schema`]
        : []),
    ]),
  ]
}

/** Entries whose route is not registered with the entry's own contract object. A hosted one is not mounted here. */
function unboundContracts(
  entries: readonly EndpointSpec[],
  routes: ReadonlyArray<{
    readonly method: string
    readonly path: string
    readonly contract?: EndpointContract
  }>,
): string[] {
  const bound = new Map(routes.map((route) => [`${route.method} ${route.path}`, route.contract]))
  return entries
    .filter((entry) => entry.contract !== undefined && entry.hosted !== true)
    .filter((entry) => bound.get(nameOf(entry)) !== entry.contract)
    .map(nameOf)
}

describe('RFC-317 T52 —— 每个挂载的端点都该有登记（运行期预言）', () => {
  test('语料非空：确实取到了框架的声明表（取空即假绿）', async () => {
    await buildContractHarness()
    expect(allRouteMeta().length).toBeGreaterThan(400)
    expect(ENDPOINTS.length).toBeGreaterThan(400)
  })

  test('没有登记的端点与账本**逐条相等**，条数锁死', async () => {
    expect(ENDPOINTS_WITHOUT_ENTRY).toHaveLength(ENDPOINTS_WITHOUT_ENTRY_COUNT)
    await buildContractHarness()
    const registered = new Set(ENDPOINTS.map(nameOf))
    const uncovered = allRouteMeta()
      .map((meta) => `${meta.method} ${meta.path}`)
      .filter((key) => !registered.has(key))
      .sort()
    expect(
      uncovered,
      '新挂了一个没有登记的端点（去 tests/contracts/registry.ts 补一条），' +
        '或者补上了一条却没把账本一起改小',
    ).toEqual([...ENDPOINTS_WITHOUT_ENTRY].sort())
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
    const phantom = ENDPOINTS_WITHOUT_ENTRY.filter((entry) => !mounted.has(entry))
    expect(phantom, '账本里有已经不存在的端点——它占着一个永远不会被销的坑').toEqual([])
  })
})

describe('RFC-743 —— 前端要用的新端点有合同，路由绑的就是那一份', () => {
  test('每条登记都答了：有合同，或写明理由，或在旧端点名单里；名单逐条相等，条数锁死', () => {
    expect(ENDPOINTS_BEFORE_CONTRACTS).toEqual([...ENDPOINTS_BEFORE_CONTRACTS].sort())
    expect(
      contractAnswerGaps(ENDPOINTS, ENDPOINTS_BEFORE_CONTRACTS, ENDPOINTS_BEFORE_CONTRACTS_COUNT),
      THREE_WAYS,
    ).toEqual([])
  })

  test('登记引用的合同就是路由绑的那一份', async () => {
    await buildContractHarness()
    expect(ENDPOINTS.filter((entry) => entry.contract !== undefined).length).toBeGreaterThan(0)
    expect(
      unboundContracts(ENDPOINTS, allRouteMeta()),
      '登记写了合同，路由却是手写的（或绑了另一份）：改用 registerEndpointRoute(app, <合同>)(…)',
    ).toEqual([])
  })

  const contract = defineEndpoint({
    method: 'GET',
    path: '/api/rfc743/new',
    query: null,
    body: null,
    response: z.object({ id: z.string() }),
  })
  const made = { method: 'GET', path: '/api/rfc743/new', contract } as const
  const old: EndpointSpec = { method: 'GET', path: '/api/rfc743/old' }
  const OLD = 'GET /api/rfc743/old'

  test('负对照：没有合同也没有理由、理由为空、两项都有、有合同又写了 schema', () => {
    const gaps = (entry: EndpointSpec) => contractAnswerGaps([old, entry], [OLD], 1)
    const bare = { method: 'POST', path: '/api/rfc743/old' } as const
    // The old path with a new method is a new endpoint.
    expect(gaps(bare)).toEqual(['POST /api/rfc743/old: neither a contract nor a reason'])
    expect(gaps({ ...bare, noContract: { why: 'not-for-frontend', note: 'a probe' } })).toEqual([])
    expect(gaps({ ...bare, noContract: { why: 'not-json', note: ' ' } })).toEqual([
      'POST /api/rfc743/old: an empty reason',
    ])
    expect(gaps(made)).toEqual([])
    expect(gaps({ ...made, happy: { status: 200 } })).toEqual([])
    expect(gaps({ ...made, noContract: { why: 'not-json', note: 'a file' } })).toEqual([
      'GET /api/rfc743/new: a contract and a reason for having none',
    ])
    expect(gaps({ ...made, happy: { schema: z.unknown() } })).toEqual([
      'GET /api/rfc743/new: happy.schema next to a contract, which is the schema',
    ])
  })

  test('负对照：旧端点名单多一行、少一行，或加了一行而条数没改', () => {
    const bare: EndpointSpec = { method: 'GET', path: '/api/rfc743/bare' }
    expect(contractAnswerGaps([old], [OLD, 'GET /api/rfc743/gone'], 2)).toEqual([
      'GET /api/rfc743/gone: in the old list, but gone or answered',
    ])
    expect(contractAnswerGaps([old, bare], [OLD], 1)).toEqual([
      'GET /api/rfc743/bare: neither a contract nor a reason',
    ])
    expect(contractAnswerGaps([old, bare], [OLD, 'GET /api/rfc743/bare'], 1)).toEqual([
      'the old list has 2 lines, not 1',
    ])
    // An old endpoint that got its contract leaves the list.
    expect(contractAnswerGaps([{ ...old, contract }], [OLD], 1)).toEqual([
      `${OLD}: in the old list, but gone or answered`,
    ])
  })

  test('负对照：路由手写、绑了另一份、没有挂上都认得出；只在托管部署挂的跳过', () => {
    const route = { method: 'GET', path: '/api/rfc743/new' }
    const NEW = ['GET /api/rfc743/new']
    expect(unboundContracts([made], [{ ...route, contract }])).toEqual([])
    expect(unboundContracts([made], [route])).toEqual(NEW)
    expect(unboundContracts([made], [{ ...route, contract: { ...contract } }])).toEqual(NEW)
    expect(unboundContracts([made], [])).toEqual(NEW)
    expect(unboundContracts([{ ...made, hosted: true }], [])).toEqual([])
  })
})
