// Skill versions staged by the Intent writer of before RFC-401 T5, whose apply records may still wait for their
// publication: a database outlives the process that wrote it.

import type { PersistenceTables } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { SkillVersionPublication } from '../../application/skills/versionContentStore'
import { publishFileSkillVersion } from '../local/fileSkillVersionContentStore'
import { skillBootAvailabilityOf } from './skillBootAvailability'
import { advancePhase, finishOperation } from './skillOperationLog'

/**
 * 旧格式 Intent journal 里记下的版本暂存（RFC-271 T10 的四段漏斗留下的形状）。RFC-401 T5 起新写入经 skill 写入场景，这个形状
 * 只剩兼容执行器 `composeLegacyIntentSkillArtifactCompat` 前滚旧记录时使用（`publishStagedSkillVersion`）。
 */
export interface StagedSkillVersion {
  contentKind?: 'local-file' | 'database-bytes'
  skillId: string
  skillName: string
  /** null = 调用方已持有该技能的 op 锁（reserve / create 路径的 skipOp）。 */
  opId: string | null
  publishId: string
  newVersion: number
  newHash: string
  filesDir: string
  versionDir: string
  stagingDir: string
  /**
   * 空写短路（编辑器 Save 内容未变）。**它仍然是一个 fence-only 的已暂存 op**：
   * 照样进事务重验那四道 token，只跳过版本写入与 publish。整条 op 跳过会破坏
   * 整包基线——调用方会以为这个目标没被校验过。
   */
  noop: PersistenceTables['skillVersions']['$inferSelect'] | null
}

function publicationOf(staged: StagedSkillVersion): SkillVersionPublication {
  return {
    skillId: staged.skillId,
    version: staged.newVersion,
    publicationId: staged.publishId,
    liveRef: staged.filesDir,
    versionRef: staged.versionDir,
    stagingRef: staged.stagingDir,
  }
}

/**
 * 兼容执行器：把旧格式记录里的 staging 发布成 live `files/` 并收尾旧 operation。崩在两次 rename 之间只会留下一棵完整的树，
 * `reconcileSkillLiveFiles()` 在启动时从 `versions/v{cur}` 重新同步 live。
 */
export async function publishStagedSkillVersion(
  db: PersistenceDb,
  opts: { readonly appHome: string },
  staged: StagedSkillVersion,
): Promise<void> {
  if (staged.noop !== null) return
  const { opId } = staged
  publishFileSkillVersion(opts.appHome, publicationOf(staged), staged.newHash)
  if (opId) {
    const session = databaseSessionFor(db)
    await session.transaction(async (tx) => await advancePhase(tx, opId, 'fs-published'))
    await session.transaction(async (tx) => await finishOperation(tx, opId))
  }
  // RFC-170 §invariant④: the snapshot we just published IS verified this boot.
  skillBootAvailabilityOf(db).markVerified(staged.skillId)
}
