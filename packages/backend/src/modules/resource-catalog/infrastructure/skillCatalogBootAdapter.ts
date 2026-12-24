import { tablesOf } from '@/platform/persistence/sessionTables'
import { eq } from 'drizzle-orm'
import {
  assertSkillOperationRow,
  assertSkillOperationVersions,
  committedSkillDeletionBackup,
  isCommittedSkillDeletion,
  pendingSkillOperation,
} from '../domain/skills/skillOperationRecovery'
import { listActiveOps } from './legacy/skillOperations'
import { skillRowPath } from './databaseSkillTrees'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { SkillCatalogBootAdapter } from '../application/skills/skillCatalogBootParticipant'
import { runBootSnapshotReverify, skillBootAvailabilityOf } from './legacy/skillBootVerify'
import { recoverSkillOperations } from './legacy/skillOpRecoveryDriver'
import { SKILL_OP_RECOVERY_REGISTRY } from './legacy/skillOpRegistry'
import type {
  SkillLifecycleContentStore,
  SkillSnapshotInspector,
} from '../application/skills/lifecycleContentStore'
import type { SkillDeletionContentStore } from '../application/skills/deletionContentStore'
import type { SkillVersionRecoveryContentStore } from '../application/skills/versionRecoveryContentStore'
import type { SkillIdentityInspector } from '../application/skills/identityInspector'
import type { SkillCreationContentStore } from '../application/skills/creationContentStore'
import { createFileSkillVersionRecoveryContentStore } from './local/fileSkillVersionRecoveryContentStore'
import { createFileSkillIdentityInspector } from './local/fileSkillIdentityInspector'
import { createFileSkillLifecycleContentStore } from './local/fileSkillLifecycleContentStore'
import { createFileSkillSnapshotInspector } from './local/fileSkillSnapshotInspector'
import { createFileSkillDeletionContentStore } from './local/fileSkillDeletionContentStore'
import { reconcileSkillLiveFiles } from './legacy/skillVersion'
import { createAtomicApplyRecovery } from '@/platform/atomic-apply/convergence'
import { skillApplyRecoveryContentFor } from './skillApplyContent'
import { createSkillApplyRecoveryScene } from './skillApplyRecovery'

/** RFC-359 W4-D23c：崩溃安全的启动状态机，一份适配器两个数据库共用。 */
export function createSkillCatalogBootAdapter(input: {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly lifecycleContent?: SkillLifecycleContentStore
  readonly snapshotInspector?: SkillSnapshotInspector
  readonly deletionContent?: SkillDeletionContentStore
  readonly creationContent?: SkillCreationContentStore
  readonly versionRecovery?: SkillVersionRecoveryContentStore
  readonly identityInspector?: SkillIdentityInspector
}): SkillCatalogBootAdapter {
  const selected = {
    ...input,
    identityInspector: input.identityInspector ?? createFileSkillIdentityInspector(input.appHome),
    lifecycleContent:
      input.lifecycleContent ?? createFileSkillLifecycleContentStore(input.appHome, input.db),
    snapshotInspector:
      input.snapshotInspector ?? createFileSkillSnapshotInspector(input.appHome, input.db),
    deletionContent:
      input.deletionContent ?? createFileSkillDeletionContentStore(input.appHome, input.db),
    versionRecovery:
      input.versionRecovery ?? createFileSkillVersionRecoveryContentStore(input.appHome),
  }
  return Object.freeze({
    recoverOperations: async () => {
      await assertNativeRecoveryAuthority(input.db, selected.identityInspector)
      // 兼容执行器：先排空 RFC-401 之前写下的旧 skill operation（及其锁）。
      const report = await recoverSkillOperations(input.db, selected, SKILL_OP_RECOVERY_REGISTRY)
      // RFC-401 T5：再收敛 skill 写入场景的 journal。在主进程里做；前滚发布时打的已复核标记会被紧接的可用性闸门一步清空
      // （RFC-652 核实：它们并不立即可见，要等后台复核扫到；现状保留，不在此修），维护 Worker 的前滚不碰会话实例。
      // 上一进程未过期的租约留给维护作业在过期后接管。
      // 与旧记录的排空一样转交装配选定的恢复存储（删除、新建、版本前滚）；其余按工件的内容种类取缺省。
      const defaults = skillApplyRecoveryContentFor(input.db, input.appHome)
      await createAtomicApplyRecovery([
        createSkillApplyRecoveryScene({
          db: input.db,
          content: (kind) => ({
            ...defaults(kind),
            ...(input.deletionContent === undefined
              ? {}
              : { deletionContent: input.deletionContent }),
            ...(input.creationContent === undefined
              ? {}
              : { creationContent: input.creationContent }),
            ...(input.versionRecovery === undefined
              ? {}
              : { versionRecovery: input.versionRecovery }),
          }),
        }),
      ]).converge({ skill: [] })
      return Object.freeze(report)
    },
    activateAvailabilityGate: () => skillBootAvailabilityOf(input.db).activate(),
    reconcileLiveFiles: async () => await reconcileSkillLiveFiles(input.db, selected),
    reverifySnapshots: async () => Object.freeze(await runBootSnapshotReverify(input.db, selected)),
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
