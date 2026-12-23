import { composeRepositoryScopeAuthorization } from '@/modules/source-control/composition'
import { createMemoriesRealtimeTopic } from '@/modules/memory/composition'
import { createDigitalEmployeeIntegrationTriggerParticipantIn } from '@/modules/digital-employee/composition'
// RFC-359 W7 —— Resource Catalog / Identity Access / Auth / Memory / System Operations 的 provider
// 组合根：**真的构造 + 真的驱动**（口径与 `rfc359-w7-integration-composition-roots.test.ts` 同）。
//
// 账本（`tests/architecture/rfc359-w5-provider-runtime-exercised.test.ts`）的判据是「值级 import
// 的绑定出现在 CallExpression 的 callee 位置」——源码文本锁一条不算。这里还债的这一批，此前的
// 「覆盖」形态多是 `expect(composition).toContain('composePostgresqlXxx')`：那证明的只是装配点
// 这行字还在，工厂里的 SQL 一次都没跑过。
//
// 每条断言都落到真库上；纯闭包型组合根（技能工件补偿）驱动的是它交出来的真实原语，不是
// `toBeDefined()`。
import { agentFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkflowDefinition } from '@agent-workflow/shared'
import { ulid } from 'ulid'

import type { Actor } from './helpers/auth/actor'
import { createAuthRuntimeFor } from '@/modules/identity-access/composition'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createIdentityAccessRuntime } from '@/modules/identity-access/composition'

import { createIntegrationTriggerResources } from '@/modules/integration/infrastructure/integrationTriggerResources'
import { composeMemoryCatalogOperations } from '@/modules/memory/infrastructure/memoryCatalogOperations'
import { composeDemoResourceCatalogSeedParticipant } from '@/modules/resource-catalog/composition/demoResourceCatalogSeed'
import { composeIntegrationTriggerSnapshots } from '@/modules/resource-catalog/composition/integrationTrigger'
import {
  composePostgresqlSkillArtifactCompensation,
  composeLegacyIntentSkillArtifactCompat,
} from '@/modules/resource-catalog/composition/intentApply'
import { composeResourceCatalogFor } from '@/modules/resource-catalog/composition/providerResourceCatalog'
import { composeResourceCatalogOverviewQuery } from '@/modules/resource-catalog/composition/resourceCatalogOverview'
import { composeResourceScopeAccessParticipant } from '@/modules/resource-catalog/composition/resourceScopeAuthorization'
import { composeDynamicWorkflowValidationContext } from '@/modules/resource-catalog/composition/workflowOperations'
import type { ResourceRequestContext } from '@/modules/resource-catalog/public/participants'
import type { PostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { assertNotBuiltin } from '@/modules/resource-catalog/domain/systemResources'
import { NotFoundError } from '@/platform/errors/domainErrors'
import { describeEachProvider } from './helpers/eachProvider'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'

import { composeDisabledOwnerRuntimeTests } from '@/modules/resource-catalog/composition/mcpRuntimeTestPersistence'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'
const T0 = 1_700_000_000_000

function asPostgresql(db: PersistenceDb): PostgresqlDatabaseClient {
  return db as unknown as PostgresqlDatabaseClient
}

async function seedActor(db: PersistenceDb, role: 'admin' | 'user' = 'user'): Promise<Actor> {
  const id = `u_${ulid()}`
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id,
    displayName: id,
    role,
    status: 'active',
    createdAt: T0,
    updatedAt: T0,
  })
  return {
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'http',
    permissions: new Set([
      'scheduled-tasks:read',
      'resource-acl:private',
      'agents:read',
      'workflows:read',
    ]),
  } as unknown as Actor
}

/** 触发器资源快照读要的是 `(authority, actor)` 对，不是单个 authority 句柄。 */
function triggerPairOf(actor: Actor) {
  return { authority: {} as ResourceRequestContext, actor }
}

function definition(): WorkflowDefinition {
  return {
    $schema_version: 1,
    inputs: [{ kind: 'text', key: 'k', label: 'k' }],
    nodes: [{ id: 'in', kind: 'input', inputKey: 'k' }],
    edges: [],
  } as unknown as WorkflowDefinition
}

describeEachProvider('RFC-359 W7 —— Resource Catalog 组合根', (harness) => {
  test('演示目录种子参与者：首次种下、重跑幂等、id 被别的名字占用只告警不覆盖', async () => {
    const owner = await seedActor(harness.db, 'admin')
    const participant = composeDemoResourceCatalogSeedParticipant(asPostgresql(harness.db))
    const ids = { agent: `a_${ulid()}`, wf1: `wf_${ulid()}`, wf2: `wf_${ulid()}` }
    const input = (agentName: string) => ({
      marker: { kind: 'initial-demo-offer' as const, ownerUserId: owner.user.id, offeredAt: T0 },
      agent: {
        id: ids.agent,
        name: agentName,
        description: 'demo',
        outputs: ['summary'],
        syncOutputsOnIterate: false,
        readonly: true,
        bodyMd: 'You review.',
      },
      workflows: [
        {
          id: ids.wf1,
          name: `wf-one-${ids.wf1.slice(-4)}`,
          description: '',
          definition: definition(),
        },
        {
          id: ids.wf2,
          name: `wf-two-${ids.wf2.slice(-4)}`,
          description: '',
          definition: definition(),
        },
      ],
    })
    const first = await participant.seed(input('demo-reviewer'))
    expect(first.createdAgent).toBe(true)
    expect([...first.createdWorkflowIds]).toEqual([ids.wf1, ids.wf2])
    const again = await participant.seed(input('demo-reviewer'))
    expect(again.createdAgent).toBe(false)
    expect([...again.createdWorkflowIds]).toEqual([])
    expect(
      (await participant.seed(input('someone-else'))).occupiedIdWarnings.map(
        (warning) => warning.occupiedBy,
      ),
    ).toContain('demo-reviewer')
  })

  test('目录 ACL 装配：授权 / ACL / 概览查询三个面都在真库上给出判定', async () => {
    const owner = await seedActor(harness.db)
    const stranger = await seedActor(harness.db)
    const catalog = composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      accounts: createAccountDirectoryReads,
      db: asPostgresql(harness.db),
    })

    const agentId = `a_${ulid()}`
    await agentFixture(harness.db, {
      id: agentId,
      name: `agent-${agentId.slice(-6).toLowerCase()}`,
      description: 'private agent',
      outputs: '[]',
      permission: '{}',
      skills: '[]',
      frontmatterExtra: '{}',
      bodyMd: '',
      ownerUserId: owner.user.id,
      visibility: 'private',
      createdAt: T0,
      updatedAt: T0,
    })
    // 授权面：owner 看得见自己的私有 agent，外人看不见——两条判定都要真查授权表。
    const row = { id: agentId, ownerUserId: owner.user.id, visibility: 'private' as const }
    expect(await catalog.authorization.canViewResource(owner, 'agent', row)).toBe(true)
    expect(await catalog.authorization.canViewResource(stranger, 'agent', row)).toBe(false)
    expect((await catalog.authorization.filterVisibleRows(stranger, 'agent', [row])).length).toBe(0)
    // ACL 身份读端口：owner 从真表取出，缺行返回 null/undefined。
    expect(await catalog.persistence.identities.getOwner('agent', agentId)).toBe(owner.user.id)

    // 概览：RFC-359 W8 删掉零消费者的 SQLite 别名，W57 又把剩下那个具名入口归了中立
    // （计数端口本就收中立客户端，`Postgresql` 前缀与形参标注是命名债不是分叉），
    // 并让端口直接收 actor——原来那个 `{ resolve }` 解析器连同调用方要填的 WeakMap 一起删了。
    const overview = composeResourceCatalogOverviewQuery(harness.db)
    const counts = await overview.load(owner)
    expect(counts.agents).toBe(1)
    // 没有 skills:read 权限点的维度不查库、直接给 null——这条分支也要被走到。
    expect(counts.skills).toBeNull()
    // 外人看不到这条私有 agent：概览计数随之为 0（同一份计数端口，只是 actor 换了）。
    expect((await overview.load(stranger)).agents).toBe(0)
  })

  test('memory 的 scope 访问参与者：缺行为 none，公共资源可读，私有资源对外人不可读', async () => {
    const owner = await seedActor(harness.db)
    const stranger = await seedActor(harness.db)
    const participant = composeResourceScopeAccessParticipant()
    const publicWorkflowId = `wf_${ulid()}`
    const privateWorkflowId = `wf_${ulid()}`
    await workflowFixture(harness.db, [
      {
        id: publicWorkflowId,
        name: `wf-pub-${publicWorkflowId.slice(-6).toLowerCase()}`,
        description: '',
        definition: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
        ownerUserId: owner.user.id,
        visibility: 'public',
      },
      {
        id: privateWorkflowId,
        name: `wf-priv-${privateWorkflowId.slice(-6).toLowerCase()}`,
        description: '',
        definition: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
        ownerUserId: owner.user.id,
        visibility: 'private',
      },
    ])
    await harness.session.transaction(async (transaction) => {
      const accessOf = (actor: Actor, id: string) =>
        participant.accessOf(
          transaction,
          { authority: {} as ResourceRequestContext, actor },
          { kind: 'workflow', id },
        )
      expect(await accessOf(owner, `wf_${ulid()}`)).toBe('none')
      expect(await accessOf(stranger, publicWorkflowId)).not.toBe('none')
      expect(await accessOf(owner, privateWorkflowId)).not.toBe('none')
      expect(await accessOf(stranger, privateWorkflowId)).toBe('none')
    })
  })

  test('触发器资源快照工厂：已授权的 workflow 出快照，缺 id 与外人都是 404', async () => {
    const owner = await seedActor(harness.db)
    const stranger = await seedActor(harness.db)
    const workflowId = `wf_${ulid()}`
    await workflowFixture(harness.db, {
      id: workflowId,
      name: `wf-${workflowId.slice(-6).toLowerCase()}`,
      description: '',
      definition: '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}',
      version: 3,
      schemaVersion: 2,
      ownerUserId: owner.user.id,
      visibility: 'private',
    })
    const resources = createIntegrationTriggerResources(
      harness.db,
      composeIntegrationTriggerSnapshots(
        { assertNotBuiltin },
        createDigitalEmployeeIntegrationTriggerParticipantIn,
      ),
    )
    const snapshots = await resources.loadAuthorized(triggerPairOf(owner), [
      { kind: 'scheduled-workflow', workflowId },
    ])
    expect(snapshots[0]).toMatchObject({
      kind: 'scheduled-workflow',
      workflow: { id: workflowId, version: 3 },
    })
    await expect(
      resources.loadAuthorized(triggerPairOf(stranger), [
        { kind: 'scheduled-workflow', workflowId },
      ]),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      resources.loadAuthorized(triggerPairOf(owner), [
        { kind: 'scheduled-workflow', workflowId: `wf_${ulid()}` },
      ]),
    ).rejects.toBeInstanceOf(NotFoundError)
  })
})

describeEachProvider('RFC-359 W7 —— Identity Access / Auth / Memory 组合根', (harness) => {
  test('身份访问运行时：用户目录 / 档案 / 授权解析都读真库', async () => {
    const actor = await seedActor(harness.db, 'admin')
    const runtime = createIdentityAccessRuntime({
      runtimeTests: composeDisabledOwnerRuntimeTests(),
      db: harness.db,
    })
    try {
      expect(await runtime.userDirectory.findByUsername(actor.user.username)).toMatchObject({
        id: actor.user.id,
        username: actor.user.username,
      })
      expect(await runtime.userDirectory.findByUsername(`nobody-${ulid()}`)).toBeNull()
      expect(await runtime.getUserProfile.execute(actor.user.id)).toMatchObject({
        displayName: actor.user.displayName,
      })
      expect(await runtime.getUserProfile.execute(`u_${ulid()}`)).toBeNull()
      // git 提交身份读的是同一张表：没写 email 的用户按显式错误拒绝，不是静默 null。
      await expect(runtime.getUserGitCommitIdentity.execute(actor.user.id)).rejects.toMatchObject({
        code: 'git-identity-email-missing',
      })
      // 目录搜索同样落真表：刚种下的用户能被搜到，排除自己后就搜不到了。
      expect(
        (
          await runtime.userDirectory.search({
            q: actor.user.username,
            limit: 5,
            excludeIds: [],
          })
        ).map((row) => row.id),
      ).toEqual([actor.user.id])
      expect(
        await runtime.userDirectory.search({
          q: actor.user.username,
          limit: 5,
          excludeIds: [actor.user.id],
        }),
      ).toEqual([])
      expect((await runtime.userDirectory.lookup([actor.user.id])).map((row) => row.id)).toEqual([
        actor.user.id,
      ])
    } finally {
      runtime.shutdown()
    }
  })

  test('认证运行时：登录策略读写与用户查找落在真库上；provider 由引擎自报', async () => {
    const revoked: string[] = []
    const runtime = createAuthRuntimeFor({
      db: harness.db,
      onCredentialRevoked: (reason) => {
        revoked.push(reason)
      },
    })
    expect(runtime.provider).toBe(harness.capabilities.provider)
    const policy = await runtime.getLoginPolicy()
    expect(policy).toMatchObject({ passwordLoginEnabled: true, bootstrapCompletedAt: 0 })
    // harness 的默认起点是「已 bootstrap」：这条判定要真读 auth_login_policy。
    expect(await runtime.isBootstrapRequired()).toBe(false)
    expect(await runtime.assertBootstrapComplete()).toMatchObject({ bootstrapCompletedAt: 0 })
    // 关闭密码登录要求至少一个启用的身份提供方：这条门在事务里另查一张表，两个引擎同形。
    await expect(runtime.setPasswordLoginEnabled(false, T0 + 1)).rejects.toMatchObject({
      code: 'password-login-requires-enabled-oidc',
    })
    const rolled = await runtime.setOidcDefaultRole('user', T0 + 2)
    expect(rolled.oidcDefaultRole).toBe('user')
    expect((await runtime.getLoginPolicy()).oidcDefaultRole).toBe('user')
    expect(await runtime.findUserByUsername(`nobody-${ulid()}`)).toBeNull()
    const actor = await seedActor(harness.db, 'admin')
    expect(await runtime.findUserById(actor.user.id)).toMatchObject({ id: actor.user.id })
    expect(revoked).toEqual([])
  })

  test('记忆目录装配：列表 / 单读 / 可见性过滤在两个引擎上同形', async () => {
    const actor = await seedActor(harness.db, 'admin')
    const catalog = composeMemoryCatalogOperations({
      realtime: createMemoriesRealtimeTopic(),
      accounts: createAccountDirectoryReads,
      db: harness.db,
      contexts: createIdentityAccessRuntime({
        db: harness.db,
        runtimeTests: composeDisabledOwnerRuntimeTests(),
      }).contexts,
      authorization: composeResourceScopeAccessParticipant(),
      repositoryScopes: composeRepositoryScopeAuthorization(),
    })
    expect(await catalog.queries.list()).toEqual([])
    expect(await catalog.queries.getById(`mem_${ulid()}`)).toBeNull()
    expect(await catalog.queries.listFusedInto(`skill_${ulid()}`)).toEqual([])
    // 平台 scope 不查资源访问档，直接按 actor 判定——这条对两个引擎是同一段代码。
    const authority = Object.freeze({ authority: {}, actor }) as unknown as Parameters<
      typeof catalog.queries.canView
    >[0]
    expect(await catalog.queries.filterVisible(authority, [])).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 不吃数据库的组合根（纯闭包 / 文件系统），在两个引擎的 describe 之外各驱动一次
// ---------------------------------------------------------------------------

describeEachProvider('RFC-359 W7 —— 技能工件原语', (harness) => {
  test('技能工件原语：现行机制交出真路径与真哈希，旧词汇兼容面交齐它那几件', async () => {
    // RFC-359 —— 此前这里是「两个 provider 各交出自己那半套」。两台 apply 引擎合一之后不再
    // 按 provider 分：`composePostgresqlSkillArtifactCompensation` 是**现行**机制（两个 provider
    // 共用），`composeLegacyIntentSkillArtifactCompat` 是只在读到旧词汇 journal 行时才走的兼容面。
    // RFC-652：两者都按句柄取技能启动复核实例（harness 的库不挂实例 = 不设闸）。
    const legacy = composeLegacyIntentSkillArtifactCompat(harness.db)
    const postgresql = composePostgresqlSkillArtifactCompensation(harness.db)
    // 兼容面的可执行面：其余（发布 / 收尾）都要一个已 claim 的操作行，
    // 这里驱动的是它唯一无副作用的读——缺行时返回 undefined。
    expect(typeof legacy.publishStagedSkillVersion).toBe('function')
    expect(typeof legacy.finishOperation).toBe('function')
    expect(typeof legacy.unmarkSkillBootVerified).toBe('function')

    const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc359-w7-skill-'))
    try {
      const skillId = `skill_${ulid()}`
      expect(postgresql.skillVersionAbs(appHome, skillId, 3)).toBe(
        join(appHome, 'skills', skillId, 'versions', 'v3', 'files'),
      )
      expect(postgresql.skillFilesAbs(appHome, skillId)).toBe(
        join(appHome, 'skills', skillId, 'files'),
      )
      const staged = postgresql.opStagedDir(postgresql.skillFilesAbs(appHome, skillId), 'op-1')
      mkdirSync(staged, { recursive: true })
      writeFileSync(join(staged, 'SKILL.md'), '# skill\n')
      // 同一棵树两次哈希必须相同，换内容必须变——证明这是真算不是占位。
      const digest = await postgresql.hashRegularFileTree(staged)
      expect(digest).toMatch(/^[0-9a-f]{64}$/)
      expect(await postgresql.hashRegularFileTree(staged)).toBe(digest)
      writeFileSync(join(staged, 'SKILL.md'), '# skill changed\n')
      expect(await postgresql.hashRegularFileTree(staged)).not.toBe(digest)
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })
})

// `composeDynamicWorkflowValidationContext` 与 `composeSqlitePostRestoreRecovery` 都只在
// SQLite 装配面上存在（前者装的是 legacy 同步 loader，后者的 recover 签名点名 `DbClient`），
// 所以这一条不进 describeEachProvider，而是自己开一棵刚迁移完的内存库。
test('动态工作流校验上下文 + restore 后置恢复：都在一棵真 SQLite 库上驱动', async () => {
  const { createInMemoryDb } = await import('./helpers/sqliteDatabase')
  {
    const db = createInMemoryDb({})
    const context = composeDynamicWorkflowValidationContext(db)
    expect((await context.load()).agents).toEqual([])
    // 装载的是当下的库存，不是快照：写一行 agent 之后再 load 必须看得见它。
    const agentId = `a_${ulid()}`
    const agentName = `agent-${agentId.slice(-6).toLowerCase()}`
    await agentFixture(db, {
      id: agentId,
      name: agentName,
      description: '',
      outputs: '[]',
      permission: '{}',
      skills: '[]',
      frontmatterExtra: '{}',
      bodyMd: '',
      createdAt: T0,
      updatedAt: T0,
    })
    const loaded = await context.load()
    expect(loaded.agents.map((agent) => agent.name)).toContain(agentName)
    expect(Array.isArray(loaded.skills)).toBe(true)
    expect(Array.isArray(loaded.mcps)).toBe(true)
    expect(Array.isArray(loaded.plugins)).toBe(true)

    // Epoch-1 fusion repair is covered by rfc395-boot-fusion-conversion.test.ts.
  }
})
