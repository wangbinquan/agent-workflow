// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-259 — GitHub 全链路端到端（proposal AC-13，镜像 rfc257-webhook-e2e）：
// mock GitHub 的 HMAC 签名 POST 打进真 app（真三段式路由 + 真
// createWebhookDispatcher），只在 launch 处注入 fake（落真 tasks 行）。
// 锁「HTTP 入站（HMAC 验签 + 事件头判别）→ 真 dispatcher → 任务归属列」
// 这条 GitHub 形态的接线，含同 PR 二发 supersede。
import { memoryWebhookDeliverySpool } from './helpers/applicationWorkFixture'
import { createApplicationWork } from '@/platform/background/applicationWork'
import { patchTaskFixture, readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createHmac } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { createUser } from './helpers/userFixture'
import { composeWebhookIngressTransport } from '@/modules/integration/composition/webhookIngress'
import { createWebhookDispatcher } from '../src/modules/integration/application/webhookDispatch'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { composeWebhookDispatchCore } from '../src/modules/integration/composition/webhookDispatch'
import { createWebhookCachedRepositoryLookup } from '../src/modules/source-control/composition'
import { composeWebhookIngressPersistenceFor } from '../src/modules/integration/composition/webhookIngress'
import {
  integrationTriggerWebhookAuthorityDependencies,
  scheduledTaskRuntime,
} from './helpers/integrationTriggerResourceBinding'
import { composeEventCenter, standaloneEventCenterSelections } from './helpers/eventCenter'
import {
  createCodeHostWebhookDeliveryConsumer,
  createCodeHostWebhookRoutingDirectory,
} from '../src/modules/integration/composition'
import { codeHostEventCatalogJson } from '../src/modules/integration/public/events'
import { mountWebhookIngressRoutes } from '../src/modules/integration/inbound/http/webhookIngressRoutes'
import { createTaskTriggerQueries } from '@/modules/task-execution/infrastructure/taskTriggerQueries'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const box = createSecretBoxFromKey(Buffer.alloc(32, 4))
const SECRET = 'gh-e2e-secret'

async function waitFor<T>(fn: () => Promise<T | null>, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v !== null) return v
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise((r) => setTimeout(r, 25))
  }
}

// RFC-359 AC-6：整条链路的装配点（dispatch core / ingress 持久化 / 事件中心 / 路由目录与投递
// 消费者 / 身份运行时）形参都已是中立面，夹具只把库句柄换成 harness 现建的那一个。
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
    id: 'ep-gh',
    name: 'gh',
    provider: 'github',
    urlToken: 'aw_whk_gh_e2e',
    secretEnc: box.seal(SECRET),
    enabled: true,
  })
  await insertOne(db, webhookTriggers, {
    id: 'tr-gh',
    name: '修到绿',
    endpointId: 'ep-gh',
    ownerUserId: owner.id,
    repoScope: JSON.stringify({ kind: 'prefix', prefix: 'acme/' }),
    eventTypes: JSON.stringify(['pipeline_failed']),
    ignoreUsernames: JSON.stringify(['aw-bot']),
    launchKind: 'workflow',
    launchRefId: workflowId,
    launchPayload: JSON.stringify({ inputs: {} }),
  })
  const canceled: string[] = []
  const dispatcher = createWebhookDispatcher({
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
      if (invoker.type !== 'event') throw new Error('bad invoker')
      if (rendered.kind === 'digital-employee') throw new Error('expected a task launch')
      const taskId = ulid()
      await taskFixture(db, {
        id: taskId,
        name: rendered.payload.name,
        workflowId,
        workflowSnapshot: '{}',
        repoPath: '/repo',
        worktreePath: `/wt/${taskId}`,
        baseBranch: 'main',
        branch: `aw/${taskId}`,
        status: 'running',
        launchOrigin: 'event',
        ownerUserId: actor.user.id,
        inputs: '{}',
        startedAt: Date.now(),
        eventSubscriptionId: invoker.eventSubscriptionId,
        eventDeliveryId: invoker.eventDeliveryId,
        triggerContextJson: JSON.stringify(invoker.triggerContext),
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
      webhookDispatcher: dispatcher,
    }),
  )
  return { db, app, canceled, ownerId: owner.id }
}

/** workflow_run failure（GitHub Actions 修到绿的入口事件；同仓 PR #42）。 */
function workflowRunFailed(delivery: string): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify({
    action: 'completed',
    workflow_run: {
      id: 9001,
      head_branch: 'feature/x',
      head_sha: 'abc123',
      conclusion: 'failure',
      actor: { login: 'aw-bot' },
      pull_requests: [
        { number: 42, head: { ref: 'feature/x', sha: 'abc123' }, base: { ref: 'main', sha: 'z' } },
      ],
    },
    repository: {
      full_name: 'acme/api',
      clone_url: 'https://github.com/acme/api.git',
      ssh_url: 'git@github.com:acme/api.git',
    },
    sender: { login: 'aw-bot' },
  })
  return {
    body,
    headers: {
      'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET)
        .update(Buffer.from(body, 'utf8'))
        .digest('hex')}`,
      'x-github-event': 'workflow_run',
      'x-github-delivery': delivery,
    },
  }
}

describeEachProvider('RFC-259 · GitHub webhook 全链路（双引擎）', (harness) => {
  describe('RFC-259 · GitHub HTTP 入站 → 真分发器 → 任务行（全链路 AC-13）', () => {
    test('workflow_run failure 落任务；第二发 supersede 第一发；归属列成链', async () => {
      const h = await seedFixture(harness)
      const first = workflowRunFailed('guid-e2e-1')
      const res = await h.app.request('/webhooks/github/aw_whk_gh_e2e', {
        method: 'POST',
        headers: first.headers,
        body: first.body,
      })
      expect(res.status).toBe(200)
      const { deliveryId } = (await res.json()) as { deliveryId: string }

      const fire = await waitFor(async () => {
        const { webhookTriggerFires } = tablesOf(h.db)
        const rows = await h.db
          .select()
          .from(webhookTriggerFires)
          .where(eq(webhookTriggerFires.deliveryId, deliveryId))
        return rows[0] ?? null
      })
      expect({ outcome: fire.outcome, error: fire.error }).toEqual({
        outcome: 'launched',
        error: null,
      })
      expect(fire.streamKey).toBe('acme/api|mr:42') // PR number 维度（fork 空数组时才落 branch）
      const { webhookDeliveries, webhookTriggerFires } = tablesOf(h.db)
      const delivery = (
        await h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId))
      )[0]
      expect(delivery?.status).toBe('matched')
      expect(delivery?.gitlabEventHeader).toBe('workflow_run') // D8：provider 原始事件头
      const task = (await readTaskFixtures(h.db, { id: fire.taskId ?? '' }, { limit: 1 }))[0]
      expect(task?.launchOrigin).toBe('event')
      expect(task?.eventSubscriptionId).toBeTruthy()
      expect(task?.eventDeliveryId).toBe(fire.id)
      expect(task?.ownerUserId).toBe(h.ownerId)
      expect(task?.name).toBe('[修到绿] acme/api!42')

      const second = workflowRunFailed('guid-e2e-2')
      const res2 = await h.app.request('/webhooks/github/aw_whk_gh_e2e', {
        method: 'POST',
        headers: second.headers,
        body: second.body,
      })
      expect(res2.status).toBe(200)
      const { deliveryId: secondDeliveryId } = (await res2.json()) as { deliveryId: string }
      // Cancellation is visible before the successor insert; wait for its persisted fire receipt.
      const secondFire = await waitFor(async () => {
        const rows = await h.db
          .select()
          .from(webhookTriggerFires)
          .where(eq(webhookTriggerFires.deliveryId, secondDeliveryId))
        return rows[0] ?? null
      })
      expect({ outcome: secondFire.outcome, error: secondFire.error }).toEqual({
        outcome: 'launched',
        error: null,
      })
      expect(h.canceled).toEqual([task?.id ?? '(missing)'])
      const running = await readTaskFixtures(h.db, { status: 'running' })
      expect(running.length).toBe(1) // 每流至多一活任务
    })
  })
})
