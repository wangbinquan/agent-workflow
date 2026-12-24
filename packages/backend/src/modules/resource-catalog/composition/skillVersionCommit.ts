// RFC-353 T6/T7 / RFC-370 §10 V20 —— 「推进技能版本」那一半的装配出口。
//
// 工厂与数据库无关：调用方（knowledge-evolution 的融合仓库）用自己的数据库句柄 `bind`，拿到绑在
// **选定内容绑定**上的 participant——本地部署走文件存储，托管部署走 `skill_content_entries`。
// RFC-525：选择必填（daemon 交部署选择的内容绑定，两种绑定都带树存储）。

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import {
  createSkillTreeVersionParticipant,
  type SkillTreeVersionParticipant,
} from '../infrastructure/skills/skillTreeVersionParticipant'
import type { SkillContentBinding } from './skillContentBinding'

export interface SkillVersionCommitParticipantFactory {
  bind(input: { readonly db: PersistenceDb }): SkillTreeVersionParticipant
}

export function composeSkillVersionCommitParticipantFactory(selection: {
  readonly skillContent: SkillContentBinding
}): SkillVersionCommitParticipantFactory {
  return Object.freeze({
    bind: ({ db }: { readonly db: PersistenceDb }) =>
      createSkillTreeVersionParticipant({ db, content: selection.skillContent }),
  })
}
