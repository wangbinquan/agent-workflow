import { reencodeIntentApplyArtifacts } from '@/modules/intent/infrastructure/migration/applyJournalRule'
import {
  createSkillContentLocationQuery,
  createPluginCachedPathReads,
} from '@/modules/resource-catalog/composition/intentApply'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
// RFC-359 —— Intent apply **工件生命周期**：一台机制，两个 provider 共用。
//
// 两份生命周期（`sqliteIntentApplyArtifactLifecycle.ts` / `intentApplyArtifactLifecycle.ts`）合成一份时取的是**并集**：
// `skills` / `skill_versions` 行 + 目录内容哈希重推、candidate→version 的 rename、staged 的 swap-in、托管根包含性检查、逐工件
// 错误隔离。
//
// RFC-749：合一时留下的那层旧词汇兼容面（重放 `skill_operations` 账、替旧发布补发文件）已经删除。旧词汇的记录只会由转换器写进
// 本格式的库，带着 `recovery` 字段；转换器接管技能时文件就是当时那一份，所以已提交的记录没有剩下的事要做。这里断言它们前滚时
// 不碰任何技能文件；从收敛器一路跑到文件与行的，在 rfc749-old-skill-write-records。
//
// 本文件分三段：
//   A. 现行机制在两个 provider 上逐条同义（`describeEachProvider` 一份 body 跑两遍）；
//   B. 托管根之外的插件目录，与旧词汇的记录；
//   C. 工件词汇的纯编解码判据（不碰库，两个 provider 上结论相同，只跑一遍）。
//
// RFC-747：前滚交回的不再是 true / false，而是没做完的各件的错误（空 = 做完了）；每小时的恢复据此写明没做成的原因。

import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { decodeIntentJournalArtifacts } from '@/modules/intent/infrastructure/migration/intentApplyLegacyCodec'
import type { IntentJournalArtifact } from '@/modules/intent/domain/journalArtifacts'
import {
  createIntentApplyArtifactLifecycle,
  decodeIntentApplyRecoveryArtifacts,
} from '@/modules/intent/infrastructure/intentApplyArtifactLifecycle'
import type { SkillArtifactCompensation } from '@/modules/intent/application/ports/skillArtifactCompensation'
import type { Logger } from '@/platform/logging/logger'
import { describeEachProvider, type ProviderHarness } from './helpers/eachProvider'
import { legacyIntentJournal } from './helpers/legacyIntentJournal'

// ─────────────────────────────────────────────────────────────────────────────
// 夹具
// ─────────────────────────────────────────────────────────────────────────────

interface RecordingLog {
  readonly log: Logger
  readonly warnings: () => readonly string[]
}

function recordingLog(): RecordingLog {
  const warnings: string[] = []
  const log: Logger = {
    debug() {},
    info() {},
    warn(message) {
      warnings.push(message)
    },
    error() {},
    child() {
      return log
    },
  }
  return { log, warnings: () => warnings }
}

const messagesOf = (errors: readonly unknown[]): readonly string[] =>
  errors.map((error) => (error as Error).message)

/** 技能原语替身：本用例不测 RC 自己的机制，只数它被怎么调。 */
function recordingSkillArtifacts(): SkillArtifactCompensation & {
  readonly calls: () => readonly string[]
} {
  const calls: string[] = []
  return {
    cleanupOpDirs() {
      calls.push('cleanupOpDirs')
    },
    opCandidateDir(liveDirectory, operationId) {
      return join(liveDirectory, `.candidate-${operationId}`)
    },
    opStagedDir(liveDirectory, operationId) {
      return join(liveDirectory, `.staged-${operationId}`)
    },
    swapInStaged() {
      calls.push('swapInStaged')
    },
    hashRegularFileTree() {
      return 'sha256:fixture'
    },
    skillFilesAbs(appHome, skillId) {
      return join(appHome, 'skills', skillId, 'files')
    },
    skillVersionAbs(appHome, skillId, version) {
      return join(appHome, 'skills', skillId, 'versions', `v${version}`)
    },
    markSkillBootVerified() {
      calls.push('markSkillBootVerified')
    },
    calls: () => calls,
  }
}

/** 两个 provider 共用的端口形状：`{compensate, rollForward}`。 */

let appHome: string
let pluginsDir: string

beforeEach(() => {
  appHome = mkdtempSync(join(tmpdir(), 'aw-rfc359-w7-artifact-'))
  pluginsDir = join(appHome, 'plugins')
  mkdirSync(pluginsDir, { recursive: true })
})

afterEach(() => {
  rmSync(appHome, { recursive: true, force: true })
})

function generationDir(name: string): string {
  const dir = join(pluginsDir, name, 'generations', 'gen-1')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.js'), 'module.exports = {}')
  return dir
}

function pluginInstallArtifact(pluginId: string, dir: string) {
  return Object.freeze({
    kind: 'plugin-install' as const,
    pluginId,
    generationId: 'gen-1',
    generationDir: dir,
  })
}

/**
 * 生产上真正装配的那一个工件生命周期——**两个 provider 逐字同一个**。
 * （生产装配见 `modules/intent/composition/apply.ts` 的 `composeIntentApplyArtifactLifecycle`；
 * 这里注替身只为数调用，机制本身由 RC 自己的用例覆盖。）
 */
function lifecycleFor(harness: ProviderHarness, skillArtifacts = recordingSkillArtifacts()) {
  return createIntentApplyArtifactLifecycle({
    pluginCachedPaths: createPluginCachedPathReads(harness.db),
    skillContentLocations: createSkillContentLocationQuery(harness.db),
    appHome,
    pluginsDir,
    skillArtifacts,
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// A. 共同子集：两侧**确实**同义的那几条（合一的可行部分，先钉死）
// ─────────────────────────────────────────────────────────────────────────────

describeEachProvider('RFC-359 W7 Intent apply 工件生命周期 · 共同子集', (harness) => {
  test('空工件列表前滚 ⇒ 没有错误，不产生任何告警', async () => {
    const lifecycle = lifecycleFor(harness)
    const recorder = recordingLog()
    await expect(lifecycle.rollForward([], recorder.log)).resolves.toEqual([])
    expect(recorder.warnings()).toEqual([])
  })

  test('legacy-plugin-install-untracked 仅允许离线转换；live 补偿拒绝且保留原目录', async () => {
    const lifecycle = lifecycleFor(harness)
    const survivor = generationDir('untracked-plugin')
    await expect(
      lifecycle.compensate({
        kind: 'legacy-plugin-install-untracked',
        pluginId: 'untracked-plugin',
      } as never),
    ).rejects.toThrow('intent-apply-current-artifact-required')
    expect(existsSync(survivor), '无据可依的老行不该猜着删目录').toBe(true)
  })

  test('托管根内的 plugin-install 补偿 ⇒ 删掉这一代的目录', async () => {
    const lifecycle = lifecycleFor(harness)
    const dir = generationDir('managed-plugin')
    await lifecycle.compensate(pluginInstallArtifact('managed-plugin', dir) as never)
    expect(existsSync(dir)).toBe(false)
  })

  // RFC-359 W7 抬齐③（原 B 段「分叉②」）—— plugin-install 前滚的**发布存在性**判定。
  //
  // 抬齐前：PG 查 `plugins` 行 + `existsSync(cachedPath)`，判 false 让这一行留着重试；
  // SQLite 的前滚只处理 skill-stage / skill-version-stage 两类，**插件工件被整类跳过**——
  // 于是「插件其实没装成」在 SQLite 部署上永远不会被这条路径发现。两侧字段名相同
  // （pluginId / generationId / generationDir），所以同一个对象在两个解码器下都解得出来，
  // 差的只是解码之后的判据。诊断词也必须逐字相同，否则运维的 grep 还是对不上。
  test('plugin-install 前滚：没落地的发布交回错误并记 retryable，落地了的没有错误且静默', async () => {
    const lifecycle = lifecycleFor(harness)

    // RFC-395 II-a A6：提交后已经删除的插件不用继续发布；存在行但缺内容仍须重试。
    const missing = recordingLog()
    const orphan = pluginInstallArtifact('never-published', generationDir('never-published'))
    await expect(lifecycle.rollForward([orphan] as never[], missing.log)).resolves.toEqual([])
    expect(missing.warnings()).toEqual([])

    const now = Date.now()
    const cachedPath = generationDir('published')
    const { plugins } = tablesOf(harness.db)
    await insertOne(harness.db, plugins, {
      id: 'published',
      name: 'published',
      description: '',
      spec: 'file://fixture',
      sourceKind: 'file',
      cachedPath,
      installedAt: now,
      ownerUserId: 'rfc359-w7-owner',
      visibility: 'private',
      createdAt: now,
      updatedAt: now,
    } as PersistenceTables['plugins']['$inferInsert'])

    const published = recordingLog()
    await expect(
      lifecycle.rollForward(
        [pluginInstallArtifact('published', cachedPath)] as never[],
        published.log,
      ),
    ).resolves.toEqual([])
    expect(published.warnings()).toEqual([])
    rmSync(cachedPath, { recursive: true, force: true })
    const absentContent = recordingLog()
    expect(
      messagesOf(
        await lifecycle.rollForward(
          [pluginInstallArtifact('published', cachedPath)] as never[],
          absentContent.log,
        ),
      ),
    ).toEqual(['intent-apply-plugin-publication-missing:published'])
    expect(absentContent.warnings()).toEqual(['intent-apply-artifact-roll-forward-retryable'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// B. 托管根之外的插件目录，与转换器从旧发布带过来的技能记录
// ─────────────────────────────────────────────────────────────────────────────

describeEachProvider('RFC-359 Intent apply 工件生命周期 · 托管根与旧词汇的记录', (harness) => {
  beforeEach(async () => {
    const { skills, skillVersions } = tablesOf(harness.db)
    await insertOne(harness.db, skills, {
      id: 'skill-1',
      name: 'skill-one',
      description: '',
      ...contentRowColumns(legacyContentRef('skill-path', 'local-file', '/tmp/skill-1/files')),
      contentVersion: 2,
      reservationState: 'ready',
      versionState: 'snapshot-authoritative',
      ownerUserId: 'rfc359-w7-owner',
      visibility: 'private',
      createdAt: 1,
      updatedAt: 1,
    })
    for (const version of [1, 2])
      await insertOne(harness.db, skillVersions, {
        id: `skill-1-version-${version}`,
        skillId: 'skill-1',
        versionIndex: version,
        source: 'initial',
        contentHash: 'sha256:fixture',
        ...contentRowColumns(
          legacyContentRef('skill-path', 'local-file', `/tmp/skill-1/versions/v${version}`),
        ),
        createdAt: 1,
      })
  })
  // 合一之前这一条是「实测分叉①：托管根之外的 generationDir —— PG 拒绝，SQLite 照删」。
  // 取并集的结果是**两个 provider 都拒绝**：那道包含性检查是强侧独有的能力，不是 provider 差异。
  test('托管根之外的 generationDir —— 两个 provider 都拒绝补偿，目录原样还在', async () => {
    const lifecycle = lifecycleFor(harness)
    const outside = join(appHome, 'not-plugins', 'gen-1')
    mkdirSync(outside, { recursive: true })

    await expect(
      lifecycle.compensate(pluginInstallArtifact('escapee', outside) as never),
    ).rejects.toThrow('intent-apply-maintenance-path-outside-managed-root')
    expect(existsSync(outside), '拒绝之后目录必须原样还在').toBe(true)
  })

  // The skill is at the recorded version: publishing it again could put an old version over the files that are there now.
  test('a converted version write is settled without touching a skill file', async () => {
    const skillArtifacts = recordingSkillArtifacts()
    const recorder = recordingLog()
    await expect(
      lifecycleFor(harness, skillArtifacts).rollForward(convertedVersion(), recorder.log),
    ).resolves.toEqual([])
    expect(recorder.warnings()).toEqual([])
    expect(skillArtifacts.calls()).toEqual([])
  })

  test('a converted creation is settled without touching a skill file', async () => {
    const { skills } = tablesOf(harness.db)
    await harness.db.update(skills).set({ contentVersion: 1 })
    const skillArtifacts = recordingSkillArtifacts()
    const recorder = recordingLog()
    await expect(
      lifecycleFor(harness, skillArtifacts).rollForward(
        decodeIntentApplyRecoveryArtifacts(
          reencodeIntentApplyArtifacts(
            JSON.stringify([
              { kind: 'skill-stage', skillId: 'skill-1', opId: 'op-1', skillDir: '/tmp/skill-1' },
            ]),
          ),
        ),
        recorder.log,
      ),
    ).resolves.toEqual([])
    expect(recorder.warnings()).toEqual([])
    expect(skillArtifacts.calls()).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// C. 工件词汇：纯编解码判据（不碰库，两个引擎上结论相同，所以只跑一遍）
// ─────────────────────────────────────────────────────────────────────────────

function legacySkillVersionStageArtifact(): IntentJournalArtifact {
  return {
    kind: 'skill-version-stage',
    staged: {
      skillId: 'skill-1',
      skillName: 'skill-one',
      opId: 'op-1',
      publishId: 'publish-1',
      newVersion: 2,
      newHash: 'sha256:fixture',
      filesDir: '/tmp/skill-1/files',
      versionDir: '/tmp/skill-1/versions/v2',
      stagingDir: '/tmp/skill-1/.staged-publish-1',
      noop: null,
    },
  }
}

function convertedVersion() {
  return decodeIntentApplyRecoveryArtifacts(
    reencodeIntentApplyArtifacts(
      legacyIntentJournal([
        legacySkillVersionStageArtifact() as Exclude<
          IntentJournalArtifact,
          { kind: 'legacy-plugin-install-untracked' }
        >,
      ]),
    ),
  )
}

const POSTGRESQL_SKILL_STAGE = Object.freeze({
  kind: 'skill-stage',
  skillId: 'skill-1',
  operationId: 'lcop-1',
  stagingDirectory: '/tmp/skill-1/files/.staged-lcop-1',
})

const POSTGRESQL_SKILL_VERSION_STAGE = Object.freeze({
  kind: 'skill-version-stage',
  skillId: 'skill-1',
  operationId: 'lcop-1',
  version: 2,
  stagingDirectory: '/tmp/skill-1/files/.staged-lcop-1',
  versionDirectory: '/tmp/skill-1/versions/v2',
})

test('工件词汇 ①：现行词汇的 skill-stage 过不了旧解码器（字段集不同）', () => {
  expect(() => decodeIntentJournalArtifacts(JSON.stringify([POSTGRESQL_SKILL_STAGE]))).toThrow(
    /legacy intent journal artifact is invalid/,
  )
  // 套上旧信封也一样：`.strict()` 的 skill-stage 要 opId + skillDir。
  expect(() =>
    decodeIntentJournalArtifacts(
      JSON.stringify({ version: 1, artifacts: [POSTGRESQL_SKILL_STAGE] }),
    ),
  ).toThrow(/envelope is invalid/)
})

test('工件词汇 ②：现行词汇的 skill-version-stage 被旧解码器判成不可安全收敛', () => {
  expect(() =>
    decodeIntentJournalArtifacts(JSON.stringify([POSTGRESQL_SKILL_VERSION_STAGE])),
  ).toThrow(/legacy skill-version-stage artifact is incomplete/)
})

test('工件词汇 ③：旧信封经 converter 升级后可恢复，旧解码器仍拒绝新形状', () => {
  const sqliteEnvelope = legacyIntentJournal([
    { kind: 'plugin-install', pluginId: 'p', generationId: 'g', generationDir: '/tmp/g' },
  ])
  // 反向（现行引擎写的裸数组进旧解码器）见词汇 ①/②：一条都过不去。
  expect(decodeIntentApplyRecoveryArtifacts(reencodeIntentApplyArtifacts(sqliteEnvelope))).toEqual([
    { kind: 'plugin-install', pluginId: 'p', generationId: 'g', generationDir: '/tmp/g' },
  ])
})

test('工件词汇 ④：**裸数组**里的 skill-version-stage 是 pre-v1 残骸，解码器明确拒收', () => {
  // 顶层缺 operationId / stagingDirectory ⇒ decodePostgresqlArtifact 回 null ⇒
  // 交给 decodeIntentJournalArtifacts 的**裸数组**分支 ⇒ 该分支明确拒收 skill-version-stage
  // （pre-v1 只存了三个字段，不足以发布一个已提交的版本）。带 v1 信封的那条路走得通，
  // 见上面 convertedVersion()。
  expect(() =>
    reencodeIntentApplyArtifacts(JSON.stringify([legacySkillVersionStageArtifact()])),
  ).toThrow(/legacy skill-version-stage artifact is incomplete/)
})
