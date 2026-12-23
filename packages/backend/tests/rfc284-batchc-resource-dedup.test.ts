import { convertedAgentFixture } from './helpers/model/frozenAgent'
import { type PersistenceTables, tablesOf } from '@/platform/persistence/sessionTables'
// RFC-284 批 C（T9/T10/T11）——资源侧去重的行为锁与结构锁。
//
// T9  §2.1 反查泛型：四域（mcp/plugin/managed-skill/dependsOn）收编
//     resourceRefs.findAgentsReferencingIdInJsonColumn——命中/未命中/损坏行
//     fail-closed/LIKE 粗过滤误报被 matcher 拒绝 四路行为锁 + 「域文件不再自带
//     LIKE 扫描」结构锁。
// T9  §2.2 scheduled 引用扫描：三域收编 scheduledTaskRefs.scheduledRowsReferencing
//     ——kind 过滤/payload 键匹配/损坏 payload 跳过；叶子模块零 service 依赖
//     （workflow⇄scheduledTasks 成环的规避是该落位的存在理由）。
// T10 §2.3 grant 单点：「谁被授权了这个资源」按类型 + 资源 id 取（RFC-735：断言改在生产的
//     `foreignResourceGrantRows.ts` 上，原先的两个自由函数没有生产读者，已删）；
//     §2.4 快照式可见性 isVisibleToAudienceSnapshot 的
//     角色×关系×可见性 全矩阵（迁移前后判定不变的快照锁——admin 分支入函数，
//     ws/registry 对上游 aclBypassShortCircuit 的正确性依赖就此消除）。
// T11 §2.5 skill 唯一性：ownerScopedNameWhere 三态（占用/他人同名不占用/
//     NULL-owner 域隔离）+ isOwnerNameUniqueViolation 对新旧两代错误文案的识别。
import { type AgentFixtureSpec, agentFixture } from './helpers/model'

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'
import type { PersistenceDb } from '../src/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  createAgentMcpReferenceLookup,
  createAgentPluginReferenceLookup,
  createAgentSkillReferenceLookup,
  createAgentDependencyReferenceLookup,
} from '../src/modules/resource-catalog/infrastructure/referenceLookup'
import { createForeignResourceGrantRows } from '../src/modules/resource-catalog/infrastructure/foreignResourceGrantRows'
import { findAgentsUsingManagedSkill } from '../src/modules/resource-catalog/infrastructure/legacy/skillReferenceGuard'
import { findAgentsDependingOn } from './helpers/agentDeps'
import { isOwnerNameUniqueViolation } from '../src/modules/resource-catalog/infrastructure/ownerScopedName'
import { isVisibleToAudienceSnapshot } from '../src/modules/resource-catalog/domain/resourceAccess'
import { loadGrantLevel } from '../src/modules/resource-catalog/infrastructure/resourceVisibility'
import { scheduledRowsReferencing } from '../src/modules/resource-catalog/domain/scheduledTaskRefs'
import { isSkillNameOccupiedForOwner } from '../src/modules/resource-catalog/infrastructure/legacy/skill'

const SRC = (p: string): string => readFileSync(resolve(import.meta.dir, '..', 'src', p), 'utf8')

function agentRow(overrides: Partial<AgentFixtureSpec>): AgentFixtureSpec {
  return {
    id: ulid(),
    name: `a-${ulid().slice(-8)}`,
    outputs: '[]',
    permission: '{}',
    skills: '[]',
    frontmatterExtra: '{}',
    bodyMd: '',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function findArrayReferences(db: PersistenceDb, kind: 'mcp' | 'plugin' | 'agent', id: string) {
  const lookup =
    kind === 'mcp'
      ? createAgentMcpReferenceLookup(db)
      : kind === 'plugin'
        ? createAgentPluginReferenceLookup(db)
        : createAgentDependencyReferenceLookup(db)
  return lookup.find(id)
}

describeEachProvider('rfc284 批C T9 §2.1 — 反查泛型四域行为锁', (harness) => {
  test('mcp/plugin 数组域：命中、未命中、损坏行 fail-closed、结构误报被 matcher 拒', async () => {
    const db = harness.db
    const hit = agentRow({ name: 'hit', mcp: '["M1","M2"]', plugins: '["P1"]' })
    const miss = agentRow({ name: 'miss', mcp: '["M9"]', plugins: '["P9"]' })
    // 损坏 JSON：LIKE 命中但 parse 抛 → fail-closed 空处理
    const corrupt = agentRow({ name: 'corrupt', mcp: '"M1"广告[', plugins: '{"P1"广告' })
    // LIKE 命中（子串 "P1" 在场）但形状不是数组 → matcher 拒
    const shapeMiss = agentRow({ name: 'shape', plugins: '{"x":"P1"}' })
    await convertedAgentFixture(db, [hit, miss, corrupt, shapeMiss])

    const mcpRefs = await findArrayReferences(db, 'mcp', 'M1')
    expect(mcpRefs.map((r) => r.name)).toEqual(['hit'])
    // 统一行形状（RFC-284 T9：ReferencingAgentRow 单点）
    expect(mcpRefs[0]).toEqual({
      id: hit.id,
      name: 'hit',
      ownerUserId: null,
      visibility: 'public',
    })

    const pluginRefs = await findArrayReferences(db, 'plugin', 'P1')
    expect(pluginRefs.map((r) => r.name)).toEqual(['hit'])
  })

  test('managed-skill 对象域：skillId 精确匹配；非 managed 或它键同值不命中（LIKE 误报拒）', async () => {
    const db = harness.db
    const hit = agentRow({
      name: 'hit',
      skills: '[{"kind":"managed","skillId":"S1"}]',
    })
    // note 值里出现 "S1"（LIKE 预过滤必命中），但 skillId 是别的 → 必须拒
    const likeTrap = agentRow({
      name: 'trap',
      skills: '[{"kind":"managed","skillId":"S2","note":"S1"}]',
    })
    const projectKind = agentRow({
      name: 'proj',
      skills: '[{"kind":"project","skillId":"S1"}]',
    })
    await convertedAgentFixture(db, [hit, likeTrap, projectKind])
    const refs = await findAgentsUsingManagedSkill(createAgentSkillReferenceLookup(db), 'S1')
    expect(refs.map((r) => r.name)).toEqual(['hit'])
  })

  test('dependsOn 字符串数组域：includes 精确匹配（前缀相似 id 不误报）', async () => {
    const db = harness.db
    const hit = agentRow({ name: 'hit', dependsOn: '["A1","A2"]' })
    // "A1x" 含子串 A1 但整串不等 → 不误报（LIKE `%"A1"%` 也不命中该行，属双保险）
    const near = agentRow({ name: 'near', dependsOn: '["A1x"]' })
    await agentFixture(db, [hit, near])
    expect(
      await findAgentsDependingOn(
        {
          findDependents: async (agentId) => {
            return (await findArrayReferences(db, 'agent', agentId)).map(({ id, name }) => ({
              id,
              name,
            }))
          },
        },
        'A1',
      ),
    ).toEqual([{ id: hit.id, name: 'hit' }])
  })
})

describe('rfc284 批C T9 §2.1 — 反查泛型四域结构锁', () => {
  test('结构锁：四域反查统一走关系表，workflow 走当前 revision 的依赖索引', () => {
    for (const f of ['modules/resource-catalog/infrastructure/legacy/skillReferenceGuard.ts']) {
      expect(SRC(f)).not.toContain('like(agents.')
    }
    // RFC-467: `agentDeps` (only the RFC-349 injection oracle used it) moved to the test helpers.
    expect(readFileSync(resolve(import.meta.dir, 'helpers', 'agentDeps.ts'), 'utf8')).not.toContain(
      'like(agents.',
    )
    for (const [f, _column, collector] of [
      // RFC-359 W4-D16：Mcp 仓库只剩一份中立实现。
      [
        'modules/resource-catalog/infrastructure/mcpRepository.ts',
        'mcp',
        'createAgentMcpReferenceLookup',
      ],
      [
        'modules/resource-catalog/infrastructure/pluginRepository.ts',
        'plugins',
        'createAgentPluginReferenceLookup',
      ],
    ] as const) {
      const source = SRC(f)
      expect(source).not.toContain('like(agents.')
      expect(source).toContain(`${collector}(`)
    }
    // RFC-454: the `services/resourceRefs.ts` re-export is deleted; consumers take the implementation (or shared).
    expect(existsSync(resolve(import.meta.dir, '..', 'src', 'services', 'resourceRefs.ts'))).toBe(
      false,
    )
    expect(SRC('modules/resource-catalog/infrastructure/legacy/resourceRefs.ts')).not.toContain(
      'findAgentsReferencingIdInJsonColumn',
    )
    const adapter = SRC('modules/resource-catalog/infrastructure/referenceLookup.ts')
    // RFC-395 F-F1：保留集中反查与精确匹配的意图，JSON 粗过滤已由关系表取代。
    expect(adapter).not.toMatch(/\b(?:like|ilike)\s*\(|matchesStoredAgentReference|JSON\.parse/)
    for (const table of ['agentMcpRefs', 'agentPluginRefs', 'agentSkillRefs', 'agentDependencies'])
      expect(adapter).toContain(table)
    expect(adapter).toContain('exists(')
    expect(adapter).toContain('eq(relation.agentId, agents.id)')
    expect(adapter).toContain('eq(target, id)')
    expect(adapter).toContain('workflowDependencyIndex: index')
    expect(adapter).toContain('eq(index.revision, workflows.version)')
    expect(adapter).toContain('eq(index.selectorValue, value)')
    expect(adapter).toContain("kind === 'agent' ? 'id' : 'name'")
    expect(existsSync(resolve(import.meta.dir, '..', 'src', 'services/mcp.ts'))).toBe(false)
    expect(existsSync(resolve(import.meta.dir, '..', 'src', 'services/plugin.ts'))).toBe(false)
  })
})

describe('rfc284 批C T9 §2.2 — scheduled 引用扫描单点', () => {
  const rows = [
    { id: 's1', launchKind: 'agent', launchPayload: '{"agentId":"A1"}' },
    { id: 's2', launchKind: 'workflow', launchPayload: '{"workflowId":"W1"}' },
    { id: 's3', launchKind: 'workgroup', launchPayload: '{"workgroupId":"G1"}' },
    { id: 's4', launchKind: 'agent', launchPayload: '{"agentId":"A2"}' },
    { id: 's5', launchKind: 'agent', launchPayload: '{broken' },
    // kind 错位：payload 有 agentId 但 kind 是 workflow → 不命中
    { id: 's6', launchKind: 'workflow', launchPayload: '{"agentId":"A1"}' },
  ]

  test('kind 过滤 + payload 键匹配 + 损坏 payload 跳过', () => {
    expect(
      scheduledRowsReferencing(rows, { launchKind: 'agent', payloadKey: 'agentId', id: 'A1' }).map(
        (r) => r.id,
      ),
    ).toEqual(['s1'])
    expect(
      scheduledRowsReferencing(rows, {
        launchKind: 'workflow',
        payloadKey: 'workflowId',
        id: 'W1',
      }).map((r) => r.id),
    ).toEqual(['s2'])
    expect(
      scheduledRowsReferencing(rows, {
        launchKind: 'workgroup',
        payloadKey: 'workgroupId',
        id: 'G1',
      }).map((r) => r.id),
    ).toEqual(['s3'])
    expect(
      scheduledRowsReferencing(rows, { launchKind: 'agent', payloadKey: 'agentId', id: 'NOPE' }),
    ).toEqual([])
  })

  test('结构锁：叶子模块零依赖（workflow⇄scheduledTasks 成环规避）+ 三域已委托', () => {
    const leaf = SRC('modules/resource-catalog/domain/scheduledTaskRefs.ts')
    expect(leaf).not.toContain("from '@/services")
    expect(leaf).not.toContain("from './")
    for (const f of [
      'modules/resource-catalog/infrastructure/agentPersistenceSemantics.ts',
      'modules/resource-catalog/infrastructure/workflowPersistenceSemantics.ts',
      'modules/resource-catalog/composition/workgroupOperations.ts',
    ]) {
      expect(SRC(f)).toContain('scheduledRowsReferencing(')
      expect(SRC(f)).toContain("from '../domain/scheduledTaskRefs'")
    }
    expect(SRC('modules/resource-catalog/infrastructure/workgroupRepository.ts')).toContain(
      'deps.scheduledReferences(scheduledRows, input.id)',
    )
    // RFC-438：定时任务服务迁入 integration application，不再转出这个 legacy 叶子（application 不 import services/）；
    // 设计命名的导出面就是叶子本身。
    expect(SRC('modules/resource-catalog/domain/scheduledTaskRefs.ts')).toContain(
      'export function scheduledRowsReferencing',
    )
    expect(SRC('modules/integration/application/scheduledTasks.ts')).not.toContain(
      'scheduledRowsReferencing',
    )
  })
})

describeEachProvider('rfc284 批C T10 §2.3 — grant 单点等价', (harness) => {
  test('被授权人按类型 + 资源 id 取、跨类型隔离；单行档位走同一个条件', async () => {
    const db = harness.db
    const { users, resourceGrants } = tablesOf(db)
    // FK：user_id → users.id（cascade），先立最小用户行
    await db.insert(users).values(
      ['u1', 'u2', 'u3', 'u4'].map(
        (id) =>
          ({
            id,
            username: id,
            displayName: id,
            passwordHash: 'x',
            role: 'user',
            status: 'active',
            createdAt: 0,
            updatedAt: 0,
          }) as typeof users.$inferInsert,
      ),
    )
    const g = (resourceType: 'workflow' | 'mcp', resourceId: string, userId: string) =>
      ({
        resourceType,
        resourceId,
        userId,
        addedBy: 'test',
        addedAt: 0,
      }) as PersistenceTables['resourceGrants']['$inferInsert']
    await db.insert(resourceGrants).values([
      g('workflow', 'W1', 'u1'),
      g('workflow', 'W1', 'u2'),
      g('workflow', 'W2', 'u3'),
      g('mcp', 'W1', 'u4'), // 同 id 异类型
    ])
    const { granteeUserIds } = createForeignResourceGrantRows(db)
    expect([...(await granteeUserIds('workflow', 'W1'))].sort()).toEqual(['u1', 'u2'])
    expect(await granteeUserIds('workflow', 'W9')).toEqual([])
    expect(await granteeUserIds('mcp', 'W1')).toEqual(['u4'])
    // `grantsOfResourceWhere` 的消费者：某人对某一行的档位（可见 / 可编辑判定的点查）。
    expect(await loadGrantLevel(db, 'workflow', 'W1', 'u1')).toBe('read')
    expect(await loadGrantLevel(db, 'mcp', 'W1', 'u1')).toBeNull()
    expect(await loadGrantLevel(db, 'workflow', 'W2', 'u1')).toBeNull()
  })
})

describe('rfc284 批C T10 §2.4 — 快照式可见性全矩阵（迁移快照锁）', () => {
  const snap = (
    visibility: 'public' | 'private',
    ownerUserId: string | null,
    granted: string[],
  ) => ({
    visibility,
    ownerUserId,
    grantedUserIds: new Set(granted),
  })

  test('持有 resource-acl:bypass 恒可见（registry 不依赖上游捷径保正确性）', () => {
    expect(
      isVisibleToAudienceSnapshot(
        'stranger',
        { bypass: true, private: false },
        snap('private', 'owner', []),
      ),
    ).toBe(true)
  })

  test('无 bypass 的矩阵：public 恒见；private 看 owner/grant；旁人不可见', () => {
    // public × 当事人/旁人
    expect(
      isVisibleToAudienceSnapshot(
        'owner',
        { bypass: false, private: false },
        snap('public', 'owner', []),
      ),
    ).toBe(true)
    expect(
      isVisibleToAudienceSnapshot(
        'stranger',
        { bypass: false, private: false },
        snap('public', 'owner', []),
      ),
    ).toBe(true)
    // private × owner
    expect(
      isVisibleToAudienceSnapshot(
        'owner',
        { bypass: false, private: true },
        snap('private', 'owner', []),
      ),
    ).toBe(true)
    // private × grant
    expect(
      isVisibleToAudienceSnapshot(
        'g1',
        { bypass: false, private: true },
        snap('private', 'owner', ['g1']),
      ),
    ).toBe(true)
    // private × 旁人
    expect(
      isVisibleToAudienceSnapshot(
        'stranger',
        { bypass: false, private: true },
        snap('private', 'owner', ['g1']),
      ),
    ).toBe(false)
    // NULL owner（系统行）：不因 null 比较意外放行
    expect(
      isVisibleToAudienceSnapshot(
        'stranger',
        { bypass: false, private: true },
        snap('private', null, []),
      ),
    ).toBe(false)
    expect(
      isVisibleToAudienceSnapshot(
        'owner',
        { bypass: false, private: false },
        snap('private', 'owner', ['owner']),
      ),
    ).toBe(false)
  })

  test('迁移结构锁：registry 两处受众判定与 mcpRuntimeTestTransitions 均已委托；status 检查留调用方', () => {
    const registry = SRC('modules/runtime-management/infrastructure/realtimeWebSocketChannels.ts')
    expect(registry.split('visibleToAudienceSnapshot(').length - 1).toBeGreaterThanOrEqual(3)
    // RFC-359 W4-D16：services/mcpRuntimeTestTransitions.ts 门面已退役（零生产消费）。
    // W4-D23c：ACL 失效那一支的 SQLite 同步孪生（legacy 里的 `transitionMcpAclRuntimeTestsInTx`）
    // 也退役了——它零生产调用方，两个 provider 早已跑中立的这一份。委托关系因此直接看**活着的**实现。
    const trans = SRC('modules/resource-catalog/infrastructure/mcpRuntimeTestTransitions.ts')
    expect(trans).toContain("accountPermissions.has('resource-acl:bypass')")
    expect(trans).toContain("account?.status === 'active' &&")
  })
})

describeEachProvider('rfc284 批C T11 — skill 唯一性三态', (harness) => {
  test('占用/他人同名不占用/NULL-owner 域隔离', async () => {
    const db = harness.db
    const { skills } = tablesOf(db)
    await db.insert(skills).values([
      {
        id: ulid(),
        name: 'dup',
        ownerUserId: 'u1',
        contentVersion: 1,
        createdAt: 0,
        updatedAt: 0,
      } as PersistenceTables['skills']['$inferInsert'],
      {
        id: ulid(),
        name: 'sysdup',
        ownerUserId: null,
        contentVersion: 1,
        createdAt: 0,
        updatedAt: 0,
      } as PersistenceTables['skills']['$inferInsert'],
    ])
    expect(await isSkillNameOccupiedForOwner(db, 'dup', 'u1')).toBe(true) // 占用
    expect(await isSkillNameOccupiedForOwner(db, 'dup', 'u2')).toBe(false) // 他人域自由
    expect(await isSkillNameOccupiedForOwner(db, 'dup', null)).toBe(false) // NULL 域自由
    expect(await isSkillNameOccupiedForOwner(db, 'sysdup', null)).toBe(true) // NULL 域占用
    expect(await isSkillNameOccupiedForOwner(db, 'free', 'u1')).toBe(false)
  })
})

describe('rfc284 批C T11 — 错误识别收编', () => {
  test('isOwnerNameUniqueViolation 识别新（表达式索引）旧（单列）两代文案、拒无关错误', () => {
    expect(
      isOwnerNameUniqueViolation(
        new Error('UNIQUE constraint failed: index skills_owner_name_unique'),
        'skills',
        'skills_owner_name_unique',
      ),
    ).toBe(true)
    expect(
      isOwnerNameUniqueViolation(
        new Error('UNIQUE constraint failed: skills.name'),
        'skills',
        'skills_owner_name_unique',
      ),
    ).toBe(true)
    expect(
      isOwnerNameUniqueViolation(
        new Error('FOREIGN KEY constraint failed'),
        'skills',
        'skills_owner_name_unique',
      ),
    ).toBe(false)
    // RFC-401 T5：skills 行只由唯一的 skill 写入参与者插入，它的那一处 catch 收编了同一个识别（结构锁）；legacy 的两处
    // reserve 插入随旧生命周期删除。
    const legacy = SRC('modules/resource-catalog/infrastructure/legacy/skill.ts')
    const participant = SRC('modules/resource-catalog/infrastructure/skillMutationParticipant.ts')
    for (const src of [legacy, participant])
      expect(src).not.toContain('skills_owner_name_unique|UNIQUE constraint failed')
    expect(legacy).not.toContain('isOwnerNameUniqueViolation(')
    expect(
      participant.split("isOwnerNameUniqueViolation(error, 'skills', 'skills_owner_name_unique')")
        .length - 1,
    ).toBe(1)
  })
})
