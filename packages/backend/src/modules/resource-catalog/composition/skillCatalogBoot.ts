import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createSkillCatalogBootParticipant } from '../application/skills/skillCatalogBootParticipant'
import { createSkillCatalogBootAdapter } from '../infrastructure/skills/skillCatalogBootAdapter'
import type { SkillContentBinding } from '../application/ports/skillContentBinding'
import type { SkillCatalogBootParticipant } from '../public/participants'

export { reverifySkillSnapshotsAtBoot } from '../application/skills/skillCatalogBootParticipant'

/**
 * RFC-359 W4-D23c —— 技能目录启动：一份装配，两个数据库共用。
 *
 * 此前是 21 行薄适配器（SQLite，套崩溃安全的状态机）对 1418 行原生重写
 * （PostgreSQL）。两侧同名的五个启动阶段里，PostgreSQL 那份**整条略过**了身份迁移屏障末尾的
 * 引用完整性复核——正是「一个好一个不好」。合一后两个数据库跑同一份状态机。
 */
export function composeSkillCatalogBoot(input: {
  readonly db: PersistenceDb
  /** The daemon's home: a write recorded in files is finished below it, whatever the deployment keeps its skills in. */
  readonly appHome: string
  readonly content: SkillContentBinding
}): SkillCatalogBootParticipant {
  return createSkillCatalogBootParticipant(createSkillCatalogBootAdapter(input))
}
