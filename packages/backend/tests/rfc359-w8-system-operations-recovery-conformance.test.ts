// RFC-359 W8 —— System Operations 灾难恢复端口的双 provider 行为对拍。
//
// 为什么这一族此前**完全没有**对拍
// ================================
// `AdminBackupCoordinatorPort` / `AdminRestoreCoordinatorPort`（
// `src/modules/system-operations/application/ports/`）各有两份生产实现：
//
//   · SQLite  —— `infrastructure/legacyPlatformRecoveryAdapter.ts`
//                （转调 `platform/persistence/sqlite/systemProviderBackup|Restore.ts`
//                  与 `services/pendingRestore.ts`）
//   · PostgreSQL —— `infrastructure/postgresqlAdminBackupCoordinator.ts` /
//                `postgresqlAdminRestoreCoordinator.ts`
//                （转调 `postgresqlProviderBackup|Restore.ts` 与 `postgresqlPendingRestore.ts`）
//
// 这是一对**教科书式的端口 + 两个适配器**，却对本 RFC 既有的两本账本**结构性隐形**：
//
//   · `rfc359-w5-provider-pair-conformance.test.ts` 按「文件名引擎前缀 + **同目录**」配对。
//     这一对两条都不满足：SQLite 侧的文件名里根本没有 `sqlite` 三个字母
//     （`legacyPlatformRecoveryAdapter`），两侧也不同目录。
//   · `rfc359-w5-t17-provider-file-location.test.ts` 只清点 provider 命名文件的**落位**，
//     它看得见 `postgresqlAdminRestoreCoordinator.ts` 这个独苗，但看不见它有孪生兄弟。
//
// 更要命的是：**任何按名字配对的判据都抓不到它**——两侧的名字本来就不同
// （`systemProviderRestore` vs `providerRestore`）。所以这不是「把 classify() 放宽」
// 能解决的，得换一条**能力级**判据；那条判据落在
// `tests/architecture/rfc359-w8-capability-pair-conformance.test.ts`，本文件是它照出来的
// 第一对的行为取证。
//
// 于是这一族长期是：**两份实现、两套各自的单引擎测试、零跨 provider 对拍**。
// 12 个备份 / 还原用例（`backup.test.ts`、`rfc213-*`）只跑 SQLite；
// PG 侧自己那一族（`rfc349-postgresql-admin-*`、`rfc349-portable-database-restore`）也全是单引擎。
// 本 RFC 迄今抓到的真分叉全部来自这个形态——而这次涉及的是**灾难恢复**，
// 它坏了用户会在最需要的时候才发现。
//
// 为什么这里**不是** `describeEachProvider`
// ==========================================
// `describeEachProvider` 的轴是**数据库连接**：它给 body 一个 SQLite 内存库或一个真 PG 库。
// 但本对拍锁的这段契约（暂存 / 状态 / 取消 / 隔离失败件）**整段状态都在文件系统上**
// ——`.restore-pending/` 与 `.restore-pending-postgresql/` 的标记文件、暂存的 tarball、
// `.failed-<ts>` 隔离目录。库连接在这条路径上一行都不碰。
// 把它套进 `describeEachProvider` 会变成「两份协调器 × 两个引擎」四种组合，其中两种
// （SQLite 协调器跑在 PG 库上）在生产里根本不存在——那是形式上的双引擎、实质上的噪音。
//
// 所以轴换成**协调器本身**：同一批断言，对着两份真实现各跑一遍。判据一律写在
// **用户可见契约**那一层——断言全部穿过 `createSystemOperationsApplication` 的
// command / query 与它们的 zod view schema，也就是 `POST /api/restore` /
// `GET /api/restore/pending` / `DELETE /api/restore/pending` 真正返回给用户的东西，
// 而不是任何一侧的内部字段。
//
// 被 stub 的只有「provider 固有的物理机制」——建归档、验归档、真正落盘还原。
// **暂存状态机与恢复状态投影是两侧各自的生产代码**，那里才是分叉的容身处。
//
// 已知的**正当**机制差异（不在本文件里拉平，理由见各条）
// ======================================================
//   · **冷还原 vs 逻辑还原**：SQLite 是停守护进程 + 字节拷贝 + 崩溃安全换名（RFC-213）；
//     PostgreSQL 是逐行写进活着的服务器（RFC-349）。不能往活着的 PG 上拷文件，
//     机制不同是正当的。本文件只证**同一个用户可见契约**在两侧都成立。
//   · **`direction` 的取值域**：SQLite 按 Drizzle 迁移轴算 same/forward/downgrade；
//     PostgreSQL 的还原门是逻辑 schema digest，恒 `'same'`。两侧都满足
//     `stageRestoreResultSchema`，用户拿到的都是一个合法方向。
//   · **安全备份**：SQLite 就地覆盖前默认先拍一份安全备份（失败即拒）；PostgreSQL 的还原
//     要求目标 schema 为空（非空直接 409 `postgresql-restore-target-not-empty`），
//     没有东西会被覆盖，因而没有安全备份可拍。两侧都满足「不会在无声中吃掉现有数据」。

// RFC-715 —— 两份暂存状态机合成了一份
// ==================================
// RFC-715（RFC-294 W9-E）把两侧各自的暂存 / 状态 / 取消 / 隔离代码换成了**一份**持久的恢复操作：
// `application/restoreOperations.ts` + `infrastructure/local/fileRestoreOperationJournal.ts`
// （`restore-operations/<op>/operation.json`，原子接受、CAS 改写），管理端口的唯一实现是
// `infrastructure/local/restoreOperationCoordinator.ts`。两个 provider 只在**生成机制适配器**上不同
// （`sqliteRestoreGeneration.ts` / `postgresqlRestoreGeneration.ts`）。
// 于是本文件的轴仍是 provider，但被 stub 的「provider 固有的物理机制」现在是那个适配器端口
// （`RestoreGenerationAdapter`：校验归档、暂存、替换、验证），以及两侧各自的备份协调器；
// 暂存状态机、恢复状态投影与旧格式隔离目录的清单都是**共用的生产代码**，两侧各跑一遍同一批断言。
// 断言改动：③ 的冲突码是 `recovery-operation-open`（点名在途的操作），不再是 `restore-already-pending`；
// 取消之后状态里留下这次 `canceled` 的操作；⑤ 一份读不懂的**操作日志**不被当成「没有恢复」——
// 状态与启动步骤都拒绝（读不懂的旧格式标记则在启动时丢弃、面板照常渲染）；⑧ 两族旧格式隔离目录
// 都属于本家目录，一并列出，各条指向自己的目录。

import { getLogicalSchemaContract, persistenceSchemaBinding } from '@/bootstrap/persistenceSchema'
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSystemOperationsApplication } from '@/modules/system-operations/application/systemOperations'
import { createRestoreOperationsApplication } from '@/modules/system-operations/application/restoreOperations'
import type { RestoreGenerationAdapter } from '@/modules/system-operations/application/ports/restoreOperations'
import type { SystemOperationsRecoveryAdapter } from '@/modules/system-operations/composition'
import { SCHEDULED_BACKUP_REQUEST } from '@/modules/system-operations/domain/backup'
import { createLocalBackupCoordinator } from '@/modules/system-operations/application/backupOperations'
import { createLocalBackupOperations } from '@/modules/system-operations/infrastructure/local/localBackupOperations'
import type { BackupSnapshotPort } from '@/modules/system-operations/application/ports/backupOperations'
import { createPostgresqlAdminBackupCoordinator } from '@/modules/system-operations/infrastructure/postgresqlAdminBackupCoordinator'
import {
  createFileRestoreOperationJournal,
  restoreArtifactFacts,
  restoreOperationsRoot,
} from '@/modules/system-operations/infrastructure/local/fileRestoreOperationJournal'
import { createFilePhysicalOperationsView } from '@/modules/system-operations/infrastructure/local/filePhysicalOperationsView'
import { createRestoreOperationCoordinator } from '@/modules/system-operations/infrastructure/local/restoreOperationCoordinator'
import type { RestoreArtifactPathResolver } from '@/modules/system-operations/infrastructure/restoreArtifactIngress'
import type { RestoreArtifactRef } from '@/modules/system-operations/public/types'
import type { CommandContext, QueryContext } from '@/modules/identity-access/public/participants'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { PostgresqlDatabaseRuntime } from '@/platform/persistence/postgresqlRuntime'
import { composeBackupArchiveMembers } from '@/bootstrap/backupArchiveMembers'

const CONTEXT = Object.freeze({}) as CommandContext & QueryContext

type ProviderName = 'sqlite' | 'postgresql'

// ---------------------------------------------------------------------------
// 同一份恢复操作（真日志、真冲突视图、真协调器），两个 provider 各自的适配器与备份协调器。
// stub 只覆盖 provider 固有的物理机制。
// ---------------------------------------------------------------------------

interface RecoveryHarness {
  readonly appHome: string
  readonly adapter: SystemOperationsRecoveryAdapter
  /** 登记一个指向 `path` 的归档引用（不要求文件存在——「归档在暂存途中没了」是被测场景之一）。 */
  artifact(path: string): RestoreArtifactRef
  /** 启动时的恢复步骤（数据库准备之前）。 */
  applyDue(): Promise<string>
}

function artifactResolver(): RestoreArtifactPathResolver & {
  register(path: string): RestoreArtifactRef
} {
  const paths = new WeakMap<RestoreArtifactRef, string>()
  return {
    register(path: string) {
      const ref = Object.freeze({}) as RestoreArtifactRef
      paths.set(ref, path)
      return ref
    },
    pathOf(ref: RestoreArtifactRef) {
      const path = paths.get(ref)
      if (path === undefined) throw new Error('unknown restore artifact ref')
      return path
    },
  }
}

/** The provider's generation mechanism, stubbed: only door-front validation is reached by these cases. */
function generationAdapter(provider: ProviderName): RestoreGenerationAdapter {
  const unused = async (): Promise<never> => {
    throw new Error('the staging state machine must not reach the physical mechanism here')
  }
  return {
    provider,
    replaceSteps: [],
    binding: () => ({ generationId: null, pointerDigest: null, activatedAt: null, provider: null }),
    async validate() {
      return { direction: 'same' as const }
    },
    stage: unused,
    replaceStep: unused,
    verify: unused,
    cleanup: unused,
    async firstLiveWriteAt() {
      return null
    },
    rollback: unused,
  }
}

function harness(provider: ProviderName, appHome: string): RecoveryHarness {
  const artifacts = artifactResolver()
  const mechanism = generationAdapter(provider)
  const operations = createRestoreOperationsApplication({
    journal: createFileRestoreOperationJournal({ appHome }),
    adapter: () => mechanism,
    physical: createFilePhysicalOperationsView({ appHome, restores: false }),
    settleEpochSwitch: async () => {},
    digestOf: restoreArtifactFacts,
    owner: () => ({ pid: process.pid, host: 'w8', nonce: 'w8', at: Date.now() }),
    checkpoint: async () => {},
    now: Date.now,
    log: { info() {}, warn() {}, error() {} },
  })
  const restore = createRestoreOperationCoordinator({
    operations: () => operations,
    plan: async () => ({
      backupKind: null,
      backupMigrationCreatedAt: null,
      binaryMigrationCreatedAt: 0,
      direction: 'same',
      receipt: null,
    }),
    artifacts,
    appHome,
    lockPath: join(appHome, '.daemon.lock'),
  })
  // RFC-716: the backup half is the backup use case's coordinator over each provider's snapshot (the legacy SQLite
  // adapter is gone); the snapshot here stages a stand-in payload, so ⑦ asserts the receipt both sides project.
  const snapshot = (): BackupSnapshotPort => ({
    provider,
    source: () => ({ generationId: null, pointerDigest: null }),
    async assemble(root) {
      writeFileSync(join(root, 'manifest.json'), '{}')
      return {
        manifest: null,
        members: { db: true, config: true, skillsFiles: 0, workflows: 0, worktrees: null },
        snapshotAt: null,
        sourceIntegrity: null,
        source: null,
        migration: null,
        pairedWith: null,
      }
    },
  })
  const backup =
    provider === 'sqlite'
      ? createLocalBackupCoordinator(
          createLocalBackupOperations({ appHome, snapshot, checkpoint: async () => {} }),
          { scheduledPreparation: false },
        )
      : (() => {
          const coordinator = createPostgresqlAdminBackupCoordinator({
            members: composeBackupArchiveMembers(),
            schemaHistory: persistenceSchemaBinding.history,
            headContract: getLogicalSchemaContract(),
            contract: getLogicalSchemaContract(),
            runtime: { provider: 'postgresql' } as PostgresqlDatabaseRuntime,
            // RFC-359 W9：应用侧资产由组合根注入；本文件的快照不读库，客户端一次也不用。
            db: {} as PersistenceDb,
            appHome,
            snapshot,
          })
          return {
            backup: coordinator,
            // RFC-426: the same shape as `composePostgresqlSystemOperations`.
            scheduledBackup: () => coordinator.request(SCHEDULED_BACKUP_REQUEST),
          }
        })()
  return {
    appHome,
    adapter: { backup: backup.backup, restore, scheduledBackup: backup.scheduledBackup },
    artifact: (path) => artifacts.register(path),
    applyDue: () => operations.applyDue(),
  }
}

const PROVIDERS: ReadonlyArray<{
  readonly name: ProviderName
  /** 该 provider 旧格式（RFC-715 之前）的暂存目录名——只用来构造旧格式场景，断言里不出现。 */
  readonly pendingDirectory: string
}> = [
  { name: 'sqlite', pendingDirectory: '.restore-pending' },
  { name: 'postgresql', pendingDirectory: '.restore-pending-postgresql' },
]

// ---------------------------------------------------------------------------
// 同一批断言，两个 provider 各跑一遍。全部穿过 application 层的 command / query。
// ---------------------------------------------------------------------------

for (const provider of PROVIDERS) {
  describe(`RFC-359 W8 / RFC-715 —— 灾难恢复端口的用户可见契约 [${provider.name}]`, () => {
    const harnesses: string[] = []
    const fresh = (): {
      harness: RecoveryHarness
      app: ReturnType<typeof createSystemOperationsApplication>
    } => {
      const appHome = mkdtempSync(join(tmpdir(), `aw-w8-recovery-${provider.name}-`))
      harnesses.push(appHome)
      const built = harness(provider.name, appHome)
      return { harness: built, app: createSystemOperationsApplication(built.adapter) }
    }
    const goodArtifact = (built: RecoveryHarness, name = 'upload.tar.gz'): RestoreArtifactRef => {
      const path = join(built.appHome, name)
      writeFileSync(path, `archive-bytes:${name}`)
      return built.artifact(path)
    }
    const stageInput = (artifactRef: RestoreArtifactRef) => ({
      artifactRef,
      noSafetyBackup: false,
      noMigrate: false,
      skipIntegrityCheck: false,
    })

    test('① 暂存 → 状态显示待还原与操作 → 取消 → 不再待还原，操作记为 canceled', async () => {
      const { harness: built, app } = fresh()

      expect(await app.queries.getRecoveryStatus.execute(CONTEXT)).toEqual({
        pending: null,
        failed: [],
        operation: null,
      })

      const staged = await app.commands.stageRestore.execute(
        CONTEXT,
        stageInput(goodArtifact(built)),
      )
      expect(['same', 'forward', 'downgrade']).toContain(staged.direction)
      expect(staged.outcome).toBe('accepted')
      expect(staged.operationId).toMatch(/^dbm_restore_[a-f0-9]{32}$/)

      const status = await app.queries.getRecoveryStatus.execute(CONTEXT)
      // 用户在恢复面板上看到的三件事：什么时候排的、暂存了多少字节、带了哪些开关。
      expect(status.pending?.stagedBytes).toBe('archive-bytes:upload.tar.gz'.length)
      expect(status.pending?.noMigrate).toBe(false)
      expect(status.pending?.skipIntegrityCheck).toBe(false)
      // RFC-715：以及这次恢复操作本身——id、模式、provider、阶段、可否取消、下一步。
      expect(status.operation).toMatchObject({
        operationId: staged.operationId,
        mode: 'staged',
        provider: provider.name,
        phase: 'accepted',
        status: 'open',
        cancelable: true,
        rollbackEligible: false,
      })
      expect(status.operation?.guidance).toContain(staged.operationId)
      expect(status.operation?.guidance).toContain('agent-workflow restore status')

      expect(await app.commands.cancelStagedRestore.execute(CONTEXT)).toEqual({ cleared: true })
      const after = await app.queries.getRecoveryStatus.execute(CONTEXT)
      expect(after.pending).toBeNull()
      expect(after.failed).toEqual([])
      expect(after.operation).toMatchObject({
        operationId: staged.operationId,
        status: 'canceled',
        endReason: 'requested',
        cancelable: false,
        guidance: null,
      })
    })

    test('② 没有待还原时取消 —— 报告「没清掉任何东西」，不抛错', async () => {
      const { app } = fresh()
      expect(await app.commands.cancelStagedRestore.execute(CONTEXT)).toEqual({ cleared: false })
    })

    test('③ 已排了一个还原时再排另一个 —— 409 recovery-operation-open 点名在途的操作，先取消再排', async () => {
      const { harness: built, app } = fresh()
      const first = await app.commands.stageRestore.execute(
        CONTEXT,
        stageInput(goodArtifact(built, 'first.tar.gz')),
      )

      const second = app.commands.stageRestore.execute(
        CONTEXT,
        stageInput(goodArtifact(built, 'second.tar.gz')),
      )
      await expect(second).rejects.toMatchObject({
        code: 'recovery-operation-open',
        category: 'conflict',
        details: { kind: 'restore', operationId: first.operationId, phase: 'accepted' },
      })

      // 先前那一个必须原封不动——第二次尝试不能把第一次的暂存件顶掉。
      const status = await app.queries.getRecoveryStatus.execute(CONTEXT)
      expect(status.pending).not.toBeNull()
      expect(status.operation?.operationId).toBe(first.operationId)
      // 同一份归档再排一次是同一个操作（幂等），不是冲突。
      await expect(
        app.commands.stageRestore.execute(CONTEXT, stageInput(goodArtifact(built, 'first.tar.gz'))),
      ).resolves.toMatchObject({ operationId: first.operationId, outcome: 'accepted' })
      expect(await app.commands.cancelStagedRestore.execute(CONTEXT)).toEqual({ cleared: true })
      // 取消之后另一份可以排了。
      await expect(
        app.commands.stageRestore.execute(
          CONTEXT,
          stageInput(goodArtifact(built, 'second.tar.gz')),
        ),
      ).resolves.toMatchObject({ outcome: 'accepted' })
    })

    test('④ 暂存中途失败 —— 实例不能就此再也排不了还原', async () => {
      // 场景：归档在暂存途中没了（磁盘满 / 归档被并发释放 / 上传件已被清理）。
      // 用「引用指向一个不存在的文件」确定性地触发同一条代码路径。
      const { harness: built, app } = fresh()
      const missing = built.artifact(join(built.appHome, 'vanished.tar.gz'))

      await expect(
        app.commands.stageRestore.execute(CONTEXT, stageInput(missing)),
      ).rejects.toThrow()

      // 失败没有留下任何「有东西排着」的痕迹。
      expect(await app.queries.getRecoveryStatus.execute(CONTEXT)).toEqual({
        pending: null,
        failed: [],
        operation: null,
      })

      // 而且下一次重试必须能成——这才是「实例还活着」的定义。
      const retried = await app.commands.stageRestore.execute(
        CONTEXT,
        stageInput(goodArtifact(built)),
      )
      expect(['same', 'forward', 'downgrade']).toContain(retried.direction)
      expect((await app.queries.getRecoveryStatus.execute(CONTEXT)).pending).not.toBeNull()
    })

    test('④b 接受被杀在临时目录里 —— 状态、取消与下一次暂存都正常，启动步骤清掉残留（RFC-715 AC-5）', async () => {
      const { harness: built, app } = fresh()
      // 接受写在 `.tmp-<pid>-<nonce>/` 里、整目录 rename 成操作目录；被杀时只剩临时目录（pid 已不在）。
      const leftover = join(restoreOperationsRoot(built.appHome), '.tmp-999999-interrupted')
      mkdirSync(leftover, { recursive: true })
      writeFileSync(join(leftover, 'artifact.tar.gz'), 'partial')

      expect(await app.queries.getRecoveryStatus.execute(CONTEXT)).toEqual({
        pending: null,
        failed: [],
        operation: null,
      })
      expect(await app.commands.cancelStagedRestore.execute(CONTEXT)).toEqual({ cleared: false })
      await expect(
        app.commands.stageRestore.execute(CONTEXT, stageInput(goodArtifact(built))),
      ).resolves.toMatchObject({ outcome: 'accepted' })
      expect(await app.commands.cancelStagedRestore.execute(CONTEXT)).toEqual({ cleared: true })
      expect(await built.applyDue()).toBe('none')
      expect(existsSync(leftover)).toBe(false)
    })

    test('⑤ 读不懂的旧格式标记不打断面板，启动时被丢弃；读不懂的操作日志不被当成「没有恢复」', async () => {
      const { harness: built, app } = fresh()
      // 旧格式标记被截断 / 手改坏 / 半写（掉电）：结构合法的 JSON、字段类型全错。
      const directory = join(built.appHome, provider.pendingDirectory)
      mkdirSync(directory, { recursive: true })
      writeFileSync(
        join(directory, 'restore-pending.json'),
        JSON.stringify({ stagedTarball: 42, requestedAt: 'yesterday', noMigrate: 'yes' }),
        'utf8',
      )
      expect(await app.queries.getRecoveryStatus.execute(CONTEXT)).toEqual({
        pending: null,
        failed: [],
        operation: null,
      })
      expect(await built.applyDue()).toBe('none')
      expect(existsSync(directory)).toBe(false)

      // 操作日志是原子改写的（临时文件 + rename）；它读不懂只可能是外力。面板照常可用、把它列进失败清单
      // （W8 ⑤ 的承诺：取消按钮所在的面板不能 500），启动则拒绝服务（恢复状态未知）。
      const staged = await app.commands.stageRestore.execute(
        CONTEXT,
        stageInput(goodArtifact(built)),
      )
      writeFileSync(
        join(restoreOperationsRoot(built.appHome), staged.operationId, 'operation.json'),
        '{"payload":',
      )
      const status = await app.queries.getRecoveryStatus.execute(CONTEXT)
      expect(status.pending).toBeNull()
      expect(status.operation).toBeNull()
      expect(status.failed.at(-1)).toMatchObject({
        dir: restoreOperationsRoot(built.appHome),
        failedAt: null,
      })
      expect(status.failed.at(-1)?.error).toContain('unreadable')
      await expect(built.applyDue()).rejects.toMatchObject({ code: 'restore-operation-corrupt' })
    })

    test('⑥ 旧格式失败件按时间倒序列给用户，带上失败原因', async () => {
      const { harness: built, app } = fresh()
      for (const [failedAt, message] of [
        [100, 'older failure'],
        [200, 'newer failure'],
      ] as const) {
        const quarantine = join(built.appHome, `${provider.pendingDirectory}.failed-${failedAt}`)
        mkdirSync(quarantine, { recursive: true })
        writeFileSync(join(quarantine, 'error.txt'), `${message}\n`, 'utf8')
      }

      const failed = (await app.queries.getRecoveryStatus.execute(CONTEXT)).failed
      expect(failed.map((entry) => [entry.failedAt, entry.error])).toEqual([
        [200, 'newer failure'],
        [100, 'older failure'],
      ])
      // 每一条都指向一个真目录——用户照着它就能去捞现场。
      for (const entry of failed) expect(existsSync(entry.dir)).toBe(true)
    })

    test('⑦ 备份收据的形状两侧一致', async () => {
      const { app } = fresh()
      const receipt = await app.commands.requestBackup.execute(CONTEXT, {
        includeWorktrees: false,
      })
      expect(typeof receipt.path).toBe('string')
      expect(receipt.sizeBytes).toBeGreaterThanOrEqual(0)
      expect(receipt.contents).toEqual({ workflows: 0, skills: 0, db: true, config: true })
    })

    test('⑧ 两族旧格式隔离目录都属于本家目录，一并列出、各指自己的目录；名字只是相近的目录不算', async () => {
      const { harness: built, app } = fresh()
      for (const entry of PROVIDERS) {
        const quarantine = join(built.appHome, `${entry.pendingDirectory}.failed-300`)
        mkdirSync(quarantine, { recursive: true })
        writeFileSync(join(quarantine, 'error.txt'), `${entry.name} boom\n`, 'utf8')
      }
      // `.restore-pending` 是 `.restore-pending-postgresql` 的子串：判据要按整段目录名比，不是包含关系。
      const stranger = join(built.appHome, '.restore-pending-other.failed-300')
      mkdirSync(stranger, { recursive: true })
      writeFileSync(join(stranger, 'error.txt'), 'not ours\n', 'utf8')

      const failed = (await app.queries.getRecoveryStatus.execute(CONTEXT)).failed
      expect(failed.map((entry) => entry.error).sort()).toEqual(['postgresql boom', 'sqlite boom'])
      expect(failed.map((entry) => entry.dir).sort()).toEqual(
        PROVIDERS.map((entry) =>
          join(built.appHome, `${entry.pendingDirectory}.failed-300`),
        ).sort(),
      )
    })

    afterAll(() => {
      for (const appHome of harnesses.splice(0)) rmSync(appHome, { recursive: true, force: true })
    })
  })
}
