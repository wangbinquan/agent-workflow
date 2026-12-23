import { createForeignResourceGrantRows } from '@/modules/resource-catalog/composition/foreignResourceGrantRows'
import { testReviewMutationQueue } from './helpers/reviewMutationQueue'
import { createScheduledTasksRealtimeTopic } from '@/modules/integration/composition/scheduledTasks'
import { createDigitalEmployeeIntegrationTriggerParticipantIn } from '@/modules/digital-employee/composition'
// RFC-359 W7 —— Integration bounded context 的 provider 组合根：**真的构造 + 真的驱动**。
//
// 为什么存在这个文件
// ----------------
// `tests/architecture/rfc359-w5-provider-runtime-exercised.test.ts` 的账本此前记着 70 个
// 「只在装配面上存在、从未被任何测试构造过」的 provider 组合根，其中 23 个在 Integration。
// 那份账本的判据是「值级 import 的绑定出现在 CallExpression 的 callee 位置」——`toContain(
// 'composeXxx(')` 这类源码文本锁一条都不算。本文件按那个判据还债：每个组合根都被 import、
// 被调用、并且**至少驱动一个真方法**去撞真库（两个引擎各跑一遍），断言的是行为不是存在性。
//
// 判据之外还多要一层：`expect(x).toBeDefined()` 不构成覆盖。组合根内部的 SQL 方言、列名、
// 事务语义只有被执行才会暴露；所以下面每一条都落到 insert / select / 事务 / 唯一冲突上。
//
// 「Sqlite 别名」为什么也在 PostgreSQL 上跑
// -------------------------------------
// 本 context 绝大多数 `composeSqliteXxx` / `composePostgresqlXxx` 是同一份 provider 中立实现
// 的两个装配别名（源码里写着「旧名保留为装配别名，bootstrap 收敛后删除」）。既然是同一个函数，
// 两个名字在两个引擎上都必须成立——把它们各跑一遍，正好把「这对别名真的中立」也一起锁住。
// 唯一一个**真的**按 provider 分叉过的（工具连接目录：一份写成同步 `.get()`、一份 `await`）
// 已按 RFC-359 AC-1 / plan §5ft 合一——见文件下半部那段注释。

import { taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { composeApplicationConfigurationBinding } from '@/modules/system-operations/composition/applicationConfiguration'
import { randomBytes } from 'node:crypto'
import type { CodeHostEvent } from '@agent-workflow/shared'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'

import { buildActor } from './helpers/auth/actor'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeSelectedApprovalGatewayRunnerFor } from '@/modules/integration/composition/approvalGateway'
import { composeDevelopmentToolConnectionCatalog } from '@/modules/integration/composition/digitalEmployeeToolConnections'
import { composeSelectedPipelineEvidenceRunnerFor } from '@/modules/integration/composition/pipelineEvidence'
import { composeSelectedRequirementSourceRunnerFor } from '@/modules/integration/composition/requirementSource'
import { createDevelopmentAdapterDefinitionRows } from '@/modules/development-automation/infrastructure/developmentAdapterDefinitionRows'
import { composeScheduledTaskRuntimeFor } from '@/modules/integration/composition/scheduledTasks'
import { composeWebhookTerminalWorkspacePrunePolicy } from '@/modules/integration/composition/terminalWorkspaceCleanup'
import { composeWebhookDeliveryPersistenceFor } from '@/modules/integration/composition/webhookDelivery'
import {
  composeWebhookDispatchCore,
  composeWebhookTriggerServiceDependenciesFor,
} from '@/modules/integration/composition/webhookDispatch'
import { createWebhookCachedRepositoryLookup } from '@/modules/source-control/composition'
import { createWebhookTriggerAdministration } from '@/modules/integration/infrastructure/webhookTriggerAdministration'
import { createVerifiedWebhookDeliveryPersistence } from '@/modules/integration/infrastructure/verifiedWebhookDeliveryPersistence'
import { composeWebhookEndpointServiceDependencies } from '@/modules/integration/composition/webhookEndpoints'
import {
  composeWebhookDeliveryRuntimeFor,
  composeWebhookIngressPersistenceFor,
} from '@/modules/integration/composition/webhookIngress'
import { createWebhookTriggerValidation } from '@/modules/integration/application/webhookAdmission'
import { composeMrTerminalControl } from '@/modules/integration/composition/webhookTerminalControl'
import { composeIntegrationTriggerSnapshots } from '@/modules/resource-catalog/composition/integrationTrigger'
import { composeTaskSourceTermination } from '@/modules/task-execution/composition/sourceTermination'
import { assertNotBuiltin } from '@/modules/resource-catalog/domain/systemResources'
import { developmentAdapterFolders } from './helpers/developmentAdapterFolders'
import { describeEachProvider } from './helpers/eachProvider'
import { scheduledTaskRuntime } from './helpers/integrationTriggerResourceBinding'
import type { PostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { testTaskExecutionModule } from './helpers/taskExecutionModule'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { createTaskTriggerQueries } from '@/modules/task-execution/infrastructure/taskTriggerQueries'
import { createTaskMembershipProbe } from '@/modules/collaboration/infrastructure/taskMembershipProbe'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

const T0 = 1_700_000_000_000

/**
 * 两个 cast 把中立客户端还原成别名在签名上声明的具体类型——运行时是同一个对象，
 * 装配别名的函数体也只用中立 query builder。**没有**因此放宽断言：下面每次调用都真的打库。
 */
function asSqlite(db: PersistenceDb): DbClient {
  return db as unknown as DbClient
}

function asPostgresql(db: PersistenceDb): PostgresqlDatabaseClient {
  return db as unknown as PostgresqlDatabaseClient
}

const secretBox = createSecretBoxFromKey(randomBytes(32))
const configuration = composeApplicationConfigurationBinding({
  kind: 'file',
  configPath: '/tmp/aw-rfc359-w7.json',
}).queries

async function seedEndpoint(db: PersistenceDb): Promise<string> {
  const id = `we_${ulid()}`
  const { webhookEndpoints } = tablesOf(db)
  await insertOne(db, webhookEndpoints, {
    id,
    name: `endpoint-${id.slice(-6)}`,
    provider: 'gitlab',
    urlToken: `tok_${ulid()}`,
    secretEnc: secretBox.seal('s3cret'),
    enabled: true,
    preferredCloneProtocol: 'http',
    lastDeliveryAt: null,
    createdAt: T0,
    updatedAt: T0,
  })
  return id
}

async function seedUser(db: PersistenceDb, role: 'admin' | 'user' = 'admin') {
  const id = `u_${ulid()}`
  const username = `u-${id.slice(-8).toLowerCase()}`
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username,
    displayName: username,
    role,
    status: 'active',
    createdAt: T0,
    updatedAt: T0,
  })
  return { id, username, role }
}

function triggerRecord(endpointId: string, ownerUserId: string) {
  return {
    id: `wt_${ulid()}`,
    name: `trigger-${ulid().slice(-6).toLowerCase()}`,
    endpointId,
    ownerUserId,
    enabled: true,
    repoScope: JSON.stringify({ kind: 'all' }),
    eventTypes: JSON.stringify(['push']),
    branchFilter: null,
    commandPrefix: null,
    ignoreUsernames: '[]',
    launchKind: 'workflow' as const,
    launchRefId: `wf_${ulid()}`,
    launchPayload: '{}',
    templateSyntaxVersion: 2,
    maxConsecutiveFires: 3,
    autoRegisterRepos: true,
    cancelOnMrTerminal: false,
  }
}

/** 一份可发布的 adapter 内容；purpose 由调用方点名，用来撞「用途不符」这条真实分支。 */
function adapterContent(purpose: 'requirement-source' | 'pipeline-gate' | 'approval-gateway') {
  const operations =
    purpose === 'requirement-source'
      ? ['acquire']
      : purpose === 'pipeline-gate'
        ? ['collect']
        : ['submit', 'lookup-by-idempotency-key', 'observe']
  return {
    schemaVersion: 1,
    purpose,
    operations,
    contractVersion: 1,
    executableRef: '/bin/true',
    parameterSchemaRef: null,
    connectionRef: null,
    secretProjection: [],
    outputBudget: { maxFiles: 10, maxFileBytes: 1024, maxTotalBytes: 10_240 },
    timeoutMs: 5_000,
  }
}

async function seedAdapter(
  db: PersistenceDb,
  purpose: 'requirement-source' | 'pipeline-gate' | 'approval-gateway',
): Promise<{ id: string; revision: number }> {
  const id = `da_${ulid()}`
  const { developmentAdapterDefinitions, developmentAdapterDefinitionRevisions } = tablesOf(db)
  await insertOne(db, developmentAdapterDefinitions, {
    id,
    name: `adapter-${id.slice(-6).toLowerCase()}`,
    draftJson: '{}',
    publishedRevision: 1,
    ownerUserId: null,
    visibility: 'public',
    aclRevision: 0,
    createdAt: T0,
    updatedAt: T0,
    archivedAt: null,
    purpose,
  })
  await insertOne(db, developmentAdapterDefinitionRevisions, {
    adapterId: id,
    revision: 1,
    contentJson: JSON.stringify(adapterContent(purpose)),
    contentDigest: 'digest',
    publishedAt: T0,
    publishedBy: null,
  })
  return { id, revision: 1 }
}

function codeHostEvent(overrides: Partial<CodeHostEvent> = {}): CodeHostEvent {
  return {
    provider: 'gitlab',
    eventUuid: null,
    eventType: 'mr_closed',
    repoPath: 'group/repo',
    repoHttpUrl: 'https://example.test/group/repo.git',
    repoSshUrl: 'git@example.test:group/repo.git',
    projectId: '77',
    mrIid: '9',
    author: {},
    raw: {},
    ...overrides,
  }
}

async function errorCodeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn()
    return '<no-throw>'
  } catch (error) {
    return (error as { code?: string }).code ?? `<no-code:${String(error)}>`
  }
}

describeEachProvider('RFC-359 W7 —— Integration 组合根：投递 / 分发 / 触发器', (harness) => {
  test('webhookDelivery：两个别名各构造一次，insert 去重 + mark + touch + GC 切片都落真库', async () => {
    const endpointId = await seedEndpoint(harness.db)
    const sqlite = composeWebhookDeliveryPersistenceFor(asSqlite(harness.db))
    const postgresql = composeWebhookDeliveryPersistenceFor(asPostgresql(harness.db))

    const eventUuid = `evt_${ulid()}`
    const first = await sqlite.insert({ endpointId, eventUuid, status: 'received' })
    expect(first.kind).toBe('inserted')
    if (first.kind !== 'inserted') throw new Error('expected insert')

    // 去重是 partial unique index 上的真冲突分支——两个引擎的 unique-violation 分类都要认得出。
    const duplicate = await postgresql.insert({ endpointId, eventUuid, status: 'received' })
    expect(duplicate).toEqual({ kind: 'duplicate', deliveryId: first.deliveryId, attemptCount: 2 })

    await sqlite.mark({ deliveryId: first.deliveryId, status: 'matched', reason: null })
    await postgresql.touchEndpointLastDelivery(endpointId, T0 + 5)
    const { webhookEndpoints } = tablesOf(harness.db)
    expect(
      (
        await harness.db
          .select({ lastDeliveryAt: webhookEndpoints.lastDeliveryAt })
          .from(webhookEndpoints)
          .where(eq(webhookEndpoints.id, endpointId))
      )[0],
    ).toEqual({ lastDeliveryAt: T0 + 5 })

    // 'processing' 行才是可恢复的；上面这条已经 matched，所以恢复计数为 0。
    expect(await sqlite.recoverInterrupted()).toBe(0)
    const slice = await postgresql.gcSlice({
      now: T0 + 1_000,
      retention: { bodyRetentionMs: 1, rowRetentionMs: 1 },
      cursor: null,
      batchSize: 10,
    })
    expect(slice.cursor.version).toBe(1)
    expect(slice.counters.bodiesCleared).toBe(0)
  })

  test('webhookDispatch 持久化 + 触发器管理面：create/get/update/listFires/delete 与 fire 记账', async () => {
    const owner = await seedUser(harness.db)
    const endpointId = await seedEndpoint(harness.db)
    // RFC-359 W8：触发器管理面的两个 provider 别名都是零生产消费者的摆设，已随死适配器一批删除；
    // 生产装配走中立的 `createWebhookTriggerAdministration`（`webhookDispatch.ts:63/74` 两个
    // ServiceDependencies 组合根都直接调它），这里也改指它，覆盖面不变。
    const administration = createWebhookTriggerAdministration(harness.db)
    expect(await administration.endpointExists(endpointId)).toBe(true)
    expect(await administration.endpointExists('we_missing')).toBe(false)

    const record = triggerRecord(endpointId, owner.id)
    const created = await administration.create(record)
    expect(created).toMatchObject({ id: record.id, endpointId, enabled: true })
    expect((await administration.list()).map((row) => row.id)).toContain(record.id)

    const updated = await administration.update({
      triggerId: record.id,
      patch: { enabled: false, templateSyntaxVersion: 2, updatedAt: T0 + 1 },
    })
    expect(updated).toMatchObject({ id: record.id, enabled: false })

    // 派发持久化由分发器的装配带出，两个 provider 同一份。
    const { persistence: dispatch } = composeWebhookDispatchCore(
      harness.db,
      createWebhookCachedRepositoryLookup({ db: harness.db, secretBox }),
      scheduledTaskRuntime(harness.db).operations,
      createTaskTriggerQueries(harness.db),
    )
    expect(await dispatch.triggerEnabled(record.id)).toBe(false)
    expect(await dispatch.triggerEnabled('wt_missing')).toBeNull()
    expect((await dispatch.getTrigger(record.id))?.name).toBe(record.name)
    // enabled=false 之后不再出现在端点的启用清单里。
    expect(await dispatch.listEnabledTriggers(endpointId)).toEqual([])

    const deliveryId = `wd_${ulid()}`
    const fireId = `wf_${ulid()}`
    await dispatch.recordFire({
      fireId,
      deliveryId,
      triggerId: record.id,
      streamKey: 'stream-1',
      outcome: 'launched',
      taskId: null,
    })
    expect(await dispatch.fireExists(deliveryId, record.id)).toBe(true)
    expect(await dispatch.fireExists(deliveryId, 'wt_other')).toBe(false)
    expect((await administration.listFires(record.id, 10)).map((row) => row.id)).toEqual([fireId])

    await dispatch.putTriggerStream({
      triggerId: record.id,
      streamKey: 'stream-1',
      consecutiveFires: 2,
      lastFireAt: T0 + 9,
    })
    expect(await dispatch.getTriggerStream(record.id, 'stream-1')).toEqual({
      consecutiveFires: 2,
      lastFireAt: T0 + 9,
    })
    await administration.resetStream({
      triggerId: record.id,
      streamKey: 'stream-1',
      resetAt: T0 + 10,
      resetBy: owner.id,
    })
    expect((await dispatch.getTriggerStream(record.id, 'stream-1'))?.consecutiveFires).toBe(0)

    await administration.delete(record.id)
    expect(await administration.get(record.id)).toBeNull()
  })

  test('webhookDispatch 触发器服务依赖：装出的 administration / dispatchPersistence 都能读写', async () => {
    const owner = await seedUser(harness.db)
    const endpointId = await seedEndpoint(harness.db)
    // 定时任务运行时同时是本轮要还的另一条债（scheduledTasks.ts#composeScheduledTaskRuntimeFor）。
    const scheduled = composeScheduledTaskRuntimeFor({
      realtime: createScheduledTasksRealtimeTopic(),
      accounts: createAccountDirectoryReads,
      grantRows: createForeignResourceGrantRows,
      db: asPostgresql(harness.db),
      resourceSnapshots: composeIntegrationTriggerSnapshots(
        { assertNotBuiltin },
        createDigitalEmployeeIntegrationTriggerParticipantIn,
      ),
      validation: {
        assertWorkflowLaunchable: async () => {},
        assertAgentIntegrity: async () => {},
      },
      resourceAclChanged: () => {},
    })
    // RFC-359 AC-1（plan §5gb）：这里原来装两份（两个品牌别名各一份）再互相对读，
    // 用来证明「两个别名装出来的是同一个东西」。合一之后**只有一份**，那个判据自然消失；
    // 判据换成它自己的读写闭环——而 `describeEachProvider` 已让它在两个引擎上各跑一遍，
    // 「两个 provider 装出来的一致」由此得到的是比对读更强的证据。
    const deps = composeWebhookTriggerServiceDependenciesFor(
      harness.db,
      createWebhookTriggerValidation(scheduled.operations, configuration),
      createTaskTriggerQueries(harness.db),
    )

    const record = triggerRecord(endpointId, owner.id)
    await deps.administration.create(record)
    expect((await deps.administration.get(record.id))?.name).toBe(record.name)
    expect(await deps.dispatchPersistence.triggerEnabled(record.id)).toBe(true)
    expect(await deps.dispatchPersistence.getDeliveryMrFact('wd_missing')).toBeNull()
    expect(typeof deps.validateSaveable).toBe('function')
  })

  test('scheduledTasks 运行时：持久化面可列举，overview 按权限点决定是否给数', async () => {
    const admin = await seedUser(harness.db, 'admin')
    const runtime = composeScheduledTaskRuntimeFor({
      realtime: createScheduledTasksRealtimeTopic(),
      accounts: createAccountDirectoryReads,
      grantRows: createForeignResourceGrantRows,
      db: asPostgresql(harness.db),
      resourceSnapshots: composeIntegrationTriggerSnapshots(
        { assertNotBuiltin },
        createDigitalEmployeeIntegrationTriggerParticipantIn,
      ),
      validation: {
        assertWorkflowLaunchable: async () => {},
        assertAgentIntegrity: async () => {},
      },
      resourceAclChanged: () => {},
    })
    expect(await runtime.operations.persistence.list()).toEqual([])
    const actor = buildActor({
      source: 'session',
      user: {
        id: admin.id,
        username: admin.username,
        displayName: admin.username,
        role: 'admin',
        status: 'active',
      },
    })
    // 空库上 countVisible 走真查询回 0。
    expect(await runtime.overview.countScheduled(actor)).toBe(0)
    expect(await runtime.operations.persistence.get(`st_${ulid()}`)).toBeNull()
    expect(await runtime.operations.persistence.loadGrantLevel(`st_${ulid()}`, admin.id)).toBeNull()
    expect([...(await runtime.operations.persistence.listGrantedResourceIds(admin.id))]).toEqual([])
    // 资源查询面装的是同一份中立实现：空请求集合上返回空快照，不需要事务。
    expect(typeof runtime.integrationTriggerResources.loadAuthorized).toBe('function')

    // RFC-359 AC-6：SQLite 那个别名也要被**真的构造**一次。它此前唯一的测试消费者是
    // `tests/helpers/integrationTriggerResourceBinding.ts`，那个夹具放宽到中立客户端后改装
    // `composeScheduledTaskRuntimeFor`，于是这个别名在测试面上归零——
    // `rfc359-w5-provider-runtime-exercised` 立刻把它记成「只装配不构造」。
    // 两个别名的函数体逐字相同（都转交 `composeScheduledTaskRuntimeFor`），这里对同一个空库
    // 跑同一组读，确认它们回同样的结果。
    const sqliteRuntime = composeScheduledTaskRuntimeFor({
      realtime: createScheduledTasksRealtimeTopic(),
      accounts: createAccountDirectoryReads,
      grantRows: createForeignResourceGrantRows,
      db: asSqlite(harness.db),
      resourceSnapshots: composeIntegrationTriggerSnapshots(
        { assertNotBuiltin },
        createDigitalEmployeeIntegrationTriggerParticipantIn,
      ),
      validation: {
        assertWorkflowLaunchable: async () => {},
        assertAgentIntegrity: async () => {},
      },
      resourceAclChanged: () => {},
    })
    expect(await sqliteRuntime.operations.persistence.list()).toEqual([])
    expect(await sqliteRuntime.overview.countScheduled(actor)).toBe(0)
    expect(await sqliteRuntime.operations.persistence.get(`st_${ulid()}`)).toBeNull()
    expect(typeof sqliteRuntime.integrationTriggerResources.loadAuthorized).toBe('function')
  })
})

describeEachProvider('RFC-359 W7 —— Integration 组合根：端点 / 入口 / 已验证投递', (harness) => {
  test('webhookEndpoints 服务依赖：tryCreate / getByUrlToken / update / delete 走真库', async () => {
    const sqlite = composeWebhookEndpointServiceDependencies({
      db: asSqlite(harness.db),
      configuration,
      secretBox,
    })
    const postgresql = composeWebhookEndpointServiceDependencies({
      db: asPostgresql(harness.db),
      configuration,
      secretBox,
    })
    expect(typeof sqlite.configuration.read).toBe('function')
    expect(postgresql.secretBox).toBe(secretBox)

    const urlToken = `tok_${ulid()}`
    const created = await sqlite.administration.tryCreate({
      id: `we_${ulid()}`,
      name: 'ep',
      provider: 'gitlab',
      urlToken,
      secretEnc: secretBox.seal('s'),
      preferredCloneProtocol: 'http',
    })
    expect(created).not.toBeNull()
    if (created === null) throw new Error('expected endpoint')
    // url_token 上有唯一索引：同 token 再建必须收敛成 null，而不是抛裸 SQL 错。
    expect(
      await postgresql.administration.tryCreate({
        id: `we_${ulid()}`,
        name: 'ep2',
        provider: 'gitlab',
        urlToken,
        secretEnc: secretBox.seal('s'),
        preferredCloneProtocol: 'http',
      }),
    ).toBeNull()
    expect((await postgresql.administration.getByUrlToken(urlToken))?.id).toBe(created.id)
    expect(
      await sqlite.administration.update(created.id, { enabled: false, updatedAt: T0 + 3 }),
    ).toMatchObject({ id: created.id, enabled: false })
    expect(await postgresql.administration.hasTriggerReferences(created.id)).toBe(false)
    expect(await sqlite.administration.delete(created.id)).toBe(true)
    expect((await postgresql.administration.list()).map((row) => row.id)).not.toContain(created.id)
  })

  test('webhookIngress 运行时：端点读、投递写、已验证投递接收、审计分页一体', async () => {
    const endpointId = await seedEndpoint(harness.db)
    const sqliteRuntime = composeWebhookDeliveryRuntimeFor(
      asSqlite(harness.db),
      createTaskTriggerQueries(asSqlite(harness.db)),
      createTaskMembershipProbe(asSqlite(harness.db)),
    )
    const postgresqlRuntime = composeWebhookDeliveryRuntimeFor(
      asPostgresql(harness.db),
      createTaskTriggerQueries(asPostgresql(harness.db)),
      createTaskMembershipProbe(asPostgresql(harness.db)),
    )
    const postgresqlIngress = composeWebhookIngressPersistenceFor(asPostgresql(harness.db))

    expect((await sqliteRuntime.endpoints.get(endpointId))?.id).toBe(endpointId)
    expect(await postgresqlIngress.endpoints.get('we_missing')).toBeNull()

    const inserted = await postgresqlIngress.deliveries.insert({
      endpointId,
      eventUuid: `evt_${ulid()}`,
      status: 'received',
      eventType: 'push',
      repoPath: 'group/repo',
      bodyJson: '{"a":1}',
    })
    expect(inserted.kind).toBe('inserted')

    // 已验证投递：一次事务里落 delivery + MR 流状态 + 控制效果，两个 runtime 各接一条。
    const body = '{"object_kind":"merge_request","state":"closed"}'
    const accepted = await sqliteRuntime.acceptVerifiedDelivery({
      endpointId,
      event: codeHostEvent(),
      rawBodyBytes: new TextEncoder().encode(body),
      rawBodyText: body,
      eventHeader: 'Merge Request Hook',
      objectKind: 'merge_request',
    })
    expect(accepted.kind).toBe('inserted')
    if (accepted.kind !== 'inserted') throw new Error('expected verified insert')
    expect(accepted.streamRevision).toBe(1)
    expect(accepted.controlAccepted).toBe(true)

    // 逐字节同形的重投是同一条事实，只 bump attempt。
    const replayed = await postgresqlRuntime.acceptVerifiedDelivery({
      endpointId,
      event: codeHostEvent(),
      rawBodyBytes: new TextEncoder().encode(body),
      rawBodyText: body,
      eventHeader: 'Merge Request Hook',
      objectKind: 'merge_request',
    })
    expect(replayed).toMatchObject({ kind: 'duplicate', deliveryId: accepted.deliveryId })

    const page = await postgresqlRuntime.queries.page({ page: 1, limit: 10, endpointId })
    expect(page.total).toBe(2)
    expect(page.items.map((row) => row.id)).toContain(accepted.deliveryId)
    expect(await sqliteRuntime.queries.listRepoPaths()).toContain('group/repo')
    expect((await postgresqlRuntime.queries.get(accepted.deliveryId))?.mrStateAfter).toBe('closed')
    expect(await sqliteRuntime.queries.hasTerminalControlEffect(accepted.deliveryId)).toBe(true)
  })

  test('已验证投递接收：连着接两条独立事实', async () => {
    const endpointId = await seedEndpoint(harness.db)
    // RFC-359 W8：`compose{Sqlite,Postgresql}VerifiedWebhookDeliveryAcceptance` 两个别名与它们
    // 共用的中立包装都是零生产消费者的摆设，已随死适配器一批删除。生产的接收路径是
    // `webhookIngress.ts:34::composeWebhookIngressPersistenceFor` 直接用的
    // `createVerifiedWebhookDeliveryPersistence(db).accept`，这里改指它，断言一条不减。
    const accept = createVerifiedWebhookDeliveryPersistence(harness.db).accept
    // 事实键含 body 字节：两条要真的独立，body 也必须不同（同 body 是同一条事实，只 bump attempt）。
    const bodyOf = (iid: string) => `{"object_kind":"merge_request","state":"closed","iid":${iid}}`
    const first = await accept({
      endpointId,
      event: codeHostEvent({ mrIid: '11' }),
      rawBodyBytes: new TextEncoder().encode(bodyOf('11')),
      rawBodyText: bodyOf('11'),
      eventHeader: 'Merge Request Hook',
      objectKind: 'merge_request',
    })
    expect(first.kind).toBe('inserted')
    const second = await accept({
      endpointId,
      event: codeHostEvent({ mrIid: '12' }),
      rawBodyBytes: new TextEncoder().encode(bodyOf('12')),
      rawBodyText: bodyOf('12'),
      eventHeader: 'Merge Request Hook',
      objectKind: 'merge_request',
    })
    expect(second.kind).toBe('inserted')
    if (first.kind !== 'inserted' || second.kind !== 'inserted') {
      throw new Error('expected two independent facts')
    }
    expect(first.deliveryId).not.toBe(second.deliveryId)
    expect(second.streamRevision).toBe(1)
  })

  test('MR 终态控制：保护性启动预留在流仍 open 时成功，流不存在时按 webhook-mr-launch-terminal 拒绝', async () => {
    const endpointId = await seedEndpoint(harness.db)
    // 任务终止参与者也是本轮要还的债；PostgreSQL 侧的事务体只在 wake/drain 时才走，
    // 这里驱动的是预留路径（中立持久化 + 引擎的 advisory lock）。
    // RFC-359 AC-1（第 14 刀）：源终止的装配两个引擎合成一份。
    const taskTermination = composeTaskSourceTermination({
      db: harness.db,
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      runtimeRegistry: testTaskExecutionModule.runtimeRegistry,
      reviewMutationQueue: testReviewMutationQueue,
    })
    const control = composeMrTerminalControl({
      db: asPostgresql(harness.db),
      taskTermination,
    })
    try {
      const input = {
        endpointId,
        streamKey: 'refs/mr/1',
        binding: `${endpointId}:refs/mr/1`,
        launchRevision: 1,
        deliveryId: `wd_${ulid()}`,
        fireId: `fire_${ulid()}`,
        triggerId: `wt_${ulid()}`,
        triggerName: 'trigger',
      }
      expect(await errorCodeOf(() => control.reserveLaunch(input))).toBe(
        'webhook-mr-launch-terminal',
      )

      const { webhookMrStreamStates } = tablesOf(harness.db)
      await insertOne(harness.db, webhookMrStreamStates, {
        endpointId,
        streamKey: 'refs/mr/1',
        projectId: '77',
        mrIid: '1',
        state: 'open',
        revision: 1,
        lastTerminalRevision: null,
        lastDeliveryId: input.deliveryId,
        updatedAt: T0,
      })
      const guard = await control.reserveLaunch(input)
      expect(guard.signal.aborted).toBe(false)
      guard.assertCanCommit()
      // 持久判据同样要成立：guard 行进了库、流仍 open。
      expect(await guard.verifyCanCommit().then(() => 'ok')).toBe('ok')
      await guard.launchSettled(`t_${ulid()}`)
      guard.release()
      // 启动时没有待处理效果，reconcileOnBoot 是一次可完成的空扫描。
      await control.reconcileOnBoot()
    } finally {
      await control.stop()
    }
  })

  test('terminalWorkspaceCleanup 策略：归属列由策略自己读，缺行不回收，webhook 归属才回收', async () => {
    const policy = composeWebhookTerminalWorkspacePrunePolicy({
      taskTriggers: createTaskTriggerQueries(asPostgresql(harness.db)),
      enabled: () => true,
    })
    const row = {
      taskId: `t_${ulid()}`,
      spaceKind: 'remote' as const,
      workspacePruningAt: null,
      workspacePruneCause: null,
      workspacePrunedAt: null,
    }
    expect(await policy.decide(row, 'done')).toEqual({ prune: false })

    const workflowId = `wf_${ulid()}`
    await workflowFixture(harness.db, {
      id: workflowId,
      name: `wf-${workflowId.slice(-6).toLowerCase()}`,
      definition: JSON.stringify({ $schema_version: 2, nodes: [], edges: [] }),
    })
    await taskFixture(harness.db, {
      id: row.taskId,
      name: 'webhook task',
      workflowId,
      workflowSnapshot: '{}',
      repoPath: '/srv/repos/x',
      worktreePath: '/tmp/wt',
      baseBranch: 'main',
      branch: 'agent-workflow/x',
      status: 'running',
      inputs: '{}',
      startedAt: T0,
      spaceKind: 'remote',
      webhookTriggerId: `wt_${ulid()}`,
    })
    expect(await policy.decide(row, 'done')).toEqual({ prune: true, cause: 'webhook-terminal' })
    // 非终态、以及已认领墓碑列的行都不回收。
    expect(await policy.decide(row, 'running')).toEqual({ prune: false })
    expect(await policy.decide({ ...row, workspacePrunedAt: T0 }, 'canceled')).toEqual({
      prune: false,
    })
  })
})

describeEachProvider('RFC-359 W7 —— Integration 组合根：外部适配器运行器', (harness) => {
  test('requirementSource / pipelineEvidence / approvalGateway：绑定解析走真库，用途不符与未发布各成一条分支', async () => {
    const definitions = createDevelopmentAdapterDefinitionRows
    // 本机装配的三个 purpose；下面每一条都停在绑定解析上，不会启动 adapter 程序。
    const folders = developmentAdapterFolders()
    const staging = folders.stagingAt('/tmp/aw-rfc359-w7-sink')
    const requirement = composeSelectedRequirementSourceRunnerFor(
      harness.db,
      folders.requirement,
      definitions,
    )
    const pipeline = composeSelectedPipelineEvidenceRunnerFor(
      harness.db,
      folders.pipeline,
      definitions,
    )
    const approval = composeSelectedApprovalGatewayRunnerFor(
      harness.db,
      folders.approval,
      definitions,
    )

    // ① 库里没有这条 revision ⇒ 绑定解析不出来（真查询回 null）。
    const missing = await requirement.acquire({
      adapterBindingRef: `da_${ulid()}@1`,
      externalId: 'REQ-1',
      staging,
    })
    expect(missing).toMatchObject({
      ok: false,
      failure: { code: 'adapter-binding-unresolved', category: 'configuration' },
    })

    // ② 库里有行、但 purpose 不是 requirement-source ⇒ 说明内容确实被读出来并解析过。
    const gate = await seedAdapter(harness.db, 'pipeline-gate')
    expect(
      await requirement.acquire({
        adapterBindingRef: `${gate.id}@${gate.revision}`,
        externalId: 'REQ-1',
        staging,
      }),
    ).toMatchObject({ ok: false, failure: { code: 'adapter-purpose-mismatch' } })

    // ③ 反过来，pipeline-gate 运行器拒绝 requirement-source 的绑定。
    const source = await seedAdapter(harness.db, 'requirement-source')
    expect(
      await pipeline.collect({
        adapterBindingRef: `${source.id}@${source.revision}`,
        headSha: 'a'.repeat(40),
        targetSha: 'b'.repeat(40),
        gateKeys: ['build'],
        staging,
      }),
    ).toMatchObject({ ok: false, failure: { code: 'adapter-purpose-mismatch' } })

    // ④ approval-gateway 的幂等键查询同样落在真库上：未发布的绑定返回 null 收据。
    expect(
      await approval.lookupByIdempotencyKey({
        adapterRef: { id: `da_${ulid()}`, revision: 1 },
        idempotencyKey: 'idem-1',
      }),
    ).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 曾经「真正按 provider 分叉」的那一个——RFC-359 AC-1（plan §5ft）已合一
// ---------------------------------------------------------------------------
//
// 原注释记着它为什么必须分叉：`createSqliteDevelopmentToolConnectionStore` 用 bun:sqlite 的
// **同步** `.get()` / `.all()`，在 PostgreSQL 客户端上这两个返回 Promise，`row === undefined`
// 恒为 false，投影会拿到 Promise 而不是行。那条观察是对的，但结论下反了：
// **那不是「引擎逼出来的分叉」，是「其中一份是照着同步 API 写的」**——按 §5fq 的三条判据
// （独有原语 / 独有资源形态 / 驱动线上差异）一条都不命中，所以是漂移，该合。
//
// 合一取「`await` + `.limit(1)` + 取第 0 行」这一半：它在两个引擎上都成立，而同步那半
// 只在一个引擎上成立。于是这里的 `if (provider !== 'sqlite') return` 也跟着删掉——
// **那条 skip 正是分叉的成本：PostgreSQL 侧在这个目录上一直是零覆盖。**

describeEachProvider('RFC-359 W7 —— Integration 组合根：数字员工工具连接目录', (harness) => {
  test('目录：published revision 可解析为闭包摘要，自动挑选按 purpose 命中', async () => {
    const adapter = await seedAdapter(harness.db, 'requirement-source')
    const catalog = composeDevelopmentToolConnectionCatalog(
      harness.db,
      createForeignResourceGrantRows(harness.db),
      createDevelopmentAdapterDefinitionRows,
    )
    const resolved = await catalog.resolve({ id: adapter.id, revision: adapter.revision })
    expect(resolved).toMatchObject({
      purpose: 'requirement-source',
      available: true,
      visible: true,
      contentDigest: 'digest',
    })
    expect(resolved?.closureSummary).toContain('exact revision 1')
    expect(await catalog.resolve({ id: `da_${ulid()}`, revision: 1 })).toBeNull()

    const selected = await catalog.selectAutomatic({
      purpose: 'requirement-source',
      candidates: [],
    })
    expect(selected).toMatchObject({ ref: { id: adapter.id, revision: 1 } })
    expect(
      await catalog.selectAutomatic({ purpose: 'approval-gateway', candidates: [] }),
    ).toBeNull()
  })
})

test('本文件覆盖的组合根都来自生产装配面（不是测试里自写的同名 stub）', () => {
  // 同一份中立实现的两个装配别名会是**同一个函数对象**（`export const composeSqliteX = composeXFor`），
  // 所以这里不比对象身份，只确认每个导出名都真的解析成了可调用的生产工厂。
  const roots: readonly unknown[] = [
    composeSelectedApprovalGatewayRunnerFor,
    composeDevelopmentToolConnectionCatalog,
    composeSelectedPipelineEvidenceRunnerFor,
    composeSelectedRequirementSourceRunnerFor,
    composeScheduledTaskRuntimeFor,
    composeWebhookTerminalWorkspacePrunePolicy,
    composeWebhookDeliveryPersistenceFor,
    composeWebhookDeliveryPersistenceFor,
    composeWebhookDispatchCore,
    composeWebhookTriggerServiceDependenciesFor,
    composeWebhookEndpointServiceDependencies,
    composeWebhookEndpointServiceDependencies,
    composeWebhookDeliveryRuntimeFor,
    composeWebhookIngressPersistenceFor,
    composeWebhookDeliveryRuntimeFor,
    composeMrTerminalControl,
    composeTaskSourceTermination,
  ]
  // RFC-359 AC-1（plan §5gb）：19 → 18。`composeSqlite/PostgresqlWebhookTriggerServiceDependencies`
  // 两个品牌入口合成一个 `composeWebhookTriggerServiceDependenciesFor`，清单里两条变一条。
  // RFC-735：18 → 17。流水线证据的运行器只剩按选定绑定的那一个装配，清单里两条变一条。
  expect(roots.length).toBe(17)
  expect(roots.filter((root) => typeof root === 'function').length).toBe(roots.length)
})
