import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'
import {
  assertSkillOperationRow,
  assertSkillOperationVersions,
  committedSkillDeletionBackup,
  isCommittedSkillDeletion,
  pendingSkillOperation,
} from '../../domain/skills/skillOperationRecovery'
import { listActiveOps } from './skillOperationLog'
import { skillRowPath } from './databaseSkillTrees'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { SkillCatalogBootAdapter } from '../../application/skills/skillCatalogBootParticipant'
import { runBootSnapshotReverify } from './skillBootReverify'
import { skillBootAvailabilityOf } from './skillBootAvailability'
import { recoverSkillOperations } from './skillOperationRecovery'
import { SKILL_OP_RECOVERY_REGISTRY } from './skillOperationHandlers'
import type { SkillContentBinding } from '../../application/ports/skillContentBinding'
import type { SkillIdentityInspector } from '../../application/skills/identityInspector'
import { reconcileSkillLiveFiles } from './skillLiveReconciliation'
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { skillContentOfKind } from './skillContentOfKind'
import { createSkillApplyRecoveryScene } from './skillApplyRecovery'

/** RFC-359 W4-D23c：崩溃安全的启动状态机，一份适配器两个数据库共用。 */
export function createSkillCatalogBootAdapter(input: {
  readonly db: PersistenceDb
  /** 守护进程的家目录：记录说内容在本机文件里的，在它下面找。 */
  readonly appHome: string
  /** 部署选定的技能内容。 */
  readonly content: SkillContentBinding
}): SkillCatalogBootAdapter {
  const { db, appHome, content } = input
  return Object.freeze({
    recoverOperations: async () => {
      await assertNativeRecoveryAuthority(db, content.identityInspector)
      // 兼容执行器：先排空 RFC-401 之前写下的旧 skill operation（及其锁）。
      const report = await recoverSkillOperations(db, content, SKILL_OP_RECOVERY_REGISTRY)
      // RFC-401 T5：再收敛 skill 写入场景的 journal。在主进程里做；前滚发布时打的已复核标记会被紧接的可用性闸门一步清空
      // （RFC-652 核实：它们并不立即可见，要等后台复核扫到；现状保留，不在此修），维护 Worker 的前滚不碰会话实例。
      // 上一进程未过期的租约留给维护作业在过期后接管。
      // 自己这一种用装配选定的存储；另一种（换过部署形态的库可能留下）按记录取，与维护作业取的是同一处。
      const other = skillContentOfKind(db, appHome)
      await createAtomicApplyRecovery([
        createSkillApplyRecoveryScene({
          db,
          content: (kind) => (kind === content.contentKind ? content : other(kind)),
        }),
      ]).converge({ skill: [] })
      return Object.freeze(report)
    },
    activateAvailabilityGate: () => skillBootAvailabilityOf(db).activate(),
    reconcileLiveFiles: async () => await reconcileSkillLiveFiles(db, content),
    reverifySnapshots: async () => Object.freeze(await runBootSnapshotReverify(db, content)),
  })
}

/** Normal recovery keeps the storage/row proofs previously run by the upgrade
 * barrier. Epoch-1 migration intents must already have settled before conversion. */
async function assertNativeRecoveryAuthority(
  db: PersistenceDb,
  inspector: SkillIdentityInspector,
): Promise<void> {
  const { skills, skillVersions } = tablesOf(db)
  for (const op of await listActiveOps(db)) {
    const operation = pendingSkillOperation(op)
    if (operation === null) continue
    const [row] = await db.select().from(skills).where(eq(skills.id, op.skillId)).limit(1)
    if (isCommittedSkillDeletion(operation)) {
      const backupReference = committedSkillDeletionBackup(operation, row !== undefined)
      const { legacyName } = operation.identity
      await inspector.assertCommittedDelete({
        skillId: op.skillId,
        ...(legacyName === undefined ? {} : { legacyName }),
        operationId: op.opId,
        backupReference,
      })
      continue
    }
    assertSkillOperationRow(
      operation,
      row === undefined ? null : { livePath: skillRowPath(row, op.skillId, 'live') },
    )
    const versions = await db
      .select()
      .from(skillVersions)
      .where(eq(skillVersions.skillId, op.skillId))
    const contentHash = assertSkillOperationVersions(
      operation,
      row!,
      versions.map((version) => ({
        versionIndex: version.versionIndex,
        contentHash: version.contentHash,
        path: skillRowPath(version, op.skillId, `version:${version.versionIndex}`),
      })),
    )
    if (contentHash !== null)
      await inspector.assertPublishedReserve({
        skillId: op.skillId,
        operationId: op.opId,
        contentHash,
      })
  }
}
