// RFC-353 T6/T7 —— 测试用的 fusion 跨聚合装配。
//
// 生产上这两半（memory 的成员关系、resource-catalog 的版本提交）由 bootstrap 注入：
// 模块之间只能经 exact `public/*` 交换合同（RFC-317 R2），而 public 面又不许直接点名
// provider 适配器（RFC-349 provider-cutover 账本「只能缩不能涨」），两条约束叠起来
// 只剩「跨 context 的 provider 装配在根上完成」这一个自洽解。
//
// 测试给的就是生产同一份装配，不是 stub——否则这些用例会退化成「只验 fusion 表」。
// RFC-359 W4-D5 起两个 provider 同一份 tx-bound 工厂；旧的 provider 命名常量留作别名。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeFusionOperationsFor } from '../../src/modules/knowledge-evolution/composition/fusion'
import { composeFusionResourceSeedParticipant } from '../../src/modules/resource-catalog/composition/fusionResourceSeed'
import { createFusionSkillRows } from '../../src/modules/resource-catalog/composition/fusionSkillRows'
import { createWorkflowExecutionQueries } from '../../src/modules/resource-catalog/infrastructure/executionResourceQueries'
import { composeSkillMemoryFusionParticipantFactory } from '../../src/modules/memory/composition'
import { composeStandaloneSkillVersionCommitParticipantFactory } from './resourceCatalog'

export const TEST_FUSION_PARTICIPANTS = Object.freeze({
  resourceSeed: composeFusionResourceSeedParticipant(),
  memoryMembership: composeSkillMemoryFusionParticipantFactory(),
  skillVersionCommit: composeStandaloneSkillVersionCommitParticipantFactory(),
})

export const TEST_SQLITE_FUSION_PARTICIPANTS = TEST_FUSION_PARTICIPANTS
export const TEST_POSTGRESQL_FUSION_PARTICIPANTS = TEST_FUSION_PARTICIPANTS

type FusionComposition = Parameters<typeof composeFusionOperationsFor>[0]

const absent = <T extends object>(what: string): T =>
  new Proxy({} as T, {
    get: () => {
      throw new Error(`this fusion composition has no ${what}`)
    },
  })

/** The store of the production fusion composition, for a case that launches no fusion task and reads no memory. */
export const fusionPersistenceFor = (db: PersistenceDb, appHome = '/tmp') =>
  composeFusionOperationsFor({
    db,
    appHome,
    createSkillRows: createFusionSkillRows,
    createWorkflowExecutionQueries,
    ...TEST_FUSION_PARTICIPANTS,
    memories: absent<FusionComposition['memories']>('memory catalog'),
    tasks: absent<FusionComposition['tasks']>('task operations'),
  }).persistence
