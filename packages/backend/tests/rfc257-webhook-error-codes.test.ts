// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-257 — 路由错误码逐个行为触发（route-error-code-coverage 锁要求每个新
// code 被测试点名——点名的正确姿势是把那条错误路径真的走一遍并断言 code）。
import { patchWorkflowFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { rawExec } from '@/platform/persistence/queryHelpers'
import { registerProviderHttpApplicationLifetime } from './helpers/providerHttpApplication'
import { describe, expect, test } from 'bun:test'
import { useScopedSpy } from './helpers/scopedSpy'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql } from 'drizzle-orm'
import { ulid } from 'ulid'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { createIdentityAccessRuntime } from '../src/modules/identity-access/composition'
import { createUser } from './helpers/userFixture'
import { createSession } from './helpers/auth/sessionStore'
import type { WebhookDispatcher } from '../src/modules/integration/application/ports/webhookDispatcher'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
const openTestApplication = registerProviderHttpApplicationLifetime()

const box = createSecretBoxFromKey(Buffer.alloc(32, 11))

// RFC-359 AC-6 —— 迁到共用双引擎作用域。三处需要动脑的：
//   ① 加密列（`secretEnc`）必须用**作用域装配那一份** secretBox 来封，另建一个新的
//      密钥解出来是乱码（pre-flight 的 ENCRYPTED-FIXTURE）；
//   ② dispatcher 桩经作用域喂给两个组合根——PG 根同轮补了「覆盖 + 能力探测」
//      （plan §5bi），所以两个引擎观察到的是同一件事；
//   ③ dispatch-only 覆盖保留单引擎兼容路径的能力缺失分支。
let currentDispatcher: WebhookDispatcher | undefined
const SCOPE_DISPATCHER: WebhookDispatcher = {
  dispatch: async (...args) => currentDispatcher?.dispatch(...args),
  dispatchSubscription: async (...args) => currentDispatcher?.dispatchSubscription?.(...args),
}

/** 作用域版：库 / 应用 / secretBox 都取作用域现建的那一份。 */
async function scopedHarness(scope: ProviderHttpApplicationScope) {
  const db = scope.harness.db
  const opened = await scope.open()
  const box = opened.secretBox
  currentDispatcher = { dispatch: async () => {}, dispatchSubscription: async () => {} }
  const admin = await createUser(db, {
    username: `root-${ulid().toLowerCase()}`,
    displayName: 'root',
    role: 'admin',
    password: 'longEnoughPassword',
  })
  const { token } = await createSession({ db, userId: admin.id })
  const workflowId = ulid()
  const { webhookEndpoints } = tablesOf(db)
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    description: '',
    definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    version: 1,
    ownerUserId: admin.id,
    visibility: 'private',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await insertOne(db, webhookEndpoints, {
    id: 'ep-1',
    name: 'gl',
    provider: 'gitlab',
    urlToken: 'aw_whk_codes',
    // ENCRYPTED-FIXTURE：必须用**这一份** box（作用域装配应用时用的那个）。
    secretEnc: box.seal('s'),
    enabled: true,
  })
  const call = async (method: string, path: string, body?: unknown) =>
    opened.app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  return {
    db,
    app: opened.app,
    call,
    workflowId,
    endpoints: opened.modules.integration.webhookDeliveryRuntime.endpoints,
  }
}

async function harness(opts?: { unsupportedDispatcher?: boolean }) {
  const db = createInMemoryDb()
  const admin = await createUser(db, {
    username: 'root',
    displayName: 'root',
    role: 'admin',
    password: 'longEnoughPassword',
  })
  const { token } = await createSession({ db, userId: admin.id })
  const dispatcher: WebhookDispatcher = {
    dispatch: async () => {},
    dispatchSubscription: async () => {},
  }
  const workflowId = ulid()
  const { webhookEndpoints } = tablesOf(db)
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    description: '',
    definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    version: 1,
    ownerUserId: admin.id,
    visibility: 'private',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await insertOne(db, webhookEndpoints, {
    id: 'ep-1',
    name: 'gl',
    provider: 'gitlab',
    urlToken: 'aw_whk_codes',
    secretEnc: box.seal('s'),
    enabled: true,
  })
  const app = (
    await openTestApplication(
      { provider: 'sqlite', db },
      {
        token: 'a'.repeat(64),
        opencodeVersion: '1.14.25',
        dbVersion: 1,
        secretBox: box,
        webhookDispatcher: opts?.unsupportedDispatcher ? { dispatch: async () => {} } : dispatcher,
      },
    )
  ).app
  const call = async (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  return { db, app, call, workflowId }
}

async function codeOf(res: Response): Promise<string> {
  return ((await res.json()) as { code: string }).code
}

async function seedDelivery(
  // RFC-359 AC-6：函数体本来就只有普通 insert，这个类型纯属未收敛——收成中立面。
  db: PersistenceDb,
  overrides: Partial<PersistenceTables['webhookDeliveries']['$inferInsert']> = {},
): Promise<string> {
  const id = ulid()
  const { webhookDeliveries } = tablesOf(db)
  await insertOne(db, webhookDeliveries, {
    id,
    endpointId: 'ep-1',
    eventUuid: null,
    status: 'matched',
    bodyJson: JSON.stringify({
      object_kind: 'push',
      ref: 'refs/heads/main',
      user_username: 'u',
      project: {
        path_with_namespace: 'g/r',
        git_http_url: 'https://gl.example.com/g/r.git',
        git_ssh_url: 'git@gl.example.com:g/r.git',
      },
    }),
    ...overrides,
  })
  return id
}

const SCOPE_OPTIONS = {
  token: 'a'.repeat(64),
  opencodeVersion: '1.14.25',
  dbVersion: 1,
  tempPrefix: 'aw-rfc257-codes-',
  webhookDispatcher: SCOPE_DISPATCHER,
} as const

describeEachProviderHttpApplication('RFC-257 · 端点面错误码', SCOPE_OPTIONS, (scope) => {
  test('webhook-endpoint-invalid / webhook-endpoint-not-found / webhook-endpoint-has-triggers', async () => {
    const h = await scopedHarness(scope)
    expect(await codeOf(await h.call('POST', '/api/webhook-endpoints', { nope: 1 }))).toBe(
      'webhook-endpoint-invalid',
    )
    expect(await codeOf(await h.call('GET', '/api/webhook-endpoints/nope'))).toBe(
      'webhook-endpoint-not-found',
    )
    const { webhookTriggers } = tablesOf(h.db)
    await insertOne(h.db, webhookTriggers, {
      id: 'tr-1',
      name: 't',
      endpointId: 'ep-1',
      ownerUserId: 'whoever',
      repoScope: '{"kind":"all"}',
      eventTypes: '["push"]',
      launchKind: 'workflow',
      launchRefId: h.workflowId,
      launchPayload: '{"inputs":{}}',
    })
    expect(await codeOf(await h.call('DELETE', '/api/webhook-endpoints/ep-1'))).toBe(
      'webhook-endpoint-has-triggers',
    )
  })

  test('webhook-endpoint-token-mint-failed：三连 urlToken 冲突的理论路径（256 位随机熵，无法行为触发——显式记载）', () => {
    // routes/webhookEndpoints.ts 的铸造重试穷尽后抛出；构造它需要连续三次
    // randomBytes(32) 碰撞既有 token，实际不可复现。此断言点名该码并锁定其
    // 存在于源码（消失即此测试失去意义，应一并删除）。
    // RFC-284 T28 改锚：端点 CRUD 正体迁 services/webhookEndpoints.ts（路由为薄壳）。
    // RFC-437 改锚：端点服务随 Webhook 家族归入 integration 的 application。
    const src = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'integration',
        'application',
        'webhookEndpoints.ts',
      ),
      'utf8',
    )
    expect(src.includes("'webhook-endpoint-token-mint-failed'")).toBe(true)
  })
})

describeEachProviderHttpApplication('RFC-257 · 触发器面错误码', SCOPE_OPTIONS, (scope) => {
  test('not-found / invalid / kind-immutable / endpoint-immutable / stream-invalid', async () => {
    const h = await scopedHarness(scope)
    expect(await codeOf(await h.call('GET', '/api/webhook-triggers/nope'))).toBe(
      'webhook-trigger-not-found',
    )
    expect(
      await codeOf(
        await h.call('POST', '/api/webhook-triggers', {
          name: 't',
          endpointId: 'ep-1',
          repoScope: { kind: 'all' },
          eventTypes: ['push'],
          launchKind: 'workflow',
          launchRefId: h.workflowId,
          launchPayload: { inputs: { x: { kind: 'template', template: '{{nope}}' } } },
        }),
      ),
    ).toBe('webhook-trigger-invalid')
    const created = await h.call('POST', '/api/webhook-triggers', {
      name: 't',
      endpointId: 'ep-1',
      repoScope: { kind: 'all' },
      eventTypes: ['push'],
      launchKind: 'workflow',
      launchRefId: h.workflowId,
      launchPayload: { inputs: {} },
    })
    const tid = ((await created.json()) as { id: string }).id
    expect(
      await codeOf(await h.call('PUT', `/api/webhook-triggers/${tid}`, { launchKind: 'agent' })),
    ).toBe('webhook-trigger-kind-immutable')
    expect(
      await codeOf(await h.call('PUT', `/api/webhook-triggers/${tid}`, { endpointId: 'other' })),
    ).toBe('webhook-trigger-endpoint-immutable')
    expect(
      await codeOf(await h.call('POST', `/api/webhook-triggers/${tid}/streams/reset`, {})),
    ).toBe('webhook-stream-invalid')
  })

  test('event-automation-rules:override-owner grant/revoke controls cross-owner mutation', async () => {
    const h = await scopedHarness(scope)
    await patchWorkflowFixture(h.db, { id: h.workflowId }, { visibility: 'public' })

    const created = await h.call('POST', '/api/webhook-triggers', {
      name: 'owned-trigger',
      endpointId: 'ep-1',
      repoScope: { kind: 'all' },
      eventTypes: ['push'],
      launchKind: 'workflow',
      launchRefId: h.workflowId,
      launchPayload: { inputs: {} },
    })
    expect(created.status).toBe(201)
    const triggerId = ((await created.json()) as { id: string }).id

    const editor = await createUser(h.db, {
      username: 'trigger-editor',
      displayName: 'Trigger editor',
      role: 'user',
      password: 'longEnoughPassword',
      additionalPermissions: ['event-automation-rules:update'],
    })
    const editorToken = (await createSession({ db: h.db, userId: editor.id })).token
    const edit = (name: string) =>
      h.app.request(`/api/webhook-triggers/${triggerId}`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${editorToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name }),
      })

    expect((await edit('still-denied')).status).toBe(404)

    const identityAccess = createIdentityAccessRuntime({
      db: h.db,
      runtimeTests: composeDisabledOwnerRuntimeTests(),
    })
    const operator = (await identityAccess.localOperator.forUser(SYSTEM_USER_ID))!
    const context = operator.commandContext()
    await identityAccess.updateUserAccess.execute(context, {
      targetUserId: editor.id,
      access: {
        role: 'user',
        additionalPermissions: [
          'event-automation-rules:update',
          'event-automation-rules:override-owner',
        ],
        expectedRevision: 0,
      },
    })
    expect((await edit('granted')).status).toBe(200)

    await identityAccess.updateUserAccess.execute(context, {
      targetUserId: editor.id,
      access: {
        role: 'user',
        additionalPermissions: ['event-automation-rules:update'],
        expectedRevision: 1,
      },
    })
    expect((await edit('revoked')).status).toBe(404)
  })
})

describeEachProviderHttpApplication(
  'RFC-257 · 投递面错误码（replay 的每条拒绝路径）',
  SCOPE_OPTIONS,
  (scope) => {
    test('RFC-303 replay lineage is fail-closed; impossible duplicate result keeps an explicit invariant code', async () => {
      const h = await scopedHarness(scope)
      const broken = await seedDelivery(h.db, { replayedFromDeliveryId: 'missing-root' })
      expect(await codeOf(await h.call('POST', `/api/webhook-deliveries/${broken}/replay`))).toBe(
        'webhook-delivery-replay-lineage-broken',
      )

      // `acceptVerifiedDelivery` excludes explicit replay rows from fact
      // dedupe, so the duplicate-result branch cannot be produced through the
      // public route today. Keep the invariant named and source-locked; if the
      // port later admits replay dedupe, replace this with a behavioral fake.
      // RFC-437: the rule moved with the replay use case into integration application; the
      // duplicate branch is also asserted behaviorally there (rfc437 replay use case test).
      const source = readFileSync(
        resolve(
          import.meta.dir,
          '..',
          'src',
          'modules',
          'integration',
          'application',
          'replayWebhookDelivery.ts',
        ),
        'utf8',
      )
      expect(source).toContain("'webhook-delivery-replay-conflict'")
    })

    test('RFC-303 terminal replay requires the original durable revision and effect', async () => {
      const h = await scopedHarness(scope)
      const terminalBody = JSON.stringify({
        object_kind: 'merge_request',
        event_type: 'merge_request',
        user: { username: 'u' },
        project: {
          id: 77,
          path_with_namespace: 'g/r',
          git_http_url: 'https://gl.example.com/g/r.git',
          git_ssh_url: 'git@gl.example.com:g/r.git',
        },
        object_attributes: {
          iid: 9,
          state: 'closed',
          action: 'close',
          source_branch: 'feature',
          target_branch: 'main',
        },
      })
      const legacy = await seedDelivery(h.db, {
        gitlabEventHeader: 'Merge Request Hook',
        objectKind: 'merge_request',
        eventType: 'mr_closed',
        bodyJson: terminalBody,
        mrStreamRevision: null,
      })
      expect(await codeOf(await h.call('POST', `/api/webhook-deliveries/${legacy}/replay`))).toBe(
        'webhook-terminal-replay-root-unprotected',
      )
      const missingEffect = await seedDelivery(h.db, {
        gitlabEventHeader: 'Merge Request Hook',
        objectKind: 'merge_request',
        eventType: 'mr_closed',
        bodyJson: terminalBody,
        mrStreamRevision: 3,
      })
      expect(
        await codeOf(await h.call('POST', `/api/webhook-deliveries/${missingEffect}/replay`)),
      ).toBe('webhook-terminal-replay-effect-missing')
    })

    test('not-found / rejected-not-replayable / in-flight / body-gone / body-invalid / unsupported / endpoint-not-found / provider-unknown', async () => {
      const h = await scopedHarness(scope)
      expect(await codeOf(await h.call('GET', '/api/webhook-deliveries/nope'))).toBe(
        'webhook-delivery-not-found',
      )
      const rejected = await seedDelivery(h.db, { status: 'rejected' })
      expect(await codeOf(await h.call('POST', `/api/webhook-deliveries/${rejected}/replay`))).toBe(
        'webhook-delivery-rejected-not-replayable',
      )
      const inFlight = await seedDelivery(h.db, { status: 'processing' })
      expect(await codeOf(await h.call('POST', `/api/webhook-deliveries/${inFlight}/replay`))).toBe(
        'webhook-delivery-in-flight',
      )
      const pruned = await seedDelivery(h.db, { bodyJson: null })
      expect(await codeOf(await h.call('POST', `/api/webhook-deliveries/${pruned}/replay`))).toBe(
        'webhook-delivery-body-gone',
      )
      const badJson = await seedDelivery(h.db, { bodyJson: 'not-json{{' })
      expect(await codeOf(await h.call('POST', `/api/webhook-deliveries/${badJson}/replay`))).toBe(
        'webhook-delivery-body-invalid',
      )
      const unsupported = await seedDelivery(h.db, {
        bodyJson: JSON.stringify({
          object_kind: 'release',
          project: { path_with_namespace: 'g/r' },
        }),
      })
      expect(
        await codeOf(await h.call('POST', `/api/webhook-deliveries/${unsupported}/replay`)),
      ).toBe('webhook-delivery-unsupported')
      // endpoint 被删（先清触发器）后 replay → endpoint-not-found
      const orphan = await seedDelivery(h.db, { endpointId: 'ep-gone' })
      expect(await codeOf(await h.call('POST', `/api/webhook-deliveries/${orphan}/replay`))).toBe(
        'webhook-endpoint-not-found',
      )
      // The epoch-2 database rejects an invalid provider. Exercise the defensive
      // replay branch by returning corrupt historical data at the endpoint read port.
      await expect(
        Promise.resolve().then(() =>
          rawExec(h.db, sql`UPDATE webhook_endpoints SET provider = 'gitea' WHERE id = 'ep-1'`),
        ),
      ).rejects.toThrow()
      const endpoint = await h.endpoints.get('ep-1')
      if (endpoint === null) throw new Error('endpoint fixture missing')
      const scopedSpies = useScopedSpy()
      const corrupt = scopedSpies.spy(h.endpoints, 'get').mockResolvedValue({
        ...endpoint,
        provider: 'gitea' as typeof endpoint.provider,
      })
      try {
        const strange = await seedDelivery(h.db)
        expect(
          await codeOf(await h.call('POST', `/api/webhook-deliveries/${strange}/replay`)),
        ).toBe('webhook-provider-unknown')
      } finally {
        corrupt.mockRestore()
      }
    })
  },
)

// RFC-390: the test lane always has a dispatcher. An injected dispatch-only
// implementation still exercises replay's missing dispatchSubscription branch.
describe('RFC-257 · 投递面错误码（dispatcher 缺少订阅派发能力，单引擎）', () => {
  test('webhook-ingress-unavailable：dispatchSubscription 不受支持时 replay 拒绝', async () => {
    const h = await harness({ unsupportedDispatcher: true })
    const id = await seedDelivery(h.db)
    expect(await codeOf(await h.call('POST', `/api/webhook-deliveries/${id}/replay`))).toBe(
      'webhook-ingress-unavailable',
    )
  })
})
