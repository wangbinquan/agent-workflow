import { uncheckedRounds } from './helpers/jobOutcomes'
import { memoryWebhookDeliverySpool } from './helpers/applicationWorkFixture'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { taskReadColumns } from '@/modules/task-execution/infrastructure/taskRepositorySql'
import { testReviewMutationQueue } from './helpers/reviewMutationQueue'
import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-257/RFC-310 全链路端到端：HTTP POST → EventRecord → per-rule Delivery
// → source-neutral WorkStart → 真 dispatcher，只在最终 launch 处注入 fake。
//
// RFC-359 AC-6（双引擎）：整条链路的装配点——dispatch core / ingress 持久化 / 事件中心 /
// 路由目录与投递消费者 / 身份运行时 / MR 终态控制的两个持久化端口——形参都已是中立面，
// 夹具只把库句柄换成 harness 现建的那一个。唯一仍是两份实现的是「任务源终止参与者」，
// 按 `harness.capabilities.isolation` 取生产上同一侧的那份（同
// `rfc359-w8-source-termination-conformance` 的姿势），否则 PG 上跑的是 SQLite 那台机器。

import { insertOne } from '@/platform/persistence/singleInsert'
import { afterEach, describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { createHmac } from 'node:crypto'
import { ulid } from 'ulid'
import { findNulTexts } from '@agent-workflow/shared'
import { patchTaskFixture, readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'

import { composeWebhookIngressTransport } from '@/modules/integration/composition/webhookIngress'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import {
  createCodeHostWebhookDeliveryConsumer,
  createCodeHostWebhookRoutingDirectory,
} from '../src/modules/integration/composition'
import { composeWebhookDispatchCore } from '../src/modules/integration/composition/webhookDispatch'
import { createWebhookCachedRepositoryLookup } from '../src/modules/source-control/composition'
import { composeWebhookIngressPersistenceFor } from '../src/modules/integration/composition/webhookIngress'
import { composeMrTerminalControlWithPorts } from '../src/modules/integration/composition/webhookTerminalControl'
import {
  createMrLaunchGuardPersistence,
  createMrTerminalEffectPersistence,
} from '../src/modules/integration/infrastructure/mrTerminalControlPersistence'
import { codeHostEventCatalogJson } from '../src/modules/integration/public/events'
import { composeTaskSourceTermination } from '../src/modules/task-execution/composition/sourceTermination'
import { mountWebhookIngressRoutes } from '../src/modules/integration/inbound/http/webhookIngressRoutes'
import { createWebhookDispatcher } from '../src/modules/integration/application/webhookDispatch'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { composeEventCenter, standaloneEventCenterSelections } from './helpers/eventCenter'
import {
  integrationTriggerWebhookAuthorityDependencies,
  scheduledTaskRuntime,
} from './helpers/integrationTriggerResourceBinding'
import { createUser } from './helpers/userFixture'
import { UserAccessError } from '@/modules/identity-access/domain/userAccessError'
import { testTaskExecutionModule } from './helpers/taskExecutionModule'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { codeHostEventTypeRef } from '@/modules/integration/application/codeHostEvents'
import type { MrTerminalControl } from '@/modules/integration/application/ports/mrTerminalControl'
import { createTaskTriggerQueries } from '@/modules/task-execution/infrastructure/taskTriggerQueries'
import { composeTestIdentityAccess } from './helpers/identityAccessRuntime'

const box = createSecretBoxFromKey(Buffer.alloc(32, 3))
const SECRET = 'e2e-secret'

/** 本用例装出来的 MR 终态控制器；`afterEach` 负责收尾（见 `seedFixture`）。 */
const startedTerminalControls: MrTerminalControl[] = []

async function waitFor<T>(fn: () => Promise<T | null>, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v !== null) return v
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise((r) => setTimeout(r, 25))
  }
}

/**
 * RFC-359 AC-1（第 14 刀）：两个组合根合成一份，两条泳道从此调**同一个** `composeTaskSourceTermination`。
 * 合并之前这里按能力分派（`isolation === 'exclusive'` 即 SQLite）——那条分派现在没有了。
 */
function taskSourceTerminationFor(providerHarness: ProviderHarness) {
  return composeTaskSourceTermination({
    finalizeWithoutDriver: async () => {},
    db: providerHarness.db,
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    runtimeRegistry: testTaskExecutionModule.runtimeRegistry,
    reviewMutationQueue: testReviewMutationQueue,
  })
}

async function seedFixture(providerHarness: ProviderHarness) {
  const db = providerHarness.db
  const owner = await createUser(db, {
    username: 'owner',
    displayName: 'Owner',
    role: 'admin',
    password: 'longEnoughPassword',
  })
  const workflowId = ulid()
  const { webhookEndpoints, webhookTriggers } = tablesOf(db)
  await workflowFixture(db, {
    id: workflowId,
    name: 'fix-wf',
    description: '',
    definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    version: 1,
    ownerUserId: owner.id,
    visibility: 'private',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await insertOne(db, webhookEndpoints, {
    id: 'ep-1',
    name: 'gl',
    provider: 'gitlab',
    urlToken: 'aw_whk_e2e',
    secretEnc: box.seal(SECRET),
    enabled: true,
  })
  await insertOne(db, webhookTriggers, {
    id: 'tr-1',
    name: '修到绿',
    endpointId: 'ep-1',
    ownerUserId: owner.id,
    repoScope: JSON.stringify({ kind: 'prefix', prefix: 'platform/' }),
    eventTypes: JSON.stringify(['pipeline_failed']),
    ignoreUsernames: JSON.stringify(['aw-bot']),
    launchKind: 'workflow',
    launchRefId: workflowId,
    launchPayload: JSON.stringify({ inputs: {} }),
  })
  const canceled: string[] = []
  const failLaunchNames = new Set<string>()
  const accountFailLaunchNames = new Set<string>()
  const terminalControl = composeMrTerminalControlWithPorts({
    persistence: {
      launchGuards: createMrLaunchGuardPersistence(db),
      terminalEffects: createMrTerminalEffectPersistence(db),
    },
    taskTermination: taskSourceTerminationFor(providerHarness),
    rounds: uncheckedRounds(),
  })
  // 后台恢复扫描是 setInterval 驱动的：用例失败时也必须停，否则 PostgreSQL 侧它会在下一个
  // 用例的整库 TRUNCATE 期间继续读表（harness 头注记的 40P01 现场）。
  startedTerminalControls.push(terminalControl)
  await terminalControl.reconcileOnBoot()
  // 真 dispatcher；只在 launch/cancel 处注入（fake launch 落真 tasks 行，
  // 让归属列与 supersede 走真实查询面）。
  const dispatcher = createWebhookDispatcher({
    ...composeWebhookDispatchCore(
      db,
      createWebhookCachedRepositoryLookup({ db, secretBox: box }),
      scheduledTaskRuntime(db).operations,
      createTaskTriggerQueries(db),
    ),
    ...integrationTriggerWebhookAuthorityDependencies(db, composeTestIdentityAccess(db)),
    getDefaultRuntime: async () => null,
    terminalControl,
    launch: async (actor, rendered, invoker) => {
      if (invoker.type !== 'event') throw new Error('expected Event Center invoker')
      if (rendered.kind === 'digital-employee') throw new Error('expected a task launch')
      const renderedName = rendered.payload.name
      if (failLaunchNames.has(renderedName))
        throw new Error(`fixture launch failed: ${renderedName}`)
      if (accountFailLaunchNames.has(renderedName) || accountFailLaunchNames.has('*'))
        throw new UserAccessError(
          'validation',
          'git-identity-email-missing',
          'configure an account email before creating a task',
        )
      const taskId = ulid()
      await taskFixture(db, {
        id: taskId,
        name: renderedName,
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
        // SQLite 的 `rfc328_tasks_lineage_after_insert` 会补这两列，PostgreSQL 按设计没有
        // 对应触发器——直插 `tasks` 的夹具必须自己给，两个引擎的物理行才一样。
        executionLineageId: taskId,
        lineageSlotPathJson: JSON.stringify([
          { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
        ]),
        eventSubscriptionId: invoker.eventSubscriptionId,
        eventDeliveryId: invoker.eventDeliveryId,
        triggerContextJson: JSON.stringify(invoker.triggerContext),
        ...(invoker.sourceTerminationSnapshot === undefined
          ? {}
          : {
              sourceTerminationBinding: invoker.sourceTerminationSnapshot.binding,
              sourceTerminationLaunchRev: invoker.sourceTerminationSnapshot.launchRevision,
              sourceTerminationFence: invoker.sourceTerminationSnapshot.fence,
              sourceTerminationEffectRev: invoker.sourceTerminationSnapshot.effectRevision,
            }),
      })
      return taskId
    },
    cancel: async (taskId) => {
      canceled.push(taskId)
      await patchTaskFixture(db, { id: taskId }, { status: 'canceled' })
    },
  })
  const eventCenter = await composeEventCenter({
    ...standaloneEventCenterSelections(),
    db,
    typePackageDescriptorJsons: [codeHostEventCatalogJson],
    automation: { kind: 'observation-only' },
    routingSubscriptions: createCodeHostWebhookRoutingDirectory(db),
    deliveryConsumers: [createCodeHostWebhookDeliveryConsumer(db, dispatcher)],
  })
  const app = new Hono()
  mountWebhookIngressRoutes(
    app,
    composeWebhookIngressTransport({
      work: createApplicationWork().work,
      spool: memoryWebhookDeliverySpool(),
      webhookIngressPersistence: composeWebhookIngressPersistenceFor(db),
      crewStationEvents: null,
      secretBox: box,
      digitalEmployeeEventCenter: eventCenter,
      webhookTerminalControl: terminalControl,
    }),
  )
  return {
    db,
    app,
    canceled,
    ownerId: owner.id,
    terminalControl,
    failLaunchNames,
    accountFailLaunchNames,
    workflowId,
  }
}

function pipelineFailedBody(uuid: string): { body: string; headers: Record<string, string> } {
  return {
    headers: {
      'x-gitlab-token': SECRET,
      'x-gitlab-event': 'Pipeline Hook',
      'x-gitlab-event-uuid': uuid,
    },
    body: JSON.stringify({
      object_kind: 'pipeline',
      user: { username: 'aw-bot' },
      project: {
        path_with_namespace: 'platform/api',
        git_http_url: 'https://gitlab.example.com/platform/api.git',
        git_ssh_url: 'git@gitlab.example.com:platform/api.git',
      },
      object_attributes: { id: 1, ref: 'feature/x', status: 'failed', sha: 'abc' },
      merge_request: { iid: 42, source_branch: 'feature/x', target_branch: 'main' },
    }),
  }
}

function mergeRequestBody(
  uuid: string,
  action: 'open' | 'close' | 'merge',
): { body: string; headers: Record<string, string> } {
  return {
    headers: {
      'x-gitlab-token': SECRET,
      'x-gitlab-event': 'Merge Request Hook',
      'x-gitlab-event-uuid': uuid,
    },
    body: JSON.stringify({
      object_kind: 'merge_request',
      user: { username: 'author' },
      project: {
        id: 77,
        path_with_namespace: 'platform/api',
        git_http_url: 'https://gitlab.example.com/platform/api.git',
        git_ssh_url: 'git@gitlab.example.com:platform/api.git',
      },
      object_attributes: {
        iid: 42,
        action,
        state: action === 'open' ? 'opened' : action === 'merge' ? 'merged' : 'closed',
        source_branch: 'feature/x',
        target_branch: 'main',
      },
    }),
  }
}

function githubPullRequestBody(
  uuid: string,
  action: 'opened' | 'closed',
  merged = false,
): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify({
    action,
    number: 42,
    repository: {
      id: 77,
      full_name: 'platform/api',
      clone_url: 'https://github.example.com/platform/api.git',
      ssh_url: 'git@github.example.com:platform/api.git',
      html_url: 'https://github.example.com/platform/api',
      owner: { login: 'platform' },
      name: 'api',
      default_branch: 'main',
    },
    pull_request: {
      id: 4242,
      number: 42,
      title: 'Fix everything',
      html_url: 'https://github.example.com/platform/api/pull/42',
      merged,
      head: { ref: 'feature/x', sha: 'abc' },
      base: { ref: 'main' },
    },
    sender: { id: 9, login: 'author' },
  })
  return {
    headers: {
      'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET)
        .update(Buffer.from(body, 'utf8'))
        .digest('hex')}`,
      'x-github-event': 'pull_request',
      'x-github-delivery': uuid,
    },
    body,
  }
}

describeEachProvider('RFC-257 T14 · Webhook 全链路（双引擎）', (harness) => {
  afterEach(async () => {
    for (const control of startedTerminalControls.splice(0, startedTerminalControls.length)) {
      await control.stop()
    }
  })

  describe('RFC-257 T14 · HTTP 入站 → 真分发器 → 任务行（全链路）', () => {
    test('同一 Webhook 命中两条规则：每条订阅独立投递，一条启动失败不吞掉另一条', async () => {
      const h = await seedFixture(harness)
      const {
        webhookTriggers,
        webhookTriggerFires,
        eventRecords,
        eventDeliveries,
        webhookDeliveries,
      } = tablesOf(h.db)
      await insertOne(h.db, webhookTriggers, {
        id: 'tr-2',
        name: '第二处理人',
        endpointId: 'ep-1',
        ownerUserId: h.ownerId,
        repoScope: JSON.stringify({ kind: 'prefix', prefix: 'platform/' }),
        eventTypes: JSON.stringify(['pipeline_failed']),
        ignoreUsernames: JSON.stringify(['aw-bot']),
        launchKind: 'workflow',
        launchRefId: h.workflowId,
        launchPayload: JSON.stringify({ inputs: {} }),
      })
      h.failLaunchNames.add('[修到绿] platform/api!42')

      const incoming = pipelineFailedBody('uuid-multicast')
      const response = await h.app.request('/webhooks/gitlab/aw_whk_e2e', {
        method: 'POST',
        headers: incoming.headers,
        body: incoming.body,
      })
      expect(response.status).toBe(200)
      const { deliveryId } = (await response.json()) as { deliveryId: string }

      const fires = await waitFor(async () => {
        const rows = await h.db
          .select()
          .from(webhookTriggerFires)
          .where(eq(webhookTriggerFires.deliveryId, deliveryId))
        return rows.length === 2 ? rows : null
      })
      expect(fires.map((fire) => fire.outcome).sort()).toEqual(['launch-failed', 'launched'])
      expect(await readTaskFixtures(h.db)).toHaveLength(1)

      const event = (
        await h.db
          .select()
          .from(eventRecords)
          .where(
            and(
              eq(eventRecords.payloadArtifactRef, `webhook-delivery:${deliveryId}`),
              eq(eventRecords.eventTypeId, codeHostEventTypeRef('pipeline_failed').id),
            ),
          )
          .limit(1)
      )[0]
      if (event === undefined) throw new Error('expected immutable EventRecord')
      const deliveries = await waitFor(async () => {
        const rows = await h.db
          .select()
          .from(eventDeliveries)
          .where(eq(eventDeliveries.eventId, event.id))
        return rows.length === 2 && rows.every((row) => row.state === 'accepted') ? rows : null
      })
      expect(new Set(deliveries.map((delivery) => delivery.subscriptionId)).size).toBe(2)
      expect(new Set(deliveries.map((delivery) => delivery.id)).size).toBe(2)
      expect(
        (
          await h.db
            .select()
            .from(webhookDeliveries)
            .where(eq(webhookDeliveries.id, deliveryId))
            .limit(1)
        )[0]?.status,
      ).toBe('matched')
      await h.terminalControl.stop()
    })

    // RFC-746: whoever sends a delivery can change nothing about it, so a NUL in a title is no reason to refuse it. The task
    // it starts gets the title without the character: the page sends such a text back when the task is started again.
    test('a delivery with a NUL in a title starts its task once, and the task is told a title it can hand back', async () => {
      const h = await seedFixture(harness)
      const { headers, body } = pipelineFailedBody('uuid-nul')
      const parsed = JSON.parse(body) as { merge_request: Record<string, unknown> }
      parsed.merge_request['title'] = 'boom\u0000bang'
      const deliver = async () => {
        const response = await h.app.request('/webhooks/gitlab/aw_whk_e2e', {
          method: 'POST',
          headers,
          body: JSON.stringify(parsed),
        })
        expect(response.status).toBe(200)
        return (await response.json()) as Record<string, unknown>
      }
      const { deliveryId } = await deliver()
      const { webhookTriggerFires, webhookDeliveries } = tablesOf(h.db)
      await waitFor(async () => {
        const [fire] = await h.db.select().from(webhookTriggerFires)
        return fire?.outcome === 'launched' ? fire : null
      })
      expect(await deliver()).toMatchObject({ deliveryId, status: 'duplicate' })

      expect(await h.db.select().from(webhookDeliveries)).toHaveLength(1)
      const tasks = await readTaskFixtures(h.db)
      expect(tasks).toHaveLength(1)
      const context = JSON.parse(tasks[0]!.triggerContextJson!) as unknown
      expect(findNulTexts(context)).toEqual([])
      expect(JSON.stringify(context)).toContain('boom\ufffdbang')
      await h.terminalControl.stop()
    })

    test('pipeline_failed 事件落任务；第二发 supersede 第一发；归属列成链', async () => {
      const h = await seedFixture(harness)
      const first = pipelineFailedBody('uuid-e2e-1')
      const res = await h.app.request('/webhooks/gitlab/aw_whk_e2e', {
        method: 'POST',
        headers: first.headers,
        body: first.body,
      })
      expect(res.status).toBe(200)
      const { deliveryId } = (await res.json()) as { deliveryId: string }

      // 异步分发推进到 matched + fires launched + 真 tasks 行
      const fire = await waitFor(async () => {
        const { webhookTriggerFires } = tablesOf(h.db)
        const rows = await h.db
          .select()
          .from(webhookTriggerFires)
          .where(eq(webhookTriggerFires.deliveryId, deliveryId))
        return rows[0] ?? null
      })
      expect(fire.outcome).toBe('launched')
      expect(fire.streamKey).toBe('platform/api|mr:42')
      const { webhookDeliveries, webhookTriggerFires } = tablesOf(h.db)
      const delivery = (
        await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId))
      )[0]
      expect(delivery?.status).toBe('matched')
      const task = (await readTaskFixtures(h.db, { id: fire.taskId ?? '' }, { limit: 1 }))[0]
      expect(task?.webhookTriggerId).toBeNull()
      expect(task?.eventSubscriptionId).not.toBeNull()
      expect(task?.eventDeliveryId).toBe(fire.id)
      expect(task?.ownerUserId).toBe(h.ownerId)
      expect(task?.name).toBe('[修到绿] platform/api!42')

      // 第二发（同 MR）：supersede 取消第一发的任务
      const second = pipelineFailedBody('uuid-e2e-2')
      const res2 = await h.app.request('/webhooks/gitlab/aw_whk_e2e', {
        method: 'POST',
        headers: second.headers,
        body: second.body,
      })
      expect(res2.status).toBe(200)
      const { deliveryId: secondDeliveryId } = (await res2.json()) as { deliveryId: string }
      await waitFor(async () => {
        if (h.canceled.length === 0) return null
        const fires = await h.db
          .select()
          .from(webhookTriggerFires)
          .where(eq(webhookTriggerFires.deliveryId, secondDeliveryId))
        return fires.find((entry) => entry.outcome === 'launched') ?? null
      })
      expect(h.canceled).toEqual([task?.id ?? '(missing)'])
      const running = await readTaskFixtures(h.db, { status: 'running' })
      expect(running.length).toBe(1) // 每流至多一活任务（AC-9/AC-11）
      await h.terminalControl.stop()
    })

    test('RFC-303 protected MR open launches once; close is control-only and durably cancels it', async () => {
      const h = await seedFixture(harness)
      const { webhookTriggers, webhookMrControlEffects, webhookTriggerFires } = tablesOf(h.db)
      const { tasks } = tablesOf(h.db)
      await h.db
        .update(webhookTriggers)
        .set({
          eventTypes: JSON.stringify(['mr_opened']),
          ignoreUsernames: '[]',
          cancelOnMrTerminal: true,
        })
        .where(eq(webhookTriggers.id, 'tr-1'))
      const opened = mergeRequestBody('uuid-open', 'open')
      const openResponse = await h.app.request('/webhooks/gitlab/aw_whk_e2e', {
        method: 'POST',
        headers: opened.headers,
        body: opened.body,
      })
      expect(openResponse.status).toBe(200)
      const openDeliveryId = ((await openResponse.json()) as { deliveryId: string }).deliveryId
      const task = await waitFor(async () => {
        const fire = (
          await h.db
            .select()
            .from(webhookTriggerFires)
            .where(eq(webhookTriggerFires.deliveryId, openDeliveryId))
        )[0]
        if (fire?.taskId === null || fire?.taskId === undefined) return null
        return (
          (
            await h.db
              .select(taskReadColumns(h.db))
              .from(tasks)
              .where(eq(tasks.id, fire.taskId))
              .limit(1)
          )[0] ?? null
        )
      })
      expect(task.sourceTerminationBinding).not.toBeNull()

      const closed = mergeRequestBody('uuid-close', 'close')
      const closeResponse = await h.app.request('/webhooks/gitlab/aw_whk_e2e', {
        method: 'POST',
        headers: closed.headers,
        body: closed.body,
      })
      expect(closeResponse.status).toBe(200)
      const closeDeliveryId = ((await closeResponse.json()) as { deliveryId: string }).deliveryId
      const canceled = await waitFor(async () => {
        const row = (
          await h.db.select(taskReadColumns(h.db)).from(tasks).where(eq(tasks.id, task.id)).limit(1)
        )[0]
        return row?.status === 'canceled' ? row : null
      })
      expect(canceled.sourceTerminationFence).toBe('closed')
      expect(canceled.errorSummary).toContain('已关闭')
      const effect = await waitFor(async () => {
        const row = (
          await h.db
            .select()
            .from(webhookMrControlEffects)
            .where(eq(webhookMrControlEffects.deliveryId, closeDeliveryId))
        )[0]
        return row?.status === 'succeeded' ? row : null
      })
      expect(effect.kind).toBe('fence-closed')
      expect(
        await h.db
          .select()
          .from(webhookTriggerFires)
          .where(eq(webhookTriggerFires.deliveryId, closeDeliveryId)),
      ).toHaveLength(0)
      expect(await readTaskFixtures(h.db)).toHaveLength(1)
      await h.terminalControl.stop()
    })

    // RFC-721: a protected launch that fails on the owner's account (no commit email) records the account error's own
    // code in the launch guard — the code HTTP answers for it — where it recorded the generic `launch-failed` before
    // (RFC-294 design §4.4, review F7). The fire row keeps `launch-failed` and the message.
    test('RFC-721 a protected PR launch failing on the account records the account code in its guard', async () => {
      const h = await seedFixture(harness)
      const { webhookEndpoints, webhookTriggers, webhookTriggerFires, webhookMrLaunchGuards } =
        tablesOf(h.db)
      await h.db
        .update(webhookEndpoints)
        .set({ provider: 'github' })
        .where(eq(webhookEndpoints.id, 'ep-1'))
      await h.db
        .update(webhookTriggers)
        .set({
          eventTypes: JSON.stringify(['mr_opened']),
          ignoreUsernames: '[]',
          cancelOnMrTerminal: true,
        })
        .where(eq(webhookTriggers.id, 'tr-1'))
      h.accountFailLaunchNames.add('*')
      const opened = githubPullRequestBody('guid-open-account', 'opened')
      const response = await h.app.request('/webhooks/github/aw_whk_e2e', {
        method: 'POST',
        headers: opened.headers,
        body: opened.body,
      })
      expect(response.status).toBe(200)
      const { deliveryId } = (await response.json()) as { deliveryId: string }
      const fire = await waitFor(async () => {
        const row = (
          await h.db
            .select()
            .from(webhookTriggerFires)
            .where(eq(webhookTriggerFires.deliveryId, deliveryId))
        )[0]
        return row ?? null
      })
      expect([fire.outcome, fire.error]).toEqual([
        'launch-failed',
        'configure an account email before creating a task',
      ])
      const guard = await waitFor(async () => {
        const row = (
          await h.db
            .select({ status: webhookMrLaunchGuards.status, error: webhookMrLaunchGuards.error })
            .from(webhookMrLaunchGuards)
            .where(eq(webhookMrLaunchGuards.deliveryId, deliveryId))
        )[0]
        return row?.status === 'failed' ? row : null
      })
      expect(guard).toEqual({ status: 'failed', error: 'git-identity-email-missing' })
      await h.terminalControl.stop()
    })

    test('RFC-303 GitHub protected PR open launches once; merged close is control-only', async () => {
      const h = await seedFixture(harness)
      const { webhookEndpoints, webhookTriggers, webhookMrControlEffects, webhookTriggerFires } =
        tablesOf(h.db)
      const { tasks } = tablesOf(h.db)
      await h.db
        .update(webhookEndpoints)
        .set({ provider: 'github' })
        .where(eq(webhookEndpoints.id, 'ep-1'))
      await h.db
        .update(webhookTriggers)
        .set({
          eventTypes: JSON.stringify(['mr_opened']),
          ignoreUsernames: '[]',
          cancelOnMrTerminal: true,
        })
        .where(eq(webhookTriggers.id, 'tr-1'))

      const opened = githubPullRequestBody('guid-open', 'opened')
      const openResponse = await h.app.request('/webhooks/github/aw_whk_e2e', {
        method: 'POST',
        headers: opened.headers,
        body: opened.body,
      })
      expect(openResponse.status).toBe(200)
      const openDeliveryId = ((await openResponse.json()) as { deliveryId: string }).deliveryId
      const task = await waitFor(async () => {
        const fire = (
          await h.db
            .select()
            .from(webhookTriggerFires)
            .where(eq(webhookTriggerFires.deliveryId, openDeliveryId))
        )[0]
        if (fire?.taskId === null || fire?.taskId === undefined) return null
        return (
          (
            await h.db
              .select(taskReadColumns(h.db))
              .from(tasks)
              .where(eq(tasks.id, fire.taskId))
              .limit(1)
          )[0] ?? null
        )
      })
      expect(task.sourceTerminationBinding).toStartWith('st1:')

      const merged = githubPullRequestBody('guid-merged', 'closed', true)
      const mergedResponse = await h.app.request('/webhooks/github/aw_whk_e2e', {
        method: 'POST',
        headers: merged.headers,
        body: merged.body,
      })
      expect(mergedResponse.status).toBe(200)
      const mergedDeliveryId = ((await mergedResponse.json()) as { deliveryId: string }).deliveryId
      const canceled = await waitFor(async () => {
        const row = (
          await h.db.select(taskReadColumns(h.db)).from(tasks).where(eq(tasks.id, task.id)).limit(1)
        )[0]
        return row?.status === 'canceled' ? row : null
      })
      expect(canceled.sourceTerminationFence).toBe('merged')
      expect(canceled.errorSummary).toContain('已合入')
      const effect = await waitFor(async () => {
        const row = (
          await h.db
            .select()
            .from(webhookMrControlEffects)
            .where(eq(webhookMrControlEffects.deliveryId, mergedDeliveryId))
        )[0]
        return row?.status === 'succeeded' ? row : null
      })
      expect(effect.kind).toBe('fence-merged')
      if (task.sourceTerminationBinding === null) throw new Error('expected frozen source binding')
      expect(effect.binding).toBe(task.sourceTerminationBinding)
      expect(
        await h.db
          .select()
          .from(webhookTriggerFires)
          .where(eq(webhookTriggerFires.deliveryId, mergedDeliveryId)),
      ).toHaveLength(0)
      expect(await readTaskFixtures(h.db)).toHaveLength(1)
      await h.terminalControl.stop()
    })
  })
})
