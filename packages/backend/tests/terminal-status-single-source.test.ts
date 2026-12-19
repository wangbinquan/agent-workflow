// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// flag-audit W0（design/flag-audit-2026-07-07.md §3-13 / dedup-audit `task-terminal-status-set`）
// —— 终态集合单源化的回归锁。
//
// 收口前的三类病：
//   1. gc / stuckTaskDetector / fusion / lifecycleRepair R1&R2 各手抄一份终态数组，
//      其中 gc 的裸字面量无 satisfies 守卫（TASK_STATUS 扩枚举时 GC 静默漏收）。
//   2. services/taskQuestions.ts 导出过一个与 shared 同名不同义的 TERMINAL_TASK_STATUSES
//      （2 值「问题不再派发」策略 vs 4 值生命周期终态）——structuralDiff/store.ts 已被迫
//      别名导入避坑。现更名 QUESTION_DISPATCH_CLOSED_TASK_STATUSES。
//   3. orphans.ts 写 / autoResume.ts 读的 'daemon-restart' 是两个独立裸字面量——写侧改
//      一个字即静默瘫痪开机自动恢复。现双端 import 同一 shared 常量。

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DAEMON_RESTART_ERROR_SUMMARY, TERMINAL_TASK_STATUSES } from '@agent-workflow/shared'
import { QUESTION_DISPATCH_CLOSED_TASK_STATUSES } from '../src/modules/collaboration/domain/taskQuestionAdmission'

const SRC = (rel: string) => readFileSync(resolve(import.meta.dir, '..', 'src', rel), 'utf8')

// 手抄终态数组的特征串（4 值任务终态按固定顺序排列的字面量序列）。
const HAND_COPIED_TERMINAL = /'done',\s*\n?\s*'failed',\s*\n?\s*'canceled',\s*\n?\s*'interrupted'/

describe('终态集合单源化（flag-audit W0）', () => {
  // RFC-359 AC-1（第 8 刀）：原清单里的两条指向修复的第二份实现
  // （`platform/persistence/sqlite/taskLifecycleRepair/options-R{1,2}.ts`），
  // 那份实现已随两份合一退役；它们的 R1 / R2 判据现在落在留下的那一份里，所以锚点换成它。
  // RFC-675：留下的那一份拆成用例（application，preflight 的 R1 / R2 分支）与规则（domain），两份都钉。
  test('曾手抄终态数组的文件已全部改引 shared', () => {
    for (const rel of [
      // RFC-724: the workspace reclamation (and its terminal check) moved to task-execution's application.
      'modules/task-execution/application/taskWorkspacePrune.ts',
      'modules/task-execution/application/lifecycleAlerts/stuckTaskDetector.ts',
      'modules/knowledge-evolution/application/fusionOrchestration.ts',
      'modules/task-execution/application/taskRepair.ts',
      'modules/task-execution/domain/repairOptions.ts',
    ]) {
      expect(HAND_COPIED_TERMINAL.test(SRC(rel)), `${rel} still hand-copies the terminal set`).toBe(
        false,
      )
    }
  })

  test('同名异义陷阱已拆除：taskQuestions 不再导出 TERMINAL_TASK_STATUSES', () => {
    // RFC-454: read the implementation (the `services/taskQuestions` re-export is deleted). RFC-688: the closed set moved
    // to collaboration's domain (`taskQuestionAdmission.ts`), the board to its application; neither exports the trap.
    for (const rel of [
      'modules/collaboration/domain/taskQuestionAdmission.ts',
      'modules/collaboration/application/questions/taskQuestionBoard.ts',
    ])
      expect(SRC(rel)).not.toMatch(/export const TERMINAL_TASK_STATUSES/)
    // 更名后的问题派发关闭集语义不变（刻意窄于生命周期终态——failed/interrupted 可恢复）。
    expect([...QUESTION_DISPATCH_CLOSED_TASK_STATUSES].sort()).toEqual(['canceled', 'done'])
    expect(QUESTION_DISPATCH_CLOSED_TASK_STATUSES.size).toBeLessThan(TERMINAL_TASK_STATUSES.length)
  })

  test('daemon-restart 标记的 writers 与 provider recovery readers 共用 shared 常量', () => {
    expect(DAEMON_RESTART_ERROR_SUMMARY).toBe('daemon-restart')
    for (const rel of [
      'modules/task-execution/infrastructure/local/orphanRunReap.ts',
      'modules/task-execution/infrastructure/taskRecoveryOperations.ts',
      'modules/task-execution/infrastructure/taskExecutionShutdownOperations.ts',
    ]) {
      const src = SRC(rel)
      expect(src).toContain('DAEMON_RESTART_ERROR_SUMMARY')
      // 生产代码不得再出现裸字面量（注释里允许）。
      const codeOnly = src
        .split('\n')
        .filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*'))
        .join('\n')
      expect(codeOnly).not.toContain("'daemon-restart'")
    }
  })
})
