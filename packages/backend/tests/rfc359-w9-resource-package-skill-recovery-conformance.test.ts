import {
  reencodeBundleApplyArtifacts,
  reencodeBundleApplyReceipt,
} from '@/modules/resource-catalog/infrastructure/migration/bundleAppliesRule'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { tablesOf } from '@/platform/persistence/sessionTables'
// RFC-359 W9 —— 资源包崩溃恢复里「**这个技能代际还该不该落盘**」的双引擎对拍。
//
// # 场景（纯用户可见）
//
// 守护进程在应用一个资源包的半路上死掉，此刻某个托管技能的新版本内容已经**铺在盘上**
// （`skills/{id}/files.op-{publishId}.staged`）但还没换进 live 目录。进程重启后收敛器跑
// `ResourcePackageApplyArtifactRecoveryPort.rollForward`。用户接下来看到的就是**这个技能的
// live 目录里到底是哪一代内容**——它直接决定 agent 下一次运行读到什么技能文件。
//
// 崩溃到收敛之间是有时间的，用户在这段时间里完全可能：又发布了一版、把技能删了、或者数据库
// 因为别的原因回滚到更早的代际。于是同一份落盘工件，面对四种不同的账面状态：
//
//   | `skills.content_version` vs 工件的 `newVersion` | 该怎么办 | 用户可见 |
//   |---|---|---|
//   | 相等            | 换进去（roll-forward） | 技能内容变成崩溃前正在发布的那一版 |
//   | 账面**更新**    | 别换，清掉暂存       | 技能保持用户后发布的**新**内容 |
//   | 技能行**没了**  | 别换，清掉暂存       | 已删技能的目录**不复活** |
//   | 账面**更旧**    | 报错（可重试）       | 收敛失败并留痕，而不是把库不认识的代际换进去 |
//
// # 这份对拍照出的差异（先在两个旧实现上跑出来的红）
//
// PostgreSQL 侧有四分支的代际判定；**SQLite 侧的
// `publishStagedVersion` 从头到尾不读 `skills.content_version`、也不看技能行还在不在**，无条件
// `swapInStaged`。于是后三格全错，且都是静默的：
//
//   · **账面更新** ⇒ SQLite 把**陈旧代际**换回 live 目录。用户明明刚发布了 v3，收敛跑完技能内容
//     退回 v2，而 `content_version` 还写着 3——磁盘与账面从此对不上，没有任何报错。
//   · **技能已删** ⇒ SQLite 把已删技能的 `skills/{id}/files` **原地复活**（`swapInStaged` 在
//     staged 在、live 不在时直接 rename 进去），留下一棵没有数据库行的孤儿目录。
//   · **账面更旧** ⇒ SQLite 把数据库根本不认识的代际换进 live 目录并报成功。
//
// 第一格（相等）两侧本来就一致，它在这里当**正向对照**：逐字断言 live 目录的文件名与字节，
// 一个「永远清理、什么都不换」或「永远抛错」的退化实现过不去这一条。
//
// # 两侧各喂自己那套落盘工件格式
//
// `prepared_artifacts_json` 被两套互不认识的格式写着（已由
// `tests/architecture/rfc359-w5-artifact-format-portability.test.ts` 的 12 格矩阵钉住），
// 所以这里按引擎构造各自的工件：SQLite 是嵌套的 `staged{…opId/publishId/newVersion/newHash}`、
// PostgreSQL 是扁平的 `{operationId/version/…}` 且 roll-forward 还要过 receipt 门与
// `skill_versions` 快照。判据只谈**结果**，不谈这两套格式。
//
// 合一后的判定函数是中立的 `domain/resourcePackageSkillRecovery.ts`
// （`resourcePackageSkillRecoveryDisposition`），两个引擎调同一份。

import { insertOne } from '@/platform/persistence/singleInsert'

import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq } from 'drizzle-orm'

import type { DbClient } from '@/platform/persistence/sqlite/databaseClient'
import type { ResourcePackageApplyArtifactRecoveryPort } from '@/modules/resource-catalog/application/resourcePackageMaintenance'
import { createResourcePackageApplyArtifactRecovery } from '@/modules/resource-catalog/infrastructure/resourcePackageApplyArtifactRecovery'
import { createResourcePackageOperationArtifactRecovery } from '@/modules/resource-catalog/infrastructure/resourcePackageOperationRecovery'
import { hashRegularFileTree } from '@/modules/resource-catalog/infrastructure/local/skillTreeHash'
import { opStagedDir } from '@/modules/resource-catalog/infrastructure/local/skillTreePublish'
import { skillVersionRelPath } from '@/platform/content/locations/skill'
import {
  skillFilesAbs,
  skillVersionAbs,
} from '@/modules/resource-catalog/infrastructure/local/skillPaths'
import type { PostgresqlDatabaseClient } from '@/platform/persistence/postgresqlDatabaseClient'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'

const SKILL_ID = '01JW9RCV000000000000000SKL'
const JOURNAL_ID = '01JW9RCV0000000000000JRNL'
const PUBLISH_ID = '01JW9RCV00000000000000PUB'
const NOW = 1_788_278_400_000

/** 崩溃前正在发布的那一代内容。 */
const STAGED_TREE: Readonly<Record<string, string>> = {
  'SKILL.md': '---\nname: w9-recovery\n---\n\nSTAGED GENERATION\n',
  'notes.txt': 'STAGED-NOTES',
}
/** 崩溃后 live 目录里的内容（用户后发布的那一版，或崩溃前的旧版）。 */
const LIVE_TREE: Readonly<Record<string, string>> = {
  'SKILL.md': '---\nname: w9-recovery\n---\n\nLIVE GENERATION\n',
  'notes.txt': 'LIVE-NOTES',
}

const ARTIFACT_VERSION = 2

function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(root, { recursive: true })
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content)
}

/** live 目录的可读快照：不存在 = `null`，存在则是 `路径 → 内容` 的表。 */
function snapshotTree(root: string): Readonly<Record<string, string>> | null {
  if (!existsSync(root)) return null
  const out: Record<string, string> = {}
  for (const name of readdirSync(root).sort()) out[name] = readFileSync(join(root, name), 'utf8')
  return out
}

describeEachProvider(
  'RFC-359 W9 —— 资源包技能恢复的代际判定（双引擎对拍）',
  (harness: ProviderHarness) => {
    const created: string[] = []
    afterEach(() => {
      for (const root of created.splice(0)) rmSync(root, { recursive: true, force: true })
    })

    const sqliteSide = (): boolean => harness.capabilities.isolation === 'exclusive'

    function newAppHome(): string {
      const root = mkdtempSync(join(tmpdir(), 'aw-w9-skill-recovery-'))
      created.push(root)
      return root
    }

    /** Frozen provider-specific inputs; crashScene converts them before runtime recovery. */
    function artifactsJson(appHome: string): string {
      const liveDirectory = skillFilesAbs(appHome, SKILL_ID)
      const versionDirectory = skillVersionAbs(appHome, SKILL_ID, ARTIFACT_VERSION)
      const stagingDirectory = opStagedDir(liveDirectory, PUBLISH_ID)
      if (sqliteSide()) {
        return JSON.stringify([
          {
            kind: 'skill-version-stage',
            staged: {
              skillId: SKILL_ID,
              skillName: 'w9-recovery',
              opId: null,
              publishId: PUBLISH_ID,
              newVersion: ARTIFACT_VERSION,
              newHash: hashRegularFileTree(stagingDirectory),
              filesDir: liveDirectory,
              versionDir: versionDirectory,
              stagingDir: stagingDirectory,
              noop: null,
            },
          },
        ])
      }
      return JSON.stringify([
        {
          kind: 'skill-version-stage',
          operationId: PUBLISH_ID,
          skillId: SKILL_ID,
          publishId: PUBLISH_ID,
          version: ARTIFACT_VERSION,
          stagingDirectory,
          versionDirectory,
        },
      ])
    }

    /**
     * 本引擎自己**生产写出**的回执。
     *
     * RFC-359 W10 起两个引擎的 roll-forward 都先过**回执信封门**（committed 必须带回执、
     * 回执必须认领这一行，判定在中立的 `domain/resourcePackageApplyReceipt.ts`），所以这里
     * 不能再像以前那样只给 PostgreSQL 一份、给 SQLite 塞 `null`——那样 SQLite 这一半会全部
     * 停在信封门上，四格代际判定一格都跑不到。
     *
     * 载荷层仍是两套格式（SQLite 逐条 `opId`、PostgreSQL 逐条 `operationId` 且 `.strict()`），
     * 与 `prepared_artifacts_json` 同源，所以这里也按引擎给各自的真形状。
     */
    function receiptJson(): string {
      const applied = sqliteSide()
        ? {
            opId: PUBLISH_ID,
            resourceType: 'skill',
            resourceId: SKILL_ID,
            action: 'update',
            name: 'w9-recovery',
          }
        : {
            resourceType: 'skill',
            operationId: PUBLISH_ID,
            resourceId: SKILL_ID,
            action: 'update',
            name: 'w9-recovery',
          }
      return JSON.stringify({ journalId: JOURNAL_ID, applied: [applied] })
    }

    function recoveryFor(appHome: string): ResourcePackageApplyArtifactRecoveryPort {
      const pluginsDir = join(appHome, 'plugins')
      return sqliteSide()
        ? createResourcePackageOperationArtifactRecovery({
            db: harness.db as unknown as DbClient,
            appHome,
            pluginsDir,
          })
        : createResourcePackageApplyArtifactRecovery({
            db: harness.db as unknown as PostgresqlDatabaseClient,
            appHome,
            pluginsDir,
          })
    }

    /**
     * 铺好「崩溃后」的现场：staged 目录在盘上，live 目录按 `liveTree` 铺（`null` = 技能被删、
     * 目录也没了），`skills.content_version` 置成 `contentVersion`（`null` = 技能行不存在）。
     */
    async function crashScene(options: {
      readonly contentVersion: number | null
      readonly liveTree?: Readonly<Record<string, string>> | null
    }): Promise<{ appHome: string; liveDirectory: string }> {
      const appHome = newAppHome()
      const liveDirectory = skillFilesAbs(appHome, SKILL_ID)
      writeTree(opStagedDir(liveDirectory, PUBLISH_ID), STAGED_TREE)
      const liveTree = options.liveTree === undefined ? LIVE_TREE : options.liveTree
      if (liveTree !== null) writeTree(liveDirectory, liveTree)

      if (options.contentVersion !== null) {
        const { skills, skillVersions } = tablesOf(harness.db)
        await insertOne(harness.db, skills, {
          id: SKILL_ID,
          name: 'w9-recovery',
          description: '',
          ...contentRowColumns(
            legacyContentRef('skill-path', 'local-file', `skills/${SKILL_ID}/files`),
          ),
          ownerUserId: null,
          visibility: 'public',
          schemaVersion: 1,
          contentVersion: options.contentVersion,
          aclRevision: 0,
          metaRevision: 0,
          reservationState: 'ready',
          versionState: 'snapshot-authoritative',
          createdAt: NOW,
          updatedAt: NOW,
        })
        // Both engines recover the same immutable snapshot.
        {
          const versionDirectory = skillVersionAbs(appHome, SKILL_ID, ARTIFACT_VERSION)
          writeTree(versionDirectory, STAGED_TREE)
          await insertOne(harness.db, skillVersions, {
            id: `${SKILL_ID}-v${ARTIFACT_VERSION}`,
            skillId: SKILL_ID,
            versionIndex: ARTIFACT_VERSION,
            ...contentRowColumns(
              legacyContentRef(
                'skill-path',
                'local-file',
                skillVersionRelPath(SKILL_ID, ARTIFACT_VERSION),
              ),
            ),
            source: 'import',
            summary: null,
            fusionId: null,
            restoredFromVersion: null,
            authorUserId: null,
            contentHash: hashRegularFileTree(versionDirectory),
            createdAt: NOW,
          })
        }
      }

      const { resourceBundleApplies } = tablesOf(harness.db)
      await insertOne(harness.db, resourceBundleApplies, {
        id: JOURNAL_ID,
        scope: 'package',
        key: `key-${JOURNAL_ID}`,
        actorUserId: 'w9-actor',
        state: 'committed',
        preparedArtifactsJson: reencodeBundleApplyArtifacts(
          artifactsJson(appHome),
          reencodeBundleApplyReceipt(receiptJson()),
        ),
        receiptJson: reencodeBundleApplyReceipt(receiptJson()),
        error: null,
        createdAt: NOW,
        updatedAt: NOW,
      })
      return { appHome, liveDirectory }
    }

    /** 跑收敛，返回错误码（成功 = `'<resolved>'`）。 */
    async function rollForward(): Promise<string> {
      const { resourceBundleApplies } = tablesOf(harness.db)
      const rows = await harness.db
        .select()
        .from(resourceBundleApplies)
        .where(eq(resourceBundleApplies.id, JOURNAL_ID))
      const row = rows[0]!
      const journal = {
        id: row.id,
        state: row.state,
        preparedArtifactsJson: row.preparedArtifactsJson,
        receiptJson: row.receiptJson,
        updatedAt: row.updatedAt,
      }
      try {
        await recoveryFor(appHomeOf(row.preparedArtifactsJson)).rollForward(journal)
      } catch (error) {
        return (error as Error).message
      }
      return '<resolved>'
    }

    /** appHome 是每个用例的临时目录，从工件里的绝对路径反解出来。 */
    function appHomeOf(preparedArtifactsJson: string): string {
      const parsed = JSON.parse(preparedArtifactsJson) as {
        artifacts: ReadonlyArray<Record<string, unknown>>
      }
      const first = parsed.artifacts[0]!
      const dir =
        'staged' in first
          ? String((first['staged'] as Record<string, unknown>)['filesDir'])
          : String(first['stagingDirectory'])
      return dir.slice(0, dir.indexOf(`${'/skills/'}${SKILL_ID}`))
    }

    test('正向对照 · 账面与工件同代：崩溃前正在发布的那一版内容被换进 live 目录（防「永远只清理」的假绿）', async () => {
      const { liveDirectory } = await crashScene({ contentVersion: ARTIFACT_VERSION })
      expect(await rollForward()).toBe('<resolved>')
      expect(snapshotTree(liveDirectory)).toEqual(STAGED_TREE)
    })

    test('账面更新（用户在崩溃后又发布了一版）：live 目录保持新内容，陈旧代际不得被换回去', async () => {
      const { liveDirectory } = await crashScene({ contentVersion: ARTIFACT_VERSION + 1 })
      expect(await rollForward()).toBe('<resolved>')
      expect(
        snapshotTree(liveDirectory),
        'live 目录被换成了崩溃前那一代——用户刚发布的内容被静默回退',
      ).toEqual(LIVE_TREE)
    })

    // RFC-735：回执对不上这一行时不得收敛。此前只有一条源码锁守着这道门（拿掉调用，行为用例全绿），现在由这里证明。
    test.each([
      ['没有回执', null, 'missing'],
      ['回执属于另一次导入', JSON.stringify({ journalId: 'another-journal' }), 'mismatch'],
    ])('%s：拒绝收敛，live 目录一个字节都不动', async (_name, receipt, issue) => {
      const { liveDirectory } = await crashScene({ contentVersion: ARTIFACT_VERSION })
      const { resourceBundleApplies } = tablesOf(harness.db)
      await harness.db
        .update(resourceBundleApplies)
        .set({ receiptJson: receipt })
        .where(eq(resourceBundleApplies.id, JOURNAL_ID))
      expect(await rollForward()).toBe(`resource-package-committed-receipt-${issue}:${JOURNAL_ID}`)
      expect(snapshotTree(liveDirectory)).toEqual(LIVE_TREE)
    })

    test('技能已被删除：已删技能的目录不得复活成一棵没有数据库行的孤儿树', async () => {
      const { liveDirectory } = await crashScene({ contentVersion: null, liveTree: null })
      expect(await rollForward()).toBe('<resolved>')
      expect(snapshotTree(liveDirectory), '已删技能的 live 目录被收敛器复活了').toBeNull()
    })

    test('账面更旧（已提交的 apply 没有写下这一代）：不得把未知代际换进 live 目录', async () => {
      const { liveDirectory } = await crashScene({ contentVersion: ARTIFACT_VERSION - 1 })
      // RFC-401 T5：内容不变的更新不推进版本（design §10.2），现行格式按未写入清掉暂存；旧格式（RFC-401 之前写下，不存在
      // 不变跳过）仍按缺失代际报错留痕。
      if (sqliteSide())
        expect(await rollForward()).toContain('resource-package-skill-publication-missing')
      else expect(await rollForward()).toBe('<resolved>')
      expect(snapshotTree(liveDirectory), '库不认识的代际被换进了 live 目录').toEqual(LIVE_TREE)
    })
  },
)
