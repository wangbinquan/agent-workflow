// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-257 T6 — 分流服务集成锁：fan-out（AC-7）/ supersede 与并发互斥（AC-9/
// AC-11）/ 熔断三重置源（AC-10）/ owner 每次触发重校验（AC-13）/ repo 解析含
// unseal 复核（AC-8）/ 行级容错。launch/cancel 经测试接缝注入（真默认 =
// startExecution/cancelExecution 门面，CALL_FACES 源码锁另行覆盖）；
// assertScheduledTargetUsable 走真实现（目标 workflow 建真行）。
//
// RFC-359 AC-6：整份文件跑双引擎——库由 harness 现建（`describeEachProvider`），
// `harness()` 只在那个库上种夹具，不再自建 SQLite 内存库。
import { patchTaskFixture, readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { webhookTriggerContextOf, type CodeHostEvent } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { createUser } from './helpers/userFixture'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { createCodeHostWebhookRoutingDirectory } from '../src/modules/integration/composition'
import { composeWebhookDispatchCore } from '../src/modules/integration/composition/webhookDispatch'
import { createWebhookCachedRepositoryLookup } from '../src/modules/source-control/composition'
import {
  integrationTriggerWebhookAuthorityDependencies,
  scheduledTaskRuntime,
} from './helpers/integrationTriggerResourceBinding'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { composeWebhookPath, type WebhookPath } from './helpers/webhookPath'
import {
  createWebhookDispatcher,
  migrateTriggerRowTemplateToV2,
  parseTriggerRow,
  renderWebhookLaunch,
  type RenderedLaunch,
  type WebhookDispatchDeps,
} from '../src/modules/integration/application/webhookDispatch'
import type { WebhookEndpointRow } from '../src/modules/integration/application/ports/webhookDispatcher'
import { createTaskTriggerQueries } from '@/modules/task-execution/infrastructure/taskTriggerQueries'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const box = createSecretBoxFromKey(Buffer.alloc(32, 9))

/** harness 现建的库；每个用例前由 `seedFixture` 指过来（库本身每个用例被清空回迁移态）。 */
let db: PersistenceDb

function seedFixture(providerHarness: ProviderHarness): void {
  db = providerHarness.db
}

/** What a rendered launch hands to the task launch (the one digital employee case of this file has its own launch). */
function taskPayload(rendered: RenderedLaunch): Record<string, unknown> {
  if (rendered.kind === 'digital-employee') throw new Error('expected a task launch')
  return { ...rendered.payload }
}

const HTTP_URL = 'https://gitlab.example.com/platform/api.git'
const SSH_URL = 'git@gitlab.example.com:platform/api.git'

function ev(overrides: Partial<CodeHostEvent> = {}): CodeHostEvent {
  return {
    provider: 'gitlab',
    eventUuid: ulid(),
    eventType: 'pipeline_failed',
    repoPath: 'platform/api',
    repoHttpUrl: HTTP_URL,
    repoSshUrl: SSH_URL,
    branch: 'feature/x',
    mrIid: '42',
    author: { username: 'aw-bot' },
    pipelineStatus: 'failed',
    raw: { object_kind: 'pipeline' },
    ...overrides,
  }
}

type Harness = {
  db: PersistenceDb
  deps: WebhookDispatchDeps
  /** 生产的投递路径，全用例共用一个 dispatcher（daemon 单例语义：互斥队列在实例内）。 */
  webhooks: WebhookPath
  endpoint: WebhookEndpointRow
  ownerId: string
  workflowId: string
  launched: Array<{
    taskId: string
    kind: string
    fireId: string
    payload: unknown
    triggerContext: unknown
  }>
  canceled: string[]
  launchError: { current: Error | null }
}

async function harness(): Promise<Harness> {
  const owner = await createUser(db, {
    username: 'owner-a',
    displayName: 'Owner A',
    role: 'user',
    password: 'longEnoughPassword',
  })
  const workflowId = ulid()
  const { webhookEndpoints } = tablesOf(db)
  await workflowFixture(db, {
    id: workflowId,
    name: 'audit-wf',
    description: '',
    definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    version: 1,
    ownerUserId: owner.id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await insertOne(db, webhookEndpoints, {
    id: 'ep-1',
    name: 'gitlab',
    provider: 'gitlab',
    urlToken: 'aw_whk_tok1',
    secretEnc: box.seal('s'),
    enabled: true,
  })
  const endpoint = (
    await db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, 'ep-1')).limit(1)
  )[0]!
  const launched: Harness['launched'] = []
  const canceled: string[] = []
  const launchError: Harness['launchError'] = { current: null }
  const deps: WebhookDispatchDeps = {
    ...composeWebhookDispatchCore(
      db,
      createWebhookCachedRepositoryLookup({ db, secretBox: box }),
      scheduledTaskRuntime(db).operations,
      createTaskTriggerQueries(db),
    ),
    ...integrationTriggerWebhookAuthorityDependencies(
      db,
      createIdentityAccessRuntime({ runtimeTests: composeDisabledOwnerRuntimeTests(), db }),
    ),
    getDefaultRuntime: async () => null,
    launch: async (actor, rendered, invoker) => {
      if (launchError.current) throw launchError.current
      if (invoker.type !== 'event') throw new Error('expected Event Center invoker')
      const taskId = ulid()
      // supersede 查询依赖真实 tasks 行（running），fake launch 落一行。
      await taskFixture(db, {
        id: taskId,
        // SQLite 的 `rfc328_tasks_lineage_after_insert` 会补这两列，PostgreSQL 按设计没有
        // 对应触发器——直插 `tasks` 的夹具自己给，两个引擎的物理行才一样。
        executionLineageId: taskId,
        lineageSlotPathJson: JSON.stringify([
          { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
        ]),
        name: 'fired',
        workflowId,
        workflowSnapshot: '{}',
        repoPath: '/repo',
        worktreePath: `/wt/${taskId}`,
        baseBranch: 'main',
        branch: `aw/${taskId}`,
        status: 'running',
        ownerUserId: actor.user.id,
        inputs: '{}',
        startedAt: Date.now(),
        eventSubscriptionId: invoker.eventSubscriptionId,
        eventDeliveryId: invoker.eventDeliveryId,
        triggerContextJson: JSON.stringify(invoker.triggerContext),
      })
      launched.push({
        taskId,
        kind: rendered.kind,
        fireId: invoker.eventDeliveryId,
        payload: taskPayload(rendered),
        // RFC-269 regression: the context must already be part of the launch
        // request. A post-launch UPDATE races scheduler's one-time task read.
        triggerContext: invoker.triggerContext,
      })
      return taskId
    },
    cancel: async (taskId) => {
      canceled.push(taskId)
      await patchTaskFixture(db, { id: taskId }, { status: 'canceled' })
    },
  }
  return {
    db,
    deps,
    webhooks: await composeWebhookPath(db, createWebhookDispatcher(deps)),
    endpoint,
    ownerId: owner.id,
    workflowId,
    launched,
    canceled,
    launchError,
  }
}

async function insertTrigger(
  h: Harness,
  overrides: Partial<PersistenceTables['webhookTriggers']['$inferInsert']> = {},
): Promise<string> {
  const id = overrides.id ?? ulid()
  const { webhookTriggers } = tablesOf(h.db)
  await insertOne(h.db, webhookTriggers, {
    id,
    name: overrides.name ?? '修到绿',
    endpointId: 'ep-1',
    ownerUserId: h.ownerId,
    repoScope: JSON.stringify({ kind: 'prefix', prefix: 'platform/' }),
    eventTypes: JSON.stringify(['pipeline_failed']),
    ignoreUsernames: JSON.stringify(['aw-bot']),
    launchKind: 'workflow',
    launchRefId: h.workflowId,
    launchPayload: JSON.stringify({ inputs: {} }),
    ...overrides,
  })
  return id
}

async function insertReceivedDelivery(h: Harness, event: CodeHostEvent): Promise<string> {
  const id = ulid()
  const { webhookDeliveries } = tablesOf(h.db)
  await insertOne(h.db, webhookDeliveries, {
    id,
    endpointId: 'ep-1',
    eventUuid: event.eventUuid,
    status: 'received',
    eventType: event.eventType,
    repoPath: event.repoPath,
  })
  return id
}

async function dispatchOnce(
  h: Harness,
  event: CodeHostEvent,
  endpointId = h.endpoint.id,
): Promise<string> {
  return await h.webhooks.deliver(endpointId, event)
}

async function firesOf(h: Harness, triggerId?: string) {
  const { webhookTriggerFires } = tablesOf(h.db)
  return h.db
    .select()
    .from(webhookTriggerFires)
    .where(triggerId ? eq(webhookTriggerFires.triggerId, triggerId) : undefined)
}

/** 事件订阅清单里标为 invalid 的规则：id → 原因。 */
async function invalidRules(h: Harness): Promise<Record<string, unknown>> {
  const listed = await createCodeHostWebhookRoutingDirectory(h.db).list()
  return Object.fromEntries(
    listed
      .filter((rule) => rule.state === 'invalid')
      .map((rule) => [
        rule.id,
        (rule.selector.config as { readonly invalidReason?: unknown }).invalidReason,
      ]),
  )
}

async function deliveryStatus(h: Harness, id: string) {
  const { webhookDeliveries } = tablesOf(h.db)
  const row = (
    await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id)).limit(1)
  )[0]
  return [row?.status, row?.statusReason] as const
}

describe('RFC-257 T6 · renderWebhookLaunch（纯装配）', () => {
  const trigger = {
    launchKind: 'workflow' as const,
    launchRefId: 'wf-1',
    payloadTemplate: {
      inputs: {
        mr_ref: { kind: 'event-branch' as const },
        title: {
          kind: 'template' as const,
          template: 'MR {{trigger.webhook.mr_iid}}: {{trigger.webhook.pipeline_status}}',
        },
      },
    },
  }
  test('workflow：git kind 代包 packed JSON、text 模板渲染、repo/ref/name 注入', () => {
    const r = renderWebhookLaunch(trigger, '审计', ev({ mrTitle: 'Fix NPE' }), {
      kind: 'cached',
      cachedRepoId: 'repo-1',
    })
    expect(r.kind).toBe('workflow')
    const p = taskPayload(r)
    expect(p['workflowId']).toBe('wf-1')
    expect(p['name']).toBe('[审计] platform/api!42')
    expect(p['cachedRepoId']).toBe('repo-1')
    expect(p['ref']).toBe('feature/x')
    const inputs = p['inputs'] as Record<string, string>
    expect(JSON.parse(inputs['mr_ref']!)).toEqual({ kind: 'branch', ref: 'feature/x' })
    expect(inputs['title']).toBe('MR 42: failed')
  })
  test('agent：description 插值 + expected 防 ABA 由 launch 层补', () => {
    const r = renderWebhookLaunch(
      {
        launchKind: 'agent',
        launchRefId: 'ag-1',
        payloadTemplate: {
          description: '修 {{trigger.webhook.repo_path}} 的 !{{trigger.webhook.mr_iid}}',
        },
      },
      '修复员',
      ev(),
      { kind: 'url', repoUrl: HTTP_URL },
    )
    const p = taskPayload(r)
    expect(p['agentId']).toBe('ag-1')
    expect(p['description']).toBe('修 platform/api 的 !42')
    expect(p['repoUrl']).toBe(HTTP_URL)
  })

  test('RFC-268：三类目标的 scratch payload 只注入临时空间，不注入事件仓远端字段', () => {
    const cases = [
      {
        launchKind: 'workflow' as const,
        launchRefId: 'wf-1',
        payloadTemplate: {
          inputs: { mr_ref: { kind: 'event-branch' as const } },
          scratch: true as const,
        },
      },
      {
        launchKind: 'agent' as const,
        launchRefId: 'ag-1',
        payloadTemplate: {
          description: '修 {{trigger.webhook.repo_path}}',
          scratch: true as const,
        },
      },
      {
        launchKind: 'workgroup' as const,
        launchRefId: 'wg-1',
        payloadTemplate: { goal: '修 {{trigger.webhook.repo_path}}', scratch: true as const },
      },
    ]
    for (const trigger of cases) {
      const rendered = renderWebhookLaunch(trigger, '临时任务', ev(), { kind: 'scratch' })
      const payload = taskPayload(rendered)
      expect(payload['scratch']).toBe(true)
      if (rendered.kind === 'workflow') {
        const inputs = payload['inputs'] as Record<string, string>
        expect(JSON.parse(inputs['mr_ref']!)).toEqual({ kind: 'branch', ref: 'feature/x' })
      }
      for (const key of [
        'repoUrl',
        'cachedRepoId',
        'repoGroupId',
        'sourceTaskId',
        'ref',
        'workingBranch',
        'autoCommitPush',
      ]) {
        expect(key in payload).toBe(false)
      }
    }
  })
})

describeEachProvider('RFC-257 webhook 分流（双引擎）', (providerHarness) => {
  beforeEach(() => {
    seedFixture(providerHarness)
  })

  describe('RFC-257 T6 · resolveRepoForEvent（AC-8）', () => {
    async function seedCached(db: PersistenceDb, url: string, id = 'cr-1'): Promise<void> {
      const { createHash } = await import('node:crypto')
      const { parseGitUrl, gitUrlCacheKeyWith } = await import('@agent-workflow/shared')
      const sha1 = (s: string) => createHash('sha1').update(s).digest('hex')
      const key = gitUrlCacheKeyWith(parseGitUrl(url)!, sha1)
      const { cachedRepos } = tablesOf(db)
      await insertOne(db, cachedRepos, {
        id,
        urlHash: key.hash,
        urlEnc: box.seal(url),
        urlRedacted: url,
        localPath: `/repos/${id}`,
        lastFetchedAt: Date.now(),
        createdAt: Date.now(),
      })
    }
    test('http 导入的仓命中 http 事件；ssh 导入的仓命中同一事件（双 key）', async () => {
      const h = await harness()
      await seedCached(h.db, HTTP_URL)
      expect(await h.deps.resolveRepo(ev(), h.endpoint, true)).toEqual({
        kind: 'cached',
        cachedRepoId: 'cr-1',
      })
      const { cachedRepos } = tablesOf(h.db)
      // 合一前这半条另起一个内存库；harness 是一个文件一个库，于是改成先撤掉 http 那行再种
      // ssh 那行——解析器按 [repoHttpUrl, repoSshUrl] 顺序查 hash，两行并存时永远是 http 那行
      // 先命中，ssh 这一侧就测不到了。判据本身一格未动。
      await h.db.delete(cachedRepos).where(eq(cachedRepos.id, 'cr-1'))
      await seedCached(h.db, SSH_URL, 'cr-2')
      expect(await h.deps.resolveRepo(ev(), h.endpoint, true)).toEqual({
        kind: 'cached',
        cachedRepoId: 'cr-2',
      })
    })
    test('哈希桶碰撞：unseal 复核 canonical 不等 → 不采纳，落自动注册', async () => {
      const h = await harness()
      const { createHash } = await import('node:crypto')
      const { parseGitUrl, gitUrlCacheKeyWith } = await import('@agent-workflow/shared')
      const sha1 = (s: string) => createHash('sha1').update(s).digest('hex')
      const key = gitUrlCacheKeyWith(parseGitUrl(HTTP_URL)!, sha1)
      const { cachedRepos } = tablesOf(h.db)
      // 伪造碰撞行：hash 与事件仓相同，但封存的真身是另一个仓
      await insertOne(h.db, cachedRepos, {
        id: 'cr-evil',
        urlHash: key.hash,
        urlEnc: box.seal('https://gitlab.example.com/other/repo.git'),
        urlRedacted: 'x',
        localPath: '/repos/cr-evil',
        lastFetchedAt: Date.now(),
        createdAt: Date.now(),
      })
      const r = await h.deps.resolveRepo(ev(), h.endpoint, true)
      expect(r).toEqual({ kind: 'url', repoUrl: HTTP_URL })
    })
    test('未缓存：autoRegister off → unregistered；on → 按端点偏好选 URL', async () => {
      const h = await harness()
      expect(await h.deps.resolveRepo(ev(), h.endpoint, false)).toEqual({
        kind: 'unregistered',
      })
      expect(await h.deps.resolveRepo(ev(), { preferredCloneProtocol: 'ssh' }, true)).toEqual({
        kind: 'url',
        repoUrl: SSH_URL,
      })
    })

    // RFC-287 G5 / T14 实现门 —— webhook 是 `file://` 的第三条绕过通道，也是最隐蔽的
    // 一条：事件 schema 对两个仓库 URL 只做「非空字符串」校验，而 workflow 分支把
    // payload 用 `as unknown as StartTask` **强转**直接交给 executor，`StartTaskSchema`
    // 那道 refine 全程没被执行过。于是一个签名正确、repoPath 匹配规则、
    // `project.git_http_url` 为 `file:///…` 的事件，就能让平台去跑本机路径。
    //
    // 判在自动注册这一步，因为它是「事件 URL 变成启动 spec」的唯一入口——三个
    // spaceFields 站点都从它取值。收场复用既有的 `unregistered`：那条路已有完整的
    // 可见处置（launchGuard.failed + `skipped-repo-unregistered` 落 fire 记录）。
    test('RFC-287 G5：file:// 事件不得被自动注册（两种协议偏好都拒）', async () => {
      const h = await harness()
      const fileEv = ev({
        repoHttpUrl: 'file:///srv/private/repo',
        repoSshUrl: 'file:///srv/private/repo',
      })
      expect(await h.deps.resolveRepo(fileEv, h.endpoint, true)).toEqual({
        kind: 'unregistered',
      })
      expect(await h.deps.resolveRepo(fileEv, { preferredCloneProtocol: 'ssh' }, true)).toEqual({
        kind: 'unregistered',
      })
    })

    test('RFC-287 G5：只有被选中的那个 URL 是 file:// 才拒（另一个协议仍可用）', async () => {
      // 端点偏好 http 且 http 是 file:// → 拒；偏好 ssh 时选到的是合法 ssh → 照常注册。
      // 这条防的是「一刀切按 repoPath 拒」——那会把只有一侧被污染的正常仓也误伤。
      const h = await harness()
      const mixed = ev({ repoHttpUrl: 'file:///srv/private/repo', repoSshUrl: SSH_URL })
      expect(await h.deps.resolveRepo(mixed, { preferredCloneProtocol: 'http' }, true)).toEqual({
        kind: 'unregistered',
      })
      expect(await h.deps.resolveRepo(mixed, { preferredCloneProtocol: 'ssh' }, true)).toEqual({
        kind: 'url',
        repoUrl: SSH_URL,
      })
    })
  })

  describe('RFC-257 T6 · dispatch 集成', () => {
    test('fan-out：两触发器命中 → 两 launched fires、fireId 与 tasks 行对上、delivery=matched（AC-7）', async () => {
      const h = await harness()
      const t1 = await insertTrigger(h)
      const t2 = await insertTrigger(h, { name: '第二个' })
      const deliveryId = await dispatchOnce(h, ev())
      expect(await deliveryStatus(h, deliveryId)).toEqual(['matched', null])
      const fires = await firesOf(h)
      expect(fires.map((f) => f.outcome)).toEqual(['launched', 'launched'])
      expect(new Set(fires.map((f) => f.triggerId))).toEqual(new Set([t1, t2]))
      expect(h.launched.length).toBe(2)
      for (const launch of h.launched) {
        expect(launch.triggerContext).toMatchObject({
          trigger: {
            webhook: {
              repo_path: 'platform/api',
              mr_iid: '42',
            },
          },
        })
        expect(launch.triggerContext).not.toHaveProperty('event_json')
      }
      // invoker 的 fireId = fires 行 id；tasks 行 stamped（AC-18 归属链）
      for (const fire of fires) {
        const task = (await readTaskFixtures(h.db, { eventDeliveryId: fire.id }, { limit: 1 }))[0]
        expect(task?.eventSubscriptionId).toContain(`route:${fire.triggerId}:`)
        expect(fire.taskId).toBe(task?.id ?? '')
      }
    })

    test('零命中 → ignored(no-trigger-matched)；异 endpoint 触发器不参与', async () => {
      const h = await harness()
      const { webhookEndpoints } = tablesOf(h.db)
      await insertOne(h.db, webhookEndpoints, {
        id: 'ep-2',
        name: 'other',
        provider: 'gitlab',
        urlToken: 'aw_whk_tok2',
        secretEnc: box.seal('s2'),
        enabled: true,
      })
      await insertTrigger(h, { endpointId: 'ep-2' }) // 别的端点
      await insertTrigger(h, { eventTypes: JSON.stringify(['push']) }) // 类型不符
      const deliveryId = await dispatchOnce(h, ev())
      expect(await deliveryStatus(h, deliveryId)).toEqual(['ignored', 'no-trigger-matched'])
      expect((await firesOf(h)).length).toBe(0)
    })

    test('supersede：同流旧任务未终态 → cancel + supersededTaskId；跨流不误杀（AC-9）', async () => {
      const h = await harness()
      const t = await insertTrigger(h)
      await dispatchOnce(h, ev()) // !42 第一轮 → task A
      const taskA = h.launched[0]!.taskId
      // 手动把 A 恢复成 running（fake cancel 会置 canceled；此时还没被 cancel）
      await dispatchOnce(h, ev({ mrIid: '43' })) // 不同 MR：不同流，不得取消 A
      expect(h.canceled).toEqual([])
      await dispatchOnce(h, ev()) // !42 第二轮 → 取消 A
      expect(h.canceled).toEqual([taskA])
      const fires = await firesOf(h, t)
      const secondRound = fires.filter((f) => f.streamKey === 'platform/api|mr:42')
      expect(secondRound.map((f) => f.supersededTaskId)).toEqual([null, taskA])
    })

    test('熔断：bot 连发达到上限 → skipped-circuit-open；人类事件重置（AC-10）', async () => {
      const h = await harness()
      const t = await insertTrigger(h, { maxConsecutiveFires: 2 })
      await dispatchOnce(h, ev()) // 1
      await dispatchOnce(h, ev()) // 2 = 上限
      const d3 = await dispatchOnce(h, ev()) // 第 3 次 → open
      expect(await deliveryStatus(h, d3)).toEqual(['matched', null]) // fire 记录在 fires
      let fires = await firesOf(h, t)
      expect(fires.map((f) => f.outcome)).toEqual(['launched', 'launched', 'skipped-circuit-open'])
      // 人类作者的同流事件 → 清零重计 → launched
      await dispatchOnce(h, ev({ author: { username: 'dev-a' } }))
      fires = await firesOf(h, t)
      expect(fires[3]?.outcome).toBe('launched')
      const { webhookTriggerStreams } = tablesOf(h.db)
      const stream = (
        await h.db
          .select()
          .from(webhookTriggerStreams)
          .where(
            and(
              eq(webhookTriggerStreams.triggerId, t),
              eq(webhookTriggerStreams.streamKey, 'platform/api|mr:42'),
            ),
          )
      )[0]
      expect(stream?.consecutiveFires).toBe(1) // 清零后 +1
    })

    test('同流并发：两 dispatch 并发 → 互斥串行，后到者 supersede 先到者（AC-11）', async () => {
      const h = await harness()
      await insertTrigger(h)
      const [d1, d2] = await Promise.all([dispatchOnce(h, ev()), dispatchOnce(h, ev())])
      expect(await deliveryStatus(h, d1)).toEqual(['matched', null])
      expect(await deliveryStatus(h, d2)).toEqual(['matched', null])
      const fires = await firesOf(h)
      expect(fires.map((f) => f.outcome)).toEqual(['launched', 'launched'])
      // 串行化下第二个 fire 必须看见并取消第一个的任务 —— 无互斥时两者都查不到
      // 对方（check-then-act 交错），此断言红。
      expect(h.canceled).toEqual([h.launched[0]!.taskId])
      const alive = await readTaskFixtures(h.db, { status: 'running' })
      expect(alive.length).toBe(1) // 每流至多一个活任务
    })

    test('owner 失效 → skipped-owner-invalid；目标 workflow 不可用同码（AC-13）', async () => {
      const h = await harness()
      const t = await insertTrigger(h)
      const { users } = tablesOf(h.db)
      await h.db.update(users).set({ status: 'disabled' }).where(eq(users.id, h.ownerId))
      await dispatchOnce(h, ev())
      let fires = await firesOf(h, t)
      expect(fires[0]?.outcome).toBe('skipped-owner-invalid')
      // 恢复 owner、指向不存在的 workflow → assertScheduledTargetUsable 拒绝
      await h.db.update(users).set({ status: 'active' }).where(eq(users.id, h.ownerId))
      const t2 = await insertTrigger(h, { launchRefId: 'missing-wf', name: '坏目标' })
      await dispatchOnce(h, ev())
      fires = await firesOf(h, t2)
      expect(fires[0]?.outcome).toBe('skipped-owner-invalid')
      expect(fires[0]?.error).toBeTruthy()
    })

    test('autoRegister off + 未缓存 → skipped-repo-unregistered', async () => {
      const h = await harness()
      const t = await insertTrigger(h, { autoRegisterRepos: false })
      await dispatchOnce(h, ev())
      expect((await firesOf(h, t))[0]?.outcome).toBe('skipped-repo-unregistered')
    })

    test('RFC-268：scratch 在未缓存事件仓上仍启动；坏行 autoRegister=true 也不得回落仓库解析', async () => {
      const h = await harness()
      let repoResolveCalls = 0
      h.deps.resolveRepo = async () => {
        repoResolveCalls += 1
        throw new Error('scratch must bypass repo resolution')
      }
      const t = await insertTrigger(h, {
        launchPayload: JSON.stringify({ inputs: {}, scratch: true }),
        // 模拟历史/手工篡改坏行：dispatch 的纵深保护仍必须以 scratch 为准。
        autoRegisterRepos: true,
      })
      await dispatchOnce(h, ev())
      expect((await firesOf(h, t))[0]?.outcome).toBe('launched')
      const payload = h.launched[0]?.payload as Record<string, unknown>
      expect(payload['scratch']).toBe(true)
      expect('repoUrl' in payload).toBe(false)
      expect('cachedRepoId' in payload).toBe(false)
      expect('ref' in payload).toBe(false)
      expect(repoResolveCalls).toBe(0)
    })

    test('RFC-268：scratch 继续复用同一 stream 的 supersede 与 circuit', async () => {
      const h = await harness()
      let repoResolveCalls = 0
      h.deps.resolveRepo = async () => {
        repoResolveCalls += 1
        throw new Error('scratch must bypass repo resolution')
      }
      const t = await insertTrigger(h, {
        launchPayload: JSON.stringify({ inputs: {}, scratch: true }),
        autoRegisterRepos: false,
        maxConsecutiveFires: 2,
      })

      await dispatchOnce(h, ev())
      const firstTaskId = h.launched[0]!.taskId
      await dispatchOnce(h, ev())
      await dispatchOnce(h, ev())

      const fires = await firesOf(h, t)
      expect(fires.map((fire) => fire.outcome)).toEqual([
        'launched',
        'launched',
        'skipped-circuit-open',
      ])
      expect(fires.map((fire) => fire.streamKey)).toEqual([
        'platform/api|mr:42',
        'platform/api|mr:42',
        'platform/api|mr:42',
      ])
      expect(fires[1]?.supersededTaskId).toBe(firstTaskId)
      expect(h.canceled).toEqual([firstTaskId])
      expect(repoResolveCalls).toBe(0)
    })

    test('RFC-268：排队期间切换空间不会把旧 payload 与新 auto-register 混成一代', async () => {
      const h = await harness()
      const originalLaunch = h.deps.launch!
      let releaseFirst!: () => void
      let firstEntered!: () => void
      const firstBlocked = new Promise<void>((resolve) => {
        firstEntered = resolve
      })
      const firstRelease = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let launchCalls = 0
      h.deps.launch = async (...args) => {
        launchCalls += 1
        if (launchCalls === 1) {
          firstEntered()
          await firstRelease
        }
        return originalLaunch(...args)
      }
      const autoRegisterSeen: boolean[] = []
      h.deps.resolveRepo = async (_event, _endpoint, autoRegister) => {
        autoRegisterSeen.push(autoRegister)
        return { kind: 'url', repoUrl: HTTP_URL }
      }
      // 每条投递先读一次规则行（matched snapshot），进队后再读一次复查；第三次读 = 第二条
      // 投递拿到自己的 snapshot、随即排在第一条后面。
      const persistence = h.deps.persistence
      let ruleReads = 0
      let secondMatched!: () => void
      const secondQueued = new Promise<void>((resolve) => {
        secondMatched = resolve
      })
      h.deps.persistence = {
        ...persistence,
        getTrigger: async (id) => {
          const row = await persistence.getTrigger(id)
          ruleReads += 1
          if (ruleReads === 3) secondMatched()
          return row
        },
      }

      const rule = await insertTrigger(h, { autoRegisterRepos: true })
      const first = dispatchOnce(h, ev())
      await firstBlocked
      const second = dispatchOnce(h, ev())
      await secondQueued

      const { webhookTriggers } = tablesOf(h.db)
      // 第二条投递在队列中等待时规则切到 scratch，证明它仍完整执行旧的 event-repo 一代。
      await h.db
        .update(webhookTriggers)
        .set({
          launchPayload: JSON.stringify({ inputs: {}, scratch: true }),
          autoRegisterRepos: false,
        })
        .where(eq(webhookTriggers.id, rule))
      releaseFirst()
      await Promise.all([first, second])

      expect(autoRegisterSeen).toEqual([true, true])
      expect(h.launched).toHaveLength(2)
      const secondPayload = h.launched[1]!.payload as Record<string, unknown>
      expect(secondPayload['repoUrl']).toBe(HTTP_URL)
      expect('scratch' in secondPayload).toBe(false)
    })

    test('launch 抛错 → launch-failed + 观测列 consecutive_failures 累加', async () => {
      const h = await harness()
      const t = await insertTrigger(h)
      h.launchError.current = new Error('repo-fetch-failed: gateway down')
      await dispatchOnce(h, ev())
      expect((await firesOf(h, t))[0]?.outcome).toBe('launch-failed')
      const { webhookTriggers } = tablesOf(h.db)
      const row = (
        await h.db.select().from(webhookTriggers).where(eq(webhookTriggers.id, t)).limit(1)
      )[0]
      expect(row?.lastStatus).toBe('failed')
      expect(row?.consecutiveFailures).toBe(1)
      expect(row?.lastError).toContain('repo-fetch-failed')
      // 恢复后成功 → 清零
      h.launchError.current = null
      await dispatchOnce(h, ev({ author: { username: 'dev-a' } }))
      const row2 = (
        await h.db.select().from(webhookTriggers).where(eq(webhookTriggers.id, t)).limit(1)
      )[0]
      expect(row2?.lastStatus).toBe('launched')
      expect(row2?.consecutiveFailures).toBe(0)
    })

    test('坏 JSON 触发器行被跳过，好行照常（行级容错）', async () => {
      const h = await harness()
      await insertTrigger(h, { repoScope: '{not-json', name: '坏行' })
      const good = await insertTrigger(h, { name: '好行' })
      const deliveryId = await dispatchOnce(h, ev())
      expect(await deliveryStatus(h, deliveryId)).toEqual(['matched', null])
      const fires = await firesOf(h)
      expect(fires.length).toBe(1)
      expect(fires[0]?.triggerId).toBe(good)
    })

    test('v1 模板读时 CAS 迁移为唯一 canonical v2 语法', async () => {
      const h = await harness()
      const id = await insertTrigger(h, {
        launchPayload: JSON.stringify({
          inputs: {
            prompt: { kind: 'template', template: '{{repo_path}} {{trigger.mr_iid}}' },
          },
        }),
        templateSyntaxVersion: 1,
      })
      const { webhookTriggers } = tablesOf(h.db)
      const stored = (
        await h.db.select().from(webhookTriggers).where(eq(webhookTriggers.id, id)).limit(1)
      )[0]!
      const migrated = await migrateTriggerRowTemplateToV2(h.deps.persistence, stored)
      expect(migrated.templateSyntaxVersion).toBe(2)
      expect(JSON.parse(migrated.launchPayload)).toMatchObject({
        inputs: {
          prompt: {
            kind: 'template',
            template: '{{trigger.webhook.repo_path}} {{trigger.webhook.mr_iid}}',
          },
        },
      })
    })

    test('v1/v2 模板引用无效的规则不启动任何任务，在事件订阅清单里标为 invalid 并带原因', async () => {
      const h = await harness()
      const v1 = await insertTrigger(h, {
        launchPayload: JSON.stringify({
          inputs: { prompt: { kind: 'template', template: '{{trigger.nope}}' } },
        }),
        templateSyntaxVersion: 1,
      })
      const v2 = await insertTrigger(h, {
        launchPayload: JSON.stringify({
          inputs: { prompt: { kind: 'template', template: '{{trigger.mr_iid}}' } },
        }),
        templateSyntaxVersion: 2,
      })
      await dispatchOnce(h, ev({ author: { username: 'dev-a' } }))
      expect(h.launched).toHaveLength(0)
      expect(await invalidRules(h)).toEqual({
        [v1]: 'launch-payload-invalid',
        [v2]: 'launch-payload-invalid',
      })
    })

    test('RFC-303：终态保护配置无效的规则不启动任何任务，在事件订阅清单里标为 invalid 并带原因', async () => {
      const h = await harness()
      const triggerId = await insertTrigger(h, {
        eventTypes: JSON.stringify(['mr_opened', 'mr_closed']),
        ignoreUsernames: '[]',
        cancelOnMrTerminal: true,
      })
      const event = ev({
        eventType: 'mr_opened',
        projectId: '77',
        mrIid: '42',
        author: { username: 'human' },
      })
      await dispatchOnce(h, event)
      expect(h.launched).toHaveLength(0)
      expect(await invalidRules(h)).toEqual({ [triggerId]: 'terminal-policy-invalid' })
    })

    test('parseTriggerRow：四列逐列容错原因', async () => {
      const h = await harness()
      const id = await insertTrigger(h)
      const { webhookTriggers } = tablesOf(h.db)
      const row = (
        await h.db.select().from(webhookTriggers).where(eq(webhookTriggers.id, id)).limit(1)
      )[0]!
      expect(parseTriggerRow(row).ok).toBe(true)
      expect(parseTriggerRow({ ...row, repoScope: 'x' })).toEqual({
        ok: false,
        reason: 'repo-scope-invalid',
      })
      expect(parseTriggerRow({ ...row, eventTypes: '[]' })).toEqual({
        ok: false,
        reason: 'event-types-invalid',
      })
      expect(parseTriggerRow({ ...row, launchPayload: '{"repoUrl":"x"}' })).toEqual({
        ok: false,
        reason: 'launch-payload-invalid',
      })
    })
  })

  // RFC-268 实现门 P2（2026-08-09）翻出的 RFC-257 存量归因错：
  // `assertScheduledTargetUsable` 同时做「目标可用性」与「渲染后 payload·输入校验」，
  // 早期实现把它抛出的**所有**异常记成 skipped-owner-invalid —— 与枚举语义矛盾
  // （launch-failed 才是「owner 有效但启动失败（payload-invalid）」），且 skipped-*
  // 分支不写 lastStatus/lastError、不推进 consecutiveFailures，于是**配错的触发器
  // 永远触不了熔断**。这组测试锁住按错误类别分流后的两侧归属。
  describe('RFC-257 · gate 失败归因（launch-failed vs skipped-owner-invalid）', () => {
    /** 必填 git 输入 + 无分支事件 = 渲染出空 ref，`workflow-inputs-invalid`。 */
    async function gitInputWorkflow(h: Harness): Promise<string> {
      const id = ulid()
      await workflowFixture(h.db, {
        id,
        name: 'git-input-wf',
        description: '',
        definition: JSON.stringify({
          $schema_version: 1,
          inputs: [{ kind: 'git', key: 'repo', label: 'Repo', required: true }],
          nodes: [],
          edges: [],
        }),
        version: 1,
        ownerUserId: h.ownerId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      return id
    }

    test('输入校验失败 → launch-failed，并推进 consecutiveFailures（不再伪报 owner 失效）', async () => {
      const h = await harness()
      const { webhookEndpoints } = tablesOf(h.db)
      await insertOne(h.db, webhookEndpoints, {
        id: 'ep-github',
        name: 'github',
        provider: 'github',
        urlToken: 'aw_whk_github',
        secretEnc: box.seal('s'),
        enabled: true,
      })
      const t = await insertTrigger(h, {
        endpointId: 'ep-github',
        eventTypes: JSON.stringify(['note']),
        launchRefId: await gitInputWorkflow(h),
        launchPayload: JSON.stringify({ inputs: { repo: { kind: 'event-branch' } } }),
      })
      // 无 branch 的事件（GitHub 普通 PR 评论即此形态）：代包渲染出空 ref。
      await dispatchOnce(
        h,
        ev({
          provider: 'github',
          eventType: 'note',
          branch: undefined,
          commentText: '/fix',
          author: { username: 'dev-a' },
        }),
        'ep-github',
      )
      const fires = await firesOf(h, t)
      expect(fires.map((f) => f.outcome)).toEqual(['launch-failed'])
      expect(fires[0]?.error ?? '').toContain('launch inputs failed validation')
      expect(h.launched.length).toBe(0)
      const { webhookTriggers } = tablesOf(h.db)
      const row = (
        await h.db.select().from(webhookTriggers).where(eq(webhookTriggers.id, t)).limit(1)
      )[0]!
      expect(row.lastStatus).toBe('failed')
      expect(row.consecutiveFailures).toBe(1)
      expect(row.lastError ?? '').toContain('launch inputs failed validation')
    })

    test('目标缺失 / 不可见仍是 skipped-owner-invalid，且不推进失败水位', async () => {
      const h = await harness()
      const t = await insertTrigger(h, { launchRefId: ulid() }) // 不存在的 workflow
      await dispatchOnce(h, ev())
      const fires = await firesOf(h, t)
      expect(fires.map((f) => f.outcome)).toEqual(['skipped-owner-invalid'])
      const { webhookTriggers } = tablesOf(h.db)
      const row = (
        await h.db.select().from(webhookTriggers).where(eq(webhookTriggers.id, t)).limit(1)
      )[0]!
      expect(row.consecutiveFailures).toBe(0)
    })
  })

  describe('RFC-310 Event Center WorkStart · Digital Employee', () => {
    test('one EventDelivery starts one Case with exact provenance and records the Case result', async () => {
      const h = await harness()
      const now = Date.now()
      const {
        employeeTypePackages,
        employeeDefinitions,
        employeeDefinitionRevisions,
        webhookDeliveries,
      } = tablesOf(h.db)
      await insertOne(h.db, employeeTypePackages, {
        typeId: 'event-work-start-fixture',
        revision: 1,
        descriptorJson: JSON.stringify({
          workIntakeAuthoring: {
            acceptedKinds: ['body'],
            targetFields: [{ fieldRef: 'repositoryId', required: true }],
          },
        }),
        descriptorDigest: 'event-work-start-fixture',
        state: 'published',
        registeredAt: now,
      })
      await insertOne(h.db, employeeDefinitions, {
        id: 'employee-1',
        name: 'event work-start employee',
        typeId: 'event-work-start-fixture',
        typeRevision: 1,
        configurationJson: '{}',
        currentRevision: 1,
        ownerUserId: h.ownerId,
        visibility: 'private',
        createdAt: now,
        updatedAt: now,
      })
      await insertOne(h.db, employeeDefinitionRevisions, {
        employeeId: 'employee-1',
        revision: 1,
        contentJson: '{}',
        contentDigest: 'event-work-start-definition',
        createdAt: now,
        createdBy: h.ownerId,
      })
      const triggerId = await insertTrigger(h, {
        launchKind: 'digital-employee',
        launchRefId: 'employee-1',
        launchPayload: JSON.stringify({
          intakeKind: 'body',
          target: { repositoryId: '{{trigger.webhook.repo_path}}' },
          body: '修复流水线 {{trigger.webhook.pipeline_id}}',
        }),
        autoRegisterRepos: false,
      })
      const event = ev()
      const deliveryId = await insertReceivedDelivery(h, event)
      await h.db
        .update(webhookDeliveries)
        .set({
          gitlabEventHeader: 'Pipeline Hook',
          bodyJson: JSON.stringify({
            object_kind: 'pipeline',
            user: { username: 'aw-bot' },
            project: {
              path_with_namespace: 'platform/api',
              git_http_url: HTTP_URL,
              git_ssh_url: SSH_URL,
            },
            object_attributes: {
              id: 1001,
              ref: 'feature/x',
              status: 'failed',
              sha: 'abc123',
            },
            merge_request: { iid: 42, source_branch: 'feature/x', target_branch: 'main' },
          }),
        })
        .where(eq(webhookDeliveries.id, deliveryId))
      const starts: unknown[] = []
      const { launch: _testLaunch, ...baseDeps } = h.deps
      const dispatcher = createWebhookDispatcher({
        ...baseDeps,
        launch: async (actor, rendered, invoker) => {
          if (rendered.kind !== 'digital-employee' || invoker.type !== 'event') {
            throw new Error('expected digital employee Event Center launch')
          }
          starts.push({
            employeeId: rendered.refId,
            intake: {
              ...rendered.intake,
              idempotencyKey: `event-delivery:${invoker.eventDeliveryId}`,
            },
            actorUserId: actor.user.id,
            origin: {
              eventSubscriptionId: invoker.eventSubscriptionId,
              eventDeliveryId: invoker.eventDeliveryId,
            },
          })
          return { kind: 'digital-employee', caseId: 'case-1' }
        },
      })
      const dispatch = {
        deliveryId,
        triggerId,
        eventSubscriptionId: 'subscription-1',
        eventDeliveryId: 'event-delivery-1',
        triggerContext: webhookTriggerContextOf(event),
      }
      await dispatcher.dispatchSubscription!(dispatch)
      await dispatcher.dispatchSubscription!(dispatch)

      expect(starts).toEqual([
        {
          employeeId: 'employee-1',
          intake: {
            kind: 'body',
            target: { repositoryId: 'platform/api' },
            body: '修复流水线 1001',
            externalId: null,
            uploads: [],
            idempotencyKey: 'event-delivery:event-delivery-1',
          },
          actorUserId: h.ownerId,
          origin: {
            eventSubscriptionId: 'subscription-1',
            eventDeliveryId: 'event-delivery-1',
          },
        },
      ])
      expect(await firesOf(h, triggerId)).toMatchObject([
        {
          id: 'event-delivery-1',
          outcome: 'launched',
          taskId: null,
          employeeCaseId: 'case-1',
        },
      ])
    })
  })
})
