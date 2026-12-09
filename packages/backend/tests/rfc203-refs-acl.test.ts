import { deleteAgent, deleteWorkgroup } from './helpers/resourceCatalogDeletion'
// RFC-203 T6 —— 删除/改名拒绝详情的 principal-aware 披露（deleteWorkflow 先例
// 推广到全部引用发射点）。
//
// LOCKS（rfc099 隐藏语义在错误详情面的延伸）：
//   1. 形状：拒绝详情恒为 { visible: [{id,name}], hiddenCount }——legacy 裸
//      数组（referencedBy / workflows / agents / scheduledTaskIds）不得回潮；
//   2. 不泄名：他人的 PRIVATE 引用资源对非 admin 只贡献 hiddenCount，名字
//      绝不进 payload（404 同形隐藏纪律的一致延伸）；
//   3. 可见即列名：public / 本人 / admin 视角下引用名单完整；
//   4. 计划（schedule）走成员私有规则（owner / tasks:read:all），非 ACL 表。
import { patchAgentFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'
import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { AuthorityClaimRegistry } from '../src/modules/identity-access/application/operationContext'
import { composeMcpCatalog } from '../src/modules/resource-catalog/composition/mcpOperations'
import { composeResourceCatalogFor } from '../src/modules/resource-catalog/composition/providerResourceCatalog'
import { ResourceOperationCoordinator } from '../src/modules/resource-catalog/infrastructure/resourceOperationCoordinator'

import { ConflictError } from '../src/platform/errors/domainErrors'
import {
  createMcpForTest as createMcp,
  deleteMcpForTest as deleteMcp,
  type McpCatalogTestBinding as McpServiceBinding,
} from './helpers/mcpServiceBinding'
import { createAgent } from './helpers/model/resourceWrites'
import { QUIET_ACL_CHANGE_NOTICE } from './helpers/webSocketRevalidation'
import { createAccountDirectoryReads } from '@/modules/identity-access/infrastructure/accountDirectoryReads'
import { composeResourceAclContributions } from '@/bootstrap/resourceAclContributions'

function actorOfUser(id: string, role: 'admin' | 'user'): Actor {
  return buildActor({
    user: { id, username: `u-${id}`, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

async function seedUser(db: PersistenceDb, id: string, role: 'admin' | 'user'): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: `u-${id}`,
    displayName: id,
    role,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
}

function mcpBinding(db: PersistenceDb, actor: Actor): McpServiceBinding {
  const catalog = composeMcpCatalog({
    aclChangeNotice: QUIET_ACL_CHANGE_NOTICE,
    db,
    coordinator: new ResourceOperationCoordinator(),
    nextMutationTimestamp: async (mcp) => mcp.updatedAt + 1,
    runtime: Object.freeze({
      prepareDelete: async () => undefined,
      reconcileDurableIntents: async () => undefined,
    }),
    lifecycle: Object.freeze({
      transitionMutation: async () => undefined,
      deletePrepared: async () => undefined,
    }),
    resourceCatalog: composeResourceCatalogFor({
      aclContributions: composeResourceAclContributions(),
      accounts: createAccountDirectoryReads,
      db,
    }),
  })
  const authority = new AuthorityClaimRegistry().mintDirectAuthority(
    { userId: actor.user.id, source: actor.source },
    { ...actor, userId: actor.user.id },
  ).actor
  return Object.freeze({ catalog, authority })
}

const AGENT_BASE = {
  description: '',
  outputs: [],
  syncOutputsOnIterate: true,
  permission: {},
  skills: [],
  dependsOn: [],
  mcp: [],
  plugins: [],
  frontmatterExtra: {},
  bodyMd: '',
}

// RFC-223 PR7 —— canonical-id fence 源级锁。delete/rename never resolve
// identity through a mutable name; each transaction re-reads by the URL id.
// bun:sqlite 驱动同步完成一切 await，进程内交错无法在单测里确定性构造——
// 按仓规以源级断言锁住 fence 不被 refactor 拆掉；happy path 无误伤由本文件
// 与 agents/rfc165 系列的全部删除/改名行为测试保证。
describe('RFC-203 T6 实现门 P1：agent identity fence（源级锁）', () => {
  test('deleteAgent 与 renameAgent 的事务体都以 id fence 开场', () => {
    const repository = readFileSync(
      resolve(import.meta.dir, '../src/modules/resource-catalog/infrastructure/agentRepository.ts'),
      'utf8',
    )
    const deletion = repository.slice(
      repository.indexOf('async delete('),
      repository.indexOf('async rename('),
    )
    expect(deletion).toContain('.where(eq(agents.id, id))')
    expect(deletion.indexOf('.where(eq(agents.id, id))')).toBeLessThan(
      deletion.indexOf('assertDeleteInTransaction'),
    )
    expect(deletion.indexOf('assertDeleteInTransaction')).toBeLessThan(
      deletion.indexOf('.delete(agents)'),
    )
    // RFC-401 T6: the legacy `renameAgent` is deleted; the ordinary rename is the repository's, behind the
    // application's govern gate.
    const rename = repository.slice(repository.indexOf('async rename('))
    expect(rename).toContain('.where(eq(agents.id, id))')
    expect(rename.indexOf('.where(eq(agents.id, id))')).toBeLessThan(
      rename.indexOf('.update(agents)'),
    )
    expect(rename.indexOf('fence.expectedUpdatedAt')).toBeLessThan(
      rename.indexOf('.update(agents)'),
    )
    const application = readFileSync(
      resolve(
        import.meta.dir,
        '../src/modules/resource-catalog/application/agents/agentApplication.ts',
      ),
      'utf8',
    )
    const renameCommand = application.slice(application.indexOf('async rename('))
    expect(renameCommand.indexOf('requireResourceGovern(')).toBeGreaterThan(-1)
    expect(renameCommand.indexOf('requireResourceGovern(')).toBeLessThan(
      renameCommand.indexOf('deps.repository.rename('),
    )
  })
})

describeEachProvider('RFC-203 T6 引用披露 ACL', (harness) => {
  let db: PersistenceDb
  const owner = actorOfUser('u-owner', 'user')
  const admin = actorOfUser('u-admin', 'admin')

  beforeEach(async () => {
    db = harness.db
    await seedUser(db, 'u-owner', 'user')
    await seedUser(db, 'u-other', 'user')
    await seedUser(db, 'u-admin', 'admin')
  })

  async function seedWorkflowUsing(agentId: string, visibility: 'public' | 'private') {
    await workflowFixture(db, {
      id: ulid(),
      name: `wf-${visibility}`,
      definition: JSON.stringify({
        $schema_version: 1,
        nodes: [{ id: 'n1', kind: 'agent-single', agentId }],
        edges: [],
      }),
      version: 1,
      ownerUserId: 'u-other',
      visibility,
      createdAt: 1,
      updatedAt: 1,
    })
  }

  test('agent-in-use：他人私有工作流只计数不泄名；admin 全可见', async () => {
    const agent = await createAgent(db, { name: 'ax', ...AGENT_BASE })
    await seedWorkflowUsing(agent.id, 'private')
    await seedWorkflowUsing(agent.id, 'public')

    // 非 admin 的资源 owner：public 名单可见，私有只进 hiddenCount。
    try {
      await deleteAgent(db, agent.id, owner)
      throw new Error('expected ConflictError')
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictError)
      const d = (err as ConflictError).details as {
        visible: Array<{ name: string }>
        hiddenCount: number
      }
      expect(d.visible.map((v) => v.name)).toEqual(['wf-public'])
      expect(d.hiddenCount).toBe(1)
      expect(JSON.stringify(d)).not.toContain('wf-private')
      // legacy 键零回潮
      expect(JSON.stringify(d)).not.toContain('referencedBy')
    }

    // admin：两条全列名。
    try {
      await deleteAgent(db, agent.id, admin)
      throw new Error('expected ConflictError')
    } catch (err) {
      const d = (err as ConflictError).details as {
        visible: Array<{ name: string }>
        hiddenCount: number
      }
      expect(d.visible.map((v) => v.name).sort()).toEqual(['wf-private', 'wf-public'])
      expect(d.hiddenCount).toBe(0)
    }
  })

  test('reverse dependsOn disclosure 按 referencing id 过滤，不被跨 owner 同名粗筛行污染', async () => {
    const target = await createAgent(
      db,
      { name: 'target', ...AGENT_BASE },
      { ownerUserId: owner.user.id },
    )
    const dependent = await createAgent(
      db,
      { name: 'same-ref', ...AGENT_BASE, dependsOn: [target.id] },
      { ownerUserId: owner.user.id },
    )
    const coarseOnly = await createAgent(
      db,
      { name: 'same-ref', ...AGENT_BASE },
      { ownerUserId: 'u-other' },
    )
    // A substring prefilter would include this valid dangling reference, while
    // the relation's exact identity must reject it. The two rows share a display name,
    // so a name-based second filter would incorrectly re-introduce this
    // private row and disclose its existence through hiddenCount.
    await patchAgentFixture(
      db,
      { id: coarseOnly.id },
      {
        dependsOn: [`coarse-${target.id}-suffix`],
        visibility: 'private',
      },
    )

    try {
      await deleteAgent(db, target.id, owner)
      throw new Error('expected ConflictError')
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictError)
      const details = (err as ConflictError).details as {
        visible: Array<{ id: string; name: string }>
        hiddenCount: number
      }
      expect(details).toEqual({
        visible: [{ id: dependent.id, name: dependent.name }],
        hiddenCount: 0,
      })
      expect(JSON.stringify(details)).not.toContain(coarseOnly.id)
    }
  })

  test('mcp-still-referenced：他人私有代理引用只计数不泄名', async () => {
    const binding = mcpBinding(db, owner)
    const mcp = await createMcp(binding, {
      name: 'm1',
      description: '',
      type: 'local',
      config: { command: ['echo'] },
      enabled: true,
    })
    const publicUser = await createAgent(db, {
      name: 'pub-user',
      ...AGENT_BASE,
      mcp: [mcp.id],
    })
    await patchAgentFixture(db, { id: publicUser.id }, { visibility: 'public' })
    // 他人私有代理也引用 m1
    await createAgent(db, { name: 'priv-user', ...AGENT_BASE, mcp: [mcp.id] })
    await patchAgentFixture(
      db,
      { name: 'priv-user' },
      { ownerUserId: 'u-other', visibility: 'private' },
    )

    try {
      await deleteMcp(binding, mcp.id)
      throw new Error('expected ConflictError')
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictError)
      const d = (err as ConflictError).details as {
        visible: Array<{ name: string }>
        hiddenCount: number
      }
      expect(d.visible.map((v) => v.name)).toEqual(['pub-user'])
      expect(d.hiddenCount).toBe(1)
      expect(JSON.stringify(d)).not.toContain('priv-user')
    }
  })

  test('workgroup-scheduled-referenced：他人计划只计数；tasks:read:all 全可见', async () => {
    const workgroupId = ulid()
    const { workgroups, scheduledTasks } = tablesOf(db)
    await insertOne(db, workgroups, {
      id: workgroupId,
      name: 'wg1',
      description: '',
      mode: 'free_collab',
      ownerUserId: 'u-owner',
      visibility: 'public',
      createdAt: 1,
      updatedAt: 1,
    })
    await insertOne(db, scheduledTasks, {
      id: ulid(),
      name: 'their-nightly',
      ownerUserId: 'u-other',
      launchKind: 'workgroup',
      launchPayload: JSON.stringify({ workgroupId }),
      scheduleSpec: JSON.stringify({ kind: 'daily', at: '09:00', timezone: 'UTC' }),
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    })

    try {
      await deleteWorkgroup(
        db,
        workgroupId,
        { expectedVersion: 1, clientMutationId: ulid(), confirm: 'wg1' },
        { kind: 'actor', actor: owner },
      )
      throw new Error('expected ConflictError')
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictError)
      const d = (err as ConflictError).details as {
        visible: Array<{ name: string }>
        hiddenCount: number
      }
      expect(d.visible).toEqual([])
      expect(d.hiddenCount).toBe(1)
      expect(JSON.stringify(d)).not.toContain('their-nightly')
      expect(JSON.stringify(d)).not.toContain('scheduledTaskIds')
    }

    try {
      await deleteWorkgroup(
        db,
        workgroupId,
        { expectedVersion: 1, clientMutationId: ulid(), confirm: 'wg1' },
        { kind: 'actor', actor: admin },
      )
      throw new Error('expected ConflictError')
    } catch (err) {
      const d = (err as ConflictError).details as {
        visible: Array<{ name: string }>
        hiddenCount: number
      }
      expect(d.visible.map((v) => v.name)).toEqual(['their-nightly'])
      expect(d.hiddenCount).toBe(0)
    }
  })
})
