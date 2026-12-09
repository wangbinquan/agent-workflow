// RFC-271 AC-12 —— **built-in 归一写路径**必须推进 exact-revision token。
//
// 覆盖验收条款：AC-12（根资源沿用 exact-revision 保护）
//   （编号锚点由 rfc271-ac-coverage.test.ts 机械核查，别删）
//
// 这条锁的是一个只在**导出语义**层面才看得见的漂移。
//
// `seedFusionResources` 会把既有的 `aw-skill-merger` 行归一成框架内置件
// （`owner=__system__` / `public` / `builtin=true`）。这个写入不改名字、不改 body、
// 不改任何"内容"——所以它此前既不推 `updatedAt` 也不推 `aclRevision`。
//
// 但它**彻底改变了这一行导出出来是什么**：
//   · 归一前：普通资源 ⇒ 包里有一条 `agent-create` op，导入方会**创建一个新 agent**；
//   · 归一后：框架内置件 ⇒ 不产 op、只进 `manifest.builtins`，导入方**自动忽略**并
//     绑到自己那一个。
//
// 于是在 exact-revision fence 眼里，这两次导出「是同一个版本」——用户拿着页面上看到的
// token 点导出，拿回一个语义完全不同的包，而 fence 一声不响。Codex 实测
// `sameStaleFenceAccepted: true`。
//
// **反过来的要求同样重要**：`seedFusionResources` 每次启动都跑。无条件推进 token 会让
// 每次重启都作废所有在途 fence——那等于把一个安全机制变成噪音源，用户学会的第一件事
// 就是忽略 409。所以只在**真的发生归一**时推进，稳态重启必须逐字不变。

import {
  patchAgentFixture,
  patchWorkflowFixture,
  readAgentFixtures,
  readWorkflowFixtures,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { expect, test } from 'bun:test'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { composeSqliteFusionPersistence } from '../src/modules/knowledge-evolution/composition/fusion'
import { seedFusionResources } from '../src/modules/knowledge-evolution/application/fusionOrchestration'
import { expectTokenOf } from '../src/modules/resource-catalog/application/package/preview'
import { TEST_SQLITE_FUSION_PARTICIPANTS } from './helpers/fusionParticipants'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

import { createFusionSkillRows } from '@/modules/resource-catalog/composition/fusionSkillRows'
const agentRow = async (
  db: PersistenceDb,
  name: string,
): Promise<Record<string, unknown> | undefined> => {
  return (await readAgentFixtures(db, { name }))[0] as Record<string, unknown> | undefined
}

async function freshDb(db: PersistenceDb): Promise<PersistenceDb> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id: 'u1',
    username: 'u1',
    displayName: 'U1',
    role: 'admin',
    status: 'active',
    passwordHash: 'x',
    createdAt: 1,
    updatedAt: 1,
  } as never)
  return db
}

function seed(db: PersistenceDb): Promise<void> {
  return seedFusionResources(
    composeSqliteFusionPersistence({
      createSkillRows: createFusionSkillRows,
      db,
      createWorkflowExecutionQueries,
      appHome: '/tmp',
      ...TEST_SQLITE_FUSION_PARTICIPANTS,
    }),
  )
}

describeEachProvider('AC-12 · built-in 归一改变导出语义 ⇒ 必须推进 token', (harness) => {
  test('把一行归一成 built-in ⇒ exact-revision token 变化（旧 fence 不再对得上）', async () => {
    const db = await freshDb(harness.db)
    // 第一次 seed：建出这一行（此时它已经是 built-in）。
    await seed(db)
    const seeded = await agentRow(db, 'aw-skill-merger')
    expect(seeded?.builtin).toBe(true)

    // 人为把它退回「普通用户资源」的形态，模拟一个待归一的存量库。
    await patchAgentFixture(
      db,
      { id: String(seeded?.id) },
      { ownerUserId: 'u1', visibility: 'private', builtin: false },
    )

    const beforeRow = (await agentRow(db, 'aw-skill-merger'))!
    const beforeToken = expectTokenOf('agent', beforeRow)

    // 再次 seed ⇒ 触发归一。
    await seed(db)

    const afterRow = (await agentRow(db, 'aw-skill-merger'))!
    expect(afterRow.builtin).toBe(true)
    expect(afterRow.ownerUserId).toBe('__system__')

    // 核心断言：token 必须变。它变了，拿着 beforeToken 的导出请求才会 409，
    // 而不是静默拿回一个「自动忽略」语义的包。
    expect(expectTokenOf('agent', afterRow)).not.toEqual(beforeToken)
    expect(Number(afterRow.aclRevision)).toBeGreaterThan(Number(beforeRow.aclRevision))
  })

  test('**稳态重启逐字不变** —— 没发生归一就不许动 token', async () => {
    // 这条是上一条的必要配平。`seedFusionResources` 每次启动都跑；如果它无条件推进
    // token，那么「重启一次服务」就会作废所有在途 fence，409 从信号退化成噪音。
    const db = await freshDb(harness.db)
    await seed(db)
    const first = (await agentRow(db, 'aw-skill-merger'))!
    const firstToken = expectTokenOf('agent', first)

    await seed(db)
    await seed(db)

    const third = (await agentRow(db, 'aw-skill-merger'))!
    expect(expectTokenOf('agent', third)).toEqual(firstToken)
    expect(third.updatedAt).toEqual(first.updatedAt)
    expect(third.aclRevision).toEqual(first.aclRevision)
  })
})

describeEachProvider(
  'AC-12 · **workflow 路径同样要推 token**（第四轮 P2-1：只修对了 agent）',
  (harness) => {
    // 我上一轮给 agent 和 workflow 两条归一路径都加了「漂移才推」的判断，但**只给 agent
    // 写了测试**。实现门第四轮实测 workflow 那半没生效：
    //
    //   归一前：version=1, builtin=false, rootRef=local:..., ops=1
    //   归一后：version=1, builtin=true,  rootRef=builtin:..., ops=0
    //   同一个 expectedVersion=1 → 两次都 200，而两次 ZIP 字节不同
    //
    // 原因是我让 workflow 的归一只推 `aclRevision`（想着「归属漂移走 ACL 维」），而工作流
    // 的导出 fence **只看 `version`** —— 推了一个没人看的维度等于没推。
    //
    // 教训很具体：给两条路径写同一个修复时，**两条都要有自己的用例**。只测一条时，另一条
    // 是否生效完全靠「它们看起来一样」这个假设，而这里恰恰不一样（两类的 fence 形态不同）。
    const workflowRow = async (db: PersistenceDb): Promise<Record<string, unknown> | undefined> => {
      return (await readWorkflowFixtures(db, { name: 'aw-skill-fusion' }))[0] as
        | Record<string, unknown>
        | undefined
    }

    test('把 workflow 归一成 built-in ⇒ `version` 必须推进（fence 只看它）', async () => {
      const db = await freshDb(harness.db)
      await seed(db)
      const seeded = await workflowRow(db)
      expect(seeded?.builtin).toBe(true)

      // 退回「普通用户资源」形态，模拟待归一的存量库。
      await patchWorkflowFixture(
        db,
        { id: String(seeded?.id) },
        { ownerUserId: 'u1', visibility: 'private', builtin: false },
      )

      const before = (await workflowRow(db))!
      const beforeToken = expectTokenOf('workflow', before)

      await seed(db)

      const after = (await workflowRow(db))!
      expect(after.builtin).toBe(true)
      expect(after.ownerUserId).toBe('__system__')
      // 核心：**fence 实际比较的那个维度**必须变。
      expect(expectTokenOf('workflow', after)).not.toEqual(beforeToken)
      expect(Number(after.version)).toBeGreaterThan(Number(before.version))
    })

    test('workflow 的稳态重启同样逐字不变', async () => {
      const db = await freshDb(harness.db)
      await seed(db)
      const first = (await workflowRow(db))!
      const firstToken = expectTokenOf('workflow', first)

      await seed(db)
      await seed(db)

      const third = (await workflowRow(db))!
      expect(expectTokenOf('workflow', third)).toEqual(firstToken)
      expect(third.version).toEqual(first.version)
    })
  },
)
