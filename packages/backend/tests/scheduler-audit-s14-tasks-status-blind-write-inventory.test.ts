// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// ALLOWLIST RATCHET — RFC-097 (audit S-14 / WP-4): tasks.status 直写禁令。
//
// 本文件前身是 CURRENT-BEHAVIOR LOCK（27 处 / 15 文件的盲写普查清单 +
// "尚无 task 级 CAS helper" 的 characterization）。RFC-097 落地了
// services/lifecycle.ts 尾部的 setTaskStatus / trySetTaskStatus（转移表 +
// CAS + 终态闸），按原文件头的处置说明，本文件改写为 RFC-053
// lifecycle-grep-guard 同款的 allowlist 棘轮：
//
//   1. 「`.update(tasks)` 且 `.set({...})` 含 `status:`」的直写，唯一的
//      永久 allowlist 是 services/lifecycle.ts 自身（恰 1 处，即
//      setTaskStatus 内部带 `rfc097-allow-direct-task-status-write` 标记的
//      CAS 写）。其余任何 src 文件出现 status 直写 → 本测试红。
//   2. （已收紧）RFC-097 迁移完成，lifecycleRepair 15 处已全部走 setTaskStatus；
//      status 直写（design §2 表 13-27 行）的迁移属并行分域，尚未全部落地。
//      它们以「逐文件上限」登记——计数只许降不许升（棘轮）；迁移落地后
//      计数自然归零仍绿，届时请顺手删掉对应行（收紧棘轮）。
//      **任何新文件、或既有文件计数上升，一律红**——新写点的作者必须改走
//      setTaskStatus / trySetTaskStatus，而不是登记新豁免。
//   3. 非 status 的 `.update(tasks)` 写点（如 limits.ts 对 errorSummary 的
//      `WHERE status='canceled'` 条件覆写）不在 status 棘轮射程内，但做
//      逐文件计数快照防失控：新增非 status 写点也要有意识地登记于此。
//
// 射程为 packages/backend/src/**（生产代码）；测试文件的 setup 直写、
// scripts/fixup-rfc052 等 src 外的修补脚本按 design §6 注明在射程外。
//
// 扫描器说明：先逐行剔除注释行，再对 `.update(tasks)` 逐个匹配点向后找
// `.set(`，用括号配平截取完整实参文本判断是否含 `status:`——多行
// `.set({\n  status: ... })` 链（lifecycleRepair 的典型形态）也能命中，
// 比 rfc053 守卫的单行正则更严。

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

const BACKEND_SRC = resolve(import.meta.dir, '..', 'src')

/**
 * The shared lifecycle CAS and remaining exact adapters own direct task-status writes.
 * RFC-359 W16 moves the native and async physical kernels into one shared body;
 * their original entry points retain their transaction and return mechanisms.
 * Exact counts keep every physical writer visible.
 */
const STATUS_WRITE_ALLOWLIST: Record<string, number> = {
  'modules/task-execution/infrastructure/taskDefinitionWriteParticipant.ts': 3,
  // RFC-681：retry 准入的 interrupted CAS 随命令用例的语句迁入命令会话（会话成员 `interruptForRetry`）。
  'modules/task-execution/infrastructure/taskRouteCommandSession.ts': 1,
  'modules/task-execution/infrastructure/taskExecutionShutdownOperations.ts': 1,
  'modules/task-execution/infrastructure/postgresqlSourceTerminationParticipant.ts': 1,
  'modules/task-execution/infrastructure/postgresqlTaskLifecycleTransaction.ts': 1,
  // RFC-359 W1-T1：human-gate 任务跃迁的一份中立实现（SQLite/PG 共用），CAS on lifecycleEventRevision。
  'modules/task-execution/infrastructure/humanGateTaskTransition.ts': 1,
  'modules/task-execution/infrastructure/workgroupTaskRoomTaskParticipant.ts': 1,
  // RFC-692：取消的状态 CAS 随取消用例的语句迁入取消存储（会话成员 `cancelStatus`）。
  'modules/task-execution/infrastructure/taskCancelStore.ts': 1,
  // RFC-694：续跑准入（参与者文件）与 repo 准备重试准入（`repositoryPreparationRetryCommand.ts`，已删）的两处
  // `pending` CAS 随两个用例的语句迁入续跑存储（会话成员 `admitResume` / `admitRepositoryPreparationRetry`）；
  // 参与者文件不再写任务状态。
  'modules/task-execution/infrastructure/taskContinuationStore.ts': 2,
}

/**
 * 非 status 的 `.update(tasks)` 写点快照（精确计数）。
 * These are provider-owned companion-column writes; none changes `status`.
 * The exact per-file snapshot catches a new write authority in either provider.
 */
const NON_STATUS_UPDATE_TASKS_SNAPSHOT: Record<string, number> = {
  // RFC-395 O1: the source-sealing Task write moved to its owner; still one write.
  // RFC-359 W7：两份 provider 资源上限实现合成一份（`writeLimitReason` 的那一处覆写）。
  'modules/task-execution/infrastructure/taskResourceLimitFacts.ts': 1,
  // RFC-695: the ancestors' `branch_started_at` write is the launch session's member (`advanceBranchStartedAt`).
  'modules/task-execution/infrastructure/taskLaunchStore.ts': 1,
  // RFC-359 AC-1（plan §5hn 之后的盘点，第 4 / 5 刀）：`taskRouteOperations.ts`
  // **整行销账**（2 → 1 → 0）。第 4 刀删掉 PG 内联的 `replaceTaskMembers`（那处
  // `update(tasks).set({ownerUserId})` 随成员替换走共用的 `updateTaskMembersLocked`）；
  // 第 5 刀删掉 PG 内联的 `deleteTask`，它那处沿父链重算 `branch_started_at`
  //（RFC-311 P1-6）随之并入共用的 `services/taskDelete.ts`——那一份本来就有逐字同形的同一段。
  // 这个文件现在一处非状态 `update(tasks)` 都没有了。
  'modules/task-execution/infrastructure/taskRuntimeLifecyclePersistence.ts': 1,
  // RFC-359 W12：来源终止的伴随列写从两个宿主收敛到同一任务执行 atom（SQLite 4 + PG 2 → 1）。
  // writeFence 只写 sourceTerminationFence / sourceTerminationEffectRev，并按任务 id 与
  // lifecycleEventRevision 做 CAS；翻状态仍委托已有的 writeTaskRuntimeLifecycleInTx。
  'modules/task-execution/infrastructure/sourceTerminationTarget.ts': 1,
  // RFC-359 W8：effect 账本端口合一（sqlite/postgresqlTaskExecutionEffectPersistence.ts 各 1 →
  // 中立的 taskExecutionEffectPersistence.ts 1）。工作区准备结算的任务列投影，不翻状态。
  // RFC-359 T7c：删除恢复的 branch_started_at 沿父链重算搬进中立实现（services/taskDelete.ts 2 → 1）。
  'modules/task-execution/infrastructure/taskDeleteRecovery.ts': 1,
  // RFC-359 W4-B1 批 2e：两份 provider 恢复实现合成一份。
  'modules/task-execution/infrastructure/taskRecoveryOperations.ts': 2,
  // RFC-350：不活跃超时收割在**已经落进 canceled** 的行上覆盖终态原因文案
  // （`error_summary` / `error_message`），不翻状态——写入门本身要求
  // `status='canceled' AND error_summary = cancelTask 的默认值`，抢不到就是空操作。
  // 与上面那条 ResourceLimitPersistence 的 writeLimitReason 完全同形（两者都已是
  // 双 provider 共用的一份中立实现）。
  'modules/task-execution/infrastructure/taskIdleTimeoutPersistence.ts': 1,
  // RFC-370 v3 V5：托管恢复后的 RFC-213 归一——只写 `auto_recovery_suspended`，不翻状态
  //（运行中任务的 interrupted 走共享的 writeTaskRuntimeLifecycleInTx 内核）。
  // RFC-715：本机恢复（SQLite 与 PostgreSQL）也走这一份，文件随之改名。
  'modules/task-execution/infrastructure/restoreNormalization.ts': 1,
  // RFC-395 II-a A7: transferTaskOwnerInTx moved from collaboration; writes ownerUserId only.
  'modules/task-execution/infrastructure/humanGatePersistenceParticipant.ts': 1,
  // RFC-359 AC-1（第 11 刀）：`cancel` 合一，`services/task.ts` 的 `cancelTask` 只剩薄壳
  //（3 → 2），它那处「父级联撞上一个**已经 canceled** 的子任务时补盖级联来源」的写点
  // 随实现搬到共用那份。RFC-243 §4.3：父任务崩溃后恢复要靠这个标记分清「我自己级联取消的」
  // 与「别人取消了我的子任务」。只写 `error_message`，且写入门是 `status='canceled'`——
  // 不翻状态，抢不到就是空操作，与上面 taskIdleTimeoutPersistence 那条同形。
  // RFC-692：这处写点随取消用例的语句迁入取消存储（会话成员 `stampCascadeOrigin`）。
  'modules/task-execution/infrastructure/taskCancelStore.ts': 1,
  'modules/task-execution/infrastructure/taskLifecycle.ts': 1,
  'modules/task-execution/infrastructure/taskPreparationParticipant.ts': 1,
  'modules/task-execution/infrastructure/taskDeletionParticipant.ts': 1,
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTsFiles(p))
    else if (entry.name.endsWith('.ts')) out.push(p)
  }
  return out
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
}

/** 剔除注释行（替换为空行，保留行号结构），避免 doc 注释里的示例字符串误报。 */
function stripCommentLines(content: string): string {
  return content
    .split('\n')
    .map((line) => (isCommentLine(line) ? '' : line))
    .join('\n')
}

/** 从 `from` 起找到下一个 `.set(`，括号配平截取其完整实参文本；找不到返回 null。 */
function extractSetArg(content: string, from: number): string | null {
  const setMatch = /\.set\s*\(/g
  setMatch.lastIndex = from
  const m = setMatch.exec(content)
  if (!m) return null
  let depth = 1
  const start = setMatch.lastIndex
  for (let i = start; i < content.length; i++) {
    const ch = content[i]
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return content.slice(start, i)
    }
  }
  return null
}

interface SiteCounts {
  status: Record<string, number>
  nonStatus: Record<string, number>
}

function countUpdateTasksSites(): SiteCounts {
  const status: Record<string, number> = {}
  const nonStatus: Record<string, number> = {}
  for (const file of walkTsFiles(BACKEND_SRC)) {
    const rel = relative(BACKEND_SRC, file).split(sep).join('/')
    const content = stripCommentLines(readFileSync(file, 'utf8'))
    const updateRe = /\.update\s*\(\s*tasks\s*\)/g
    for (;;) {
      if (updateRe.exec(content) === null) break
      const setArg = extractSetArg(content, updateRe.lastIndex)
      const bucket = setArg !== null && /\bstatus\s*:/.test(setArg) ? status : nonStatus
      bucket[rel] = (bucket[rel] ?? 0) + 1
    }
  }
  return { status, nonStatus }
}

describe('S-14 ratchet: direct tasks.status writes confined to provider lifecycle persistence', () => {
  const counts = countUpdateTasksSites()

  test('status writes: exactly the allowlist, pending-migration files only ratchet DOWN', () => {
    const violations: string[] = []
    for (const [file, n] of Object.entries(counts.status)) {
      const allowed = STATUS_WRITE_ALLOWLIST[file]
      if (allowed !== undefined) {
        if (n !== allowed) {
          violations.push(
            `${file}: ${n} status write(s), allowlist pins exactly ${allowed} — route new writes through setTaskStatus/trySetTaskStatus`,
          )
        }
        continue
      }
      // The ratchet is final: any status writer outside a reviewed provider
      // lifecycle kernel is a violation, full stop.
      violations.push(
        `${file}: ${n} direct tasks.status write(s) outside the provider lifecycle allowlist`,
      )
    }
    expect(violations).toEqual([])
    // allowlist 本身必须被占用：共享程序的那 1 处 CAS 写真实存在
    // （防止扫描器失效导致全文件 0 命中的空洞绿）。
    expect(
      counts.status['modules/task-execution/infrastructure/taskDefinitionWriteParticipant.ts'],
    ).toBe(3)
    expect(counts.status['modules/task-execution/infrastructure/taskLifecycle.ts']).toBeUndefined()
    expect(
      counts.status['modules/task-execution/infrastructure/taskRuntimeLifecyclePersistence.ts'],
    ).toBeUndefined()
  })

  test('the single allowlisted write carries the rfc097 marker comment', () => {
    const helper = readFileSync(
      join(
        BACKEND_SRC,
        'modules',
        'task-execution',
        'infrastructure',
        'taskDefinitionWriteParticipant.ts',
      ),
      'utf8',
    )
    expect(helper).toContain('rfc097-allow-direct-task-status-write')
  })

  test('non-status update(tasks) writes: per-file count snapshot (keep it from creeping)', () => {
    // 红了怎么办：确属必要的非 status 写点（不翻状态、只写伴随列）在
    // 上方 NON_STATUS_UPDATE_TASKS_SNAPSHOT 登记并附理由；翻状态的写点
    // 一律不允许登记，改走 setTaskStatus。
    expect(counts.nonStatus).toEqual(NON_STATUS_UPDATE_TASKS_SNAPSHOT)
  })
})
