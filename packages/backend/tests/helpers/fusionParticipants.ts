// RFC-353 T6/T7 —— 测试用的 fusion 跨聚合装配。
//
// 生产上这两半（memory 的成员关系、resource-catalog 的版本提交）由 bootstrap 注入：
// 模块之间只能经 exact `public/*` 交换合同（RFC-317 R2），而 public 面又不许直接点名
// provider 适配器（RFC-349 provider-cutover 账本「只能缩不能涨」），两条约束叠起来
// 只剩「跨 context 的 provider 装配在根上完成」这一个自洽解。
//
// 测试给的就是生产同一份装配，不是 stub——否则这些用例会退化成「只验 fusion 表」。
// 技能内容绑在给定的数据库与目录上（本地文件存储），与单机部署一致。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { composeFusionOperationsFor } from '../../src/modules/knowledge-evolution/composition/fusion'
import { composeFusionResourceSeedParticipant } from '../../src/modules/resource-catalog/composition/fusionResourceSeed'
import { createFusionSkillRows } from '../../src/modules/resource-catalog/composition/fusionSkillRows'
import { createWorkflowExecutionQueries } from '../../src/modules/resource-catalog/infrastructure/executionResourceQueries'
import { composeSkillMemoryFusionParticipantFactory } from '../../src/modules/memory/composition'
import { composeSkillVersionCommitParticipantFactory } from '../../src/modules/resource-catalog/composition/skillVersionCommit'
import { createFileSkillContentBinding } from '../../src/modules/resource-catalog/infrastructure/local/fileSkillContentBinding'

export const testFusionParticipants = (db: PersistenceDb, appHome: string) =>
  Object.freeze({
    resourceSeed: composeFusionResourceSeedParticipant(),
    memoryMembership: composeSkillMemoryFusionParticipantFactory(),
    skillVersionCommit: composeSkillVersionCommitParticipantFactory({
      skillContent: createFileSkillContentBinding(db, appHome),
    }),
  })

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
    createSkillRows: createFusionSkillRows,
    createWorkflowExecutionQueries,
    ...testFusionParticipants(db, appHome),
    memories: absent<FusionComposition['memories']>('memory catalog'),
    tasks: absent<FusionComposition['tasks']>('task operations'),
  }).persistence
