import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
// RFC-359 W4-D5 —— knowledge-evolution 融合仓库与 resource-catalog 技能版本提交 participant 合一之后，
// 同一段断言在两个引擎上各跑一遍：apply 把技能版本推进、记忆标记为已融合、提案目录发布收在一个事务序列里；
// 技能操作锁撞库经能力矩阵归类成同一个 ConflictError；CAS / 决策认领 / 取消认领的前置条件；
// provenance 修复经 memory 的 participant 逐条改判；决策恢复把中断的 apply 前滚或回滚。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'

import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeFusionPersistenceFor } from '@/modules/knowledge-evolution/composition/fusion'

import { composeSkillMemoryFusionParticipantFactory } from '@/modules/memory/composition'

import { describeEachProvider } from './helpers/eachProvider'
import { composeStandaloneSkillVersionCommitParticipantFactory } from './helpers/resourceCatalog'
import type { FusionPersistenceRecord } from '@/modules/knowledge-evolution/domain/fusionRow'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

import { createFusionSkillRows } from '@/modules/resource-catalog/composition/fusionSkillRows'
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'rfc359-d5-'))
  roots.push(root)
  return root
}

function actorOf(id: string, role: 'admin' | 'user' = 'admin'): Actor {
  return buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' },
    source: 'session',
  })
}

function fusionRecord(
  input: {
    readonly id: string
    readonly skillId: string
    readonly preconditionToken: string | null
  },
  patch: Partial<FusionPersistenceRecord> = {},
): FusionPersistenceRecord {
  return {
    id: input.id,
    skillId: input.skillId,
    skillName: 'managed-skill',
    baseSkillVersion: 1,
    preconditionToken: input.preconditionToken,
    memoryIdsJson: '["memory-1"]',
    intent: 'merge approved knowledge',
    status: 'applying',
    iteration: 1,
    currentTaskId: null,
    proposedWorktreePath: null,
    proposedDiff: null,
    incorporatedMemoryIdsJson: '["memory-1"]',
    skippedJson: '[]',
    changelog: 'merged memory',
    appliedSkillVersion: null,
    ownerUserId: 'owner-1',
    createdAt: 1,
    decidedByUserId: null,
    decidedAt: null,
    decisionReason: null,
    error: null,
    ...patch,
  }
}

async function seedSkill(
  db: PersistenceDb,
  ownerUserId: string,
  contentVersion = 1,
): Promise<string> {
  const id = `skill_d5_${ulid()}`
  const { skills, skillVersions } = tablesOf(db)
  await insertOne(db, skills, {
    id,
    name: `managed-${id}`,
    ...contentRowColumns(legacyContentRef('skill-path', 'local-file', `skills/${id}/files`)),
    contentVersion,
    versionState: 'snapshot-authoritative',
    ownerUserId,
  })
  await insertOne(db, skillVersions, {
    id: `${id}-v${contentVersion}`,
    skillId: id,
    versionIndex: contentVersion,
    source: 'initial',
    authorUserId: ownerUserId,
    ...contentRowColumns(
      legacyContentRef(
        'skill-path',
        'local-file',
        `skills/${id}/versions/v${contentVersion}/files`,
      ),
    ),
  })
  return id
}

async function seedApprovedMemory(db: PersistenceDb): Promise<string> {
  const id = `memory_d5_${ulid()}`
  const { memories } = tablesOf(db)
  await insertOne(db, memories, {
    id,
    scopeType: 'global',
    scopeId: null,
    title: 'approved memory',
    bodyMd: 'durable content',
    status: 'approved',
    sourceKind: 'manual',
    createdAt: 1,
  })
  return id
}

/** RFC-370 §10 V20: the proposal reaches apply as the exact tree, not a directory. */
function proposalTree(directory: string) {
  return [{ path: 'SKILL.md', content: new Uint8Array(readFileSync(join(directory, 'SKILL.md'))) }]
}

function seedSkillFiles(appHome: string, skillId: string): { live: string; proposal: string } {
  const live = join(appHome, `skills/${skillId}/files`)
  const versionOne = join(appHome, `skills/${skillId}/versions/v1/files`)
  const proposal = join(appHome, 'proposal')
  for (const directory of [live, versionOne, proposal]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(live, 'SKILL.md'), 'old\n')
  writeFileSync(join(versionOne, 'SKILL.md'), 'old\n')
  writeFileSync(join(proposal, 'SKILL.md'), 'new\n')
  return { live, proposal }
}

describeEachProvider('RFC-359 W4-D5 —— 融合仓库与技能版本提交 participant', (harness) => {
  const persistenceOf = (appHome: string) =>
    composeFusionPersistenceFor({
      createSkillRows: createFusionSkillRows,
      db: harness.db,
      createWorkflowExecutionQueries,
      appHome,
      memoryMembership: composeSkillMemoryFusionParticipantFactory(),
      skillVersionCommit: composeStandaloneSkillVersionCommitParticipantFactory(),
    })

  test('apply：技能版本、记忆成员关系、提案发布与操作账本一个序列落地；重复操作锁经能力矩阵归类', async () => {
    const db = harness.db
    const appHome = tempRoot()
    const actor = actorOf('owner-1')
    const skillId = await seedSkill(db, actor.user.id)
    const memoryId = await seedApprovedMemory(db)
    const { live, proposal } = seedSkillFiles(appHome, skillId)
    const persistence = persistenceOf(appHome)

    const access = await persistence.loadSkillAccess(actor, skillId)
    expect(access).not.toBeNull()
    expect(access!.access).toBe('own')
    expect(await persistence.loadSkillIdentity(skillId)).toMatchObject({
      id: skillId,
      contentVersion: 1,
    })
    expect(await persistence.loadSkillIdentity('missing')).toBeNull()

    const fusionId = `fusion_${ulid()}`
    await persistence.create(
      fusionRecord(
        { id: fusionId, skillId, preconditionToken: access!.preconditionToken },
        {
          incorporatedMemoryIdsJson: JSON.stringify([memoryId]),
          memoryIdsJson: JSON.stringify([memoryId]),
        },
      ),
    )
    expect((await persistence.load(fusionId))?.status).toBe('applying')
    expect((await persistence.listSummaries({ skillId })).map((row) => row.id)).toEqual([fusionId])
    expect(await persistence.listIdsByStatus('applying')).toEqual([fusionId])

    const applied = await persistence.apply({
      fusionId,
      actor,
      proposal: proposalTree(proposal),
      incorporatedMemoryIds: [memoryId],
      summary: 'merged memory',
      now: 10,
    })
    expect(applied).toEqual({ versionIndex: 2 })
    expect(readFileSync(join(live, 'SKILL.md'), 'utf8')).toBe('new\n')
    expect(
      readFileSync(join(appHome, `skills/${skillId}/versions/v2/files/SKILL.md`), 'utf8'),
    ).toBe('new\n')
    const { memories, skillApplyJournal, skillOperationLocks } = tablesOf(db),
      { skills, skillVersions } = tablesOf(db)
    // RFC-401 T5：技能写入经 skill 写入场景——操作账本是 `skill_apply_journal`，锁在终态结算时释放。
    const unsettledJournals = async () =>
      (
        await db.select().from(skillApplyJournal).where(eq(skillApplyJournal.skillId, skillId))
      ).filter((row) => row.state === 'prepared' || row.state === 'applying')
    expect((await db.select().from(skills).where(eq(skills.id, skillId)))[0]?.contentVersion).toBe(
      2,
    )
    expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]).toMatchObject({
      status: 'fused',
      fusedIntoSkillId: skillId,
      fusedIntoSkillVersion: 2,
      fusedFusionId: fusionId,
    })
    expect(
      (await db.select().from(skillVersions).where(eq(skillVersions.fusionId, fusionId)))[0]
        ?.versionIndex,
    ).toBe(2)
    expect(
      (await db.select().from(skillApplyJournal).where(eq(skillApplyJournal.skillId, skillId))).map(
        (row) => row.state,
      ),
    ).toEqual(['committed'])
    expect(await unsettledJournals()).toEqual([])
    expect((await persistence.load(fusionId))?.status).toBe('done')
    expect(
      await db
        .select()
        .from(skillOperationLocks)
        .where(eq(skillOperationLocks.lockedSkillId, skillId)),
    ).toHaveLength(0)

    // 第二次 apply：认领重验先答「技能已被推进」——fusion 仍是 applying 状态但 token 落后一版。
    const second = `fusion_${ulid()}`
    await persistence.create(
      fusionRecord({ id: second, skillId, preconditionToken: access!.preconditionToken }),
    )
    await expect(
      persistence.apply({
        fusionId: second,
        actor,
        proposal: proposalTree(proposal),
        incorporatedMemoryIds: [],
        summary: 's',
        now: 11,
      }),
    ).rejects.toMatchObject({ code: 'fusion-precondition-stale' })
    // 失败路径也收回了操作账本：没有残留的未结算 journal 与锁。
    expect(await unsettledJournals()).toEqual([])
    expect(
      await db
        .select()
        .from(skillOperationLocks)
        .where(eq(skillOperationLocks.lockedSkillId, skillId)),
    ).toHaveLength(0)

    // 别人的操作正锁着这个技能：撞唯一键 → 同一个 ConflictError（两个引擎的驱动错误都经能力矩阵归类）。
    await insertOne(db, skillOperationLocks, { lockedSkillId: skillId, opId: `op_${ulid()}` })
    const third = `fusion_${ulid()}`
    const freshAccess = await persistence.loadSkillAccess(actor, skillId)
    await persistence.create(
      fusionRecord(
        { id: third, skillId, preconditionToken: freshAccess!.preconditionToken },
        { baseSkillVersion: 2 },
      ),
    )
    await expect(
      persistence.apply({
        fusionId: third,
        actor,
        proposal: proposalTree(proposal),
        incorporatedMemoryIds: [],
        summary: 's',
        now: 12,
      }),
    ).rejects.toMatchObject({ code: 'skill-operation-busy' })
  })

  test('CAS / 决策认领 / 取消认领：前置条件在同一事务里判', async () => {
    const db = harness.db
    const appHome = tempRoot()
    const owner = actorOf('owner-2')
    const stranger = actorOf('stranger-2', 'user')
    const skillId = await seedSkill(db, owner.user.id)
    const persistence = persistenceOf(appHome)
    const access = await persistence.loadSkillAccess(owner, skillId)
    const id = `fusion_${ulid()}`
    await persistence.create(
      fusionRecord(
        { id, skillId, preconditionToken: access!.preconditionToken },
        { status: 'running', ownerUserId: owner.user.id, currentTaskId: 'task-1' },
      ),
    )
    expect(await persistence.casStatus({ id, from: ['awaiting_approval'], to: 'applying' })).toBe(
      false,
    )
    expect(
      await persistence.casStatus({
        id,
        from: ['running'],
        to: 'awaiting_approval',
        expectedCurrentTaskId: 'other',
      }),
    ).toBe(false)
    expect(
      await persistence.casStatus({
        id,
        from: ['running'],
        to: 'awaiting_approval',
        expectedCurrentTaskId: 'task-1',
        patch: { currentTaskId: null },
      }),
    ).toBe(true)
    expect((await persistence.load(id))?.status).toBe('awaiting_approval')
    expect((await persistence.listAwaitingApprovalOwners()).map((row) => row.id)).toContain(id)

    // 陌生人认领决策：技能 ACL 在事务里重判。
    await expect(
      persistence.claimDecision({ id, actor: stranger, from: 'awaiting_approval', to: 'applying' }),
    ).rejects.toMatchObject({ code: 'fusion-skill-forbidden' })
    expect(
      await persistence.claimDecision({ id, actor: owner, from: 'running', to: 'applying' }),
    ).toBe(false)
    expect(
      await persistence.claimDecision({
        id,
        actor: owner,
        from: 'awaiting_approval',
        to: 'applying',
      }),
    ).toBe(true)

    // 取消：只有 owner / bypass；状态门。
    const running = `fusion_${ulid()}`
    await persistence.create(
      fusionRecord(
        { id: running, skillId, preconditionToken: access!.preconditionToken },
        { status: 'running', ownerUserId: owner.user.id, currentTaskId: 'task-9' },
      ),
    )
    await expect(
      persistence.claimCancellation({ id: running, actor: stranger, now: 5 }),
    ).rejects.toMatchObject({ code: 'fusion-forbidden' })
    expect(await persistence.claimCancellation({ id: running, actor: owner, now: 5 })).toEqual({
      ok: true,
      taskId: 'task-9',
    })
    expect(await persistence.claimCancellation({ id: running, actor: owner, now: 6 })).toEqual({
      ok: false,
    })

    const { skills } = tablesOf(db)
    // 陈旧 token 的决策认领：技能被推进后 token 不再匹配。
    await db.update(skills).set({ contentVersion: 5 }).where(eq(skills.id, skillId))
    const stale = `fusion_${ulid()}`
    await persistence.create(
      fusionRecord(
        { id: stale, skillId, preconditionToken: access!.preconditionToken },
        { status: 'awaiting_approval', ownerUserId: owner.user.id },
      ),
    )
    await expect(
      persistence.claimDecision({
        id: stale,
        actor: owner,
        from: 'awaiting_approval',
        to: 'applying',
      }),
    ).rejects.toMatchObject({ code: 'fusion-precondition-stale' })
  })

  test('转换后的原生 fusion 决策恢复', async () => {
    const db = harness.db
    const appHome = tempRoot()
    const persistence = persistenceOf(appHome)
    const ledgerSkill = await seedSkill(db, 'owner-3', 10)
    const { fusions } = tablesOf(db)
    const { skillVersions } = tablesOf(db)
    // Epoch-1 token/ledger proof and unprovable-source blocking live in
    // fusion-provenance-repair.test.ts; ordinary decision recovery remains here.
    // 决策恢复：applying 且账本可信 → done；applying 且不可信 → failed；running 无任务 → failed。
    const forward = `fusion_${ulid()}`
    await persistence.create(
      fusionRecord(
        { id: forward, skillId: ledgerSkill, preconditionToken: null },
        { status: 'applying' },
      ),
    )
    await insertOne(db, skillVersions, {
      id: `version_${ulid()}`,
      skillId: ledgerSkill,
      versionIndex: 11,
      ...contentRowColumns(
        legacyContentRef('skill-path', 'local-file', `skills/${ledgerSkill}/versions/v11/files`),
      ),
      source: 'fusion',
      fusionId: forward,
      createdAt: 11,
    })
    const back = `fusion_${ulid()}`
    await persistence.create(
      fusionRecord(
        { id: back, skillId: ledgerSkill, preconditionToken: null },
        { status: 'applying' },
      ),
    )
    const stuck = `fusion_${ulid()}`
    await persistence.create(
      fusionRecord(
        { id: stuck, skillId: ledgerSkill, preconditionToken: null },
        { status: 'running', currentTaskId: null },
      ),
    )
    expect(await persistence.recoverDecisions(99)).toEqual({
      rolledForward: 1,
      rolledBack: 1,
      rejectFailed: 1,
    })
    expect(await persistence.load(forward)).toMatchObject({
      status: 'done',
      appliedSkillVersion: 11,
      decidedAt: 99,
    })
    expect((await persistence.load(back))?.status).toBe('failed')
    expect((await persistence.load(stuck))?.status).toBe('failed')
    expect((await db.select().from(fusions).where(eq(fusions.id, stuck)))[0]?.error).toContain(
      'daemon restarted mid-rerun',
    )
  })
})
