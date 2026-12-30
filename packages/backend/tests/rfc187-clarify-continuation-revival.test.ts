import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-187 T13 (Codex design-gate P1-7① + impl-gate P1) — the answer-handoff crash wedge.
//
// A human answers a leader clarify: the answer + a PENDING clarify-answer continuation row
// commit, then the route calls `resumeTask` fire-and-forget. If the daemon dies in that
// window, boot's reaper flips the pending row to `interrupted` — but leaves the TASK
// `awaiting_human`, because it only reaps pending/running TASKS. Before this fix nothing
// could ever drive that continuation again:
//   • auto-resume only scanned `interrupted` TASKS  → skipped it;
//   • engine adoption only takes `pending` ROWS      → skipped it;
//   • `interrupted` is terminal (no transition out)  → nothing could flip it back.
// The human's answer was silently lost and the task sat awaiting_human forever.
//
// Fix = revive-by-re-mint at engine entry (like the DAG revives a terminal row) + an
// auto-resume sweep that recognises this second wedge shape.

import {
  type NodeRunFixtureSpec,
  type TaskFixtureSpec,
  nodeRunFixture,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterEach, describe, expect, test } from 'bun:test'
import { __resetRecoveryCountersForTest } from '../src/platform/health/recoveryCounters'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'
import { autoResumeInterruptedTasks } from '../src/modules/task-execution/application/recovery/autoResume'
// RFC-359 W4-D19c-tail：判据 + 复活都改指生产那份（中立回合驱动）。合一时这两样**都没带过来**
// ——auto-resume 那一半还在，但唤醒后驱动只铸普通 `wg-leader-round`，而 Q&A 注入只发生在澄清
// 血缘的 rerun 上，于是人的回答照样丢。本次一并补回。
import { isKilledClarifyContinuation } from '@/modules/task-execution/engine/task/workgroup/workgroupTurns'
import { CLARIFY_RERUN_CAUSES, isClarifyRerunCause } from '@agent-workflow/shared'
import { createTaskExecutionPersistence } from '../src/modules/task-execution/composition/taskExecutionPersistence'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'

// RFC-187: this suite drives REAL auto-resume, which bumps the process-global
// recovery counters. bun shares the module registry across test files under CI's
// coverage run, so leaving them bumped made another suite's exact-count assertion
// (rfc108-recovery-events) fail depending on file order. Leave no residue.
afterEach(() => __resetRecoveryCountersForTest())

describe('RFC-187 T13 — isKilledClarifyContinuation', () => {
  test('an interrupted clarify-answer row = a continuation the restart killed', () => {
    expect(
      isKilledClarifyContinuation({ status: 'interrupted', rerunCause: 'clarify-answer' }),
    ).toBe(true)
    expect(
      isKilledClarifyContinuation({
        status: 'interrupted',
        rerunCause: 'cross-clarify-questioner-rerun',
      }),
    ).toBe(true)
  })

  test('a NON-clarify interrupted row is ordinary restart history (not revived)', () => {
    // reviving these would re-run ordinary work the engine re-derives from its own wake.
    for (const cause of ['wg-leader-round', 'wg-assignment', 'wg-message-turn', 'revival', null]) {
      expect(isKilledClarifyContinuation({ status: 'interrupted', rerunCause: cause })).toBe(false)
    }
  })

  test('a clarify continuation that is NOT interrupted is untouched', () => {
    for (const status of ['pending', 'running', 'done', 'failed', 'canceled']) {
      expect(isKilledClarifyContinuation({ status, rerunCause: 'clarify-answer' })).toBe(false)
    }
  })

  test('the SQL cause list and the predicate share one source (cannot drift)', () => {
    for (const c of CLARIFY_RERUN_CAUSES) expect(isClarifyRerunCause(c)).toBe(true)
  })
})

type TaskInsert = TaskFixtureSpec
type NodeRunInsert = NodeRunFixtureSpec

async function seedWedged(
  db: PersistenceDb,
  opts: {
    taskStatus: TaskInsert['status']
    runStatus: NodeRunInsert['status']
    cause: NodeRunInsert['rerunCause']
  },
): Promise<string> {
  const taskId = ulid()
  const wfId = ulid()
  await workflowFixture(db, { id: wfId, name: `wf-${taskId}`, definition: '{}' })
  await taskFixture(db, {
    id: taskId,
    // Preserve the root lineage supplied by the original SQLite INSERT trigger.
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    name: 'wedged',
    workflowId: wfId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/x',
    worktreePath: '/tmp/x',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: opts.taskStatus,
    inputs: '{}',
    startedAt: Date.now(),
    workgroupId: 'wg1',
  })
  await nodeRunFixture(db, {
    id: ulid(),
    taskId,
    nodeId: '__wg_leader__',
    status: opts.runStatus,
    iteration: 0,
    retryIndex: 0,
    rerunCause: opts.cause,
    startedAt: Date.now(),
  })
  return taskId
}

describeEachProvider('RFC-187 T13 — auto-resume sweeps the answer-handoff wedge', (harness) => {
  const sweep = async (db: PersistenceDb) => {
    const resumed: string[] = []
    const res = await autoResumeInterruptedTasks({
      operations: createTaskExecutionPersistence(db, {
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }).recoveryAdministration,
      breaker: { maxPerWindow: 3, windowMs: 3_600_000 },
      resume: (id) => {
        resumed.push(id)
        return Promise.resolve()
      },
    })
    return { res, resumed }
  }

  test('awaiting_human + an interrupted clarify-answer row IS resumed (the wedge)', async () => {
    const db = harness.db
    const taskId = await seedWedged(db, {
      taskStatus: 'awaiting_human',
      runStatus: 'interrupted',
      cause: 'clarify-answer',
    })
    const { resumed } = await sweep(db)
    // before the fix this was [] — the answered continuation was wedged forever.
    expect(resumed).toEqual([taskId])
  })

  test('a task legitimately PARKED on an unanswered clarify is NOT resumed', async () => {
    // no killed continuation row ⇒ it is genuinely waiting for a human; resuming it would
    // yank a task out from under the person answering it.
    const db = harness.db
    await seedWedged(db, {
      taskStatus: 'awaiting_human',
      runStatus: 'awaiting_human',
      cause: 'clarify-park',
    })
    const { resumed } = await sweep(db)
    expect(resumed).toEqual([])
  })

  test('awaiting_human + an interrupted NON-clarify row is NOT resumed', async () => {
    const db = harness.db
    await seedWedged(db, {
      taskStatus: 'awaiting_human',
      runStatus: 'interrupted',
      cause: 'wg-leader-round',
    })
    const { resumed } = await sweep(db)
    expect(resumed).toEqual([])
  })
})

describe('RFC-187 T13 — source locks (driver-entry revive)', () => {
  // RFC-359 W4-D19c-tail：入口搬到中立回合驱动，两个 provider 共用。
  const RUNNER = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'task-execution',
      'engine',
      'task',
      'workgroup',
      'workgroupTurns.ts',
    ),
    'utf8',
  )

  test('the driver revives killed continuations at (re)entry, next to the assignment reconcile', () => {
    expect(RUNNER).toContain(
      'await reviveKilledClarifyContinuations(persistence, first, host, input.log)',
    )
    expect(RUNNER).toMatch(/reviveKilledClarifyContinuations[\s\S]{0,1600}kind: 'mint-host-run'/)
    // 保住澄清血缘——正是它让人回答过的 Q&A 重新注回提示词。
    // 用 regex 而非 toContain：prettier 会按行宽折行，锁字面串等于锁排版。
    // 2026-12-30：读的是这一轮开头那条 run 的原因——断流后引擎自己重跑的那条另记一种。
    expect(RUNNER).toMatch(
      /cause:\s*NEW_CLARIFY_TRIGGER_CAUSES\.find\(\(cause\) => cause === rerunCause\)/,
    )
    // 只复活每组最新那条（更早的 interrupted 续跑已被取代，属于历史）。RFC-374：「最新」按铸造
    // 序显式选取，不再依赖装载顺序的最后一条。
    // RFC-395 II-a A3: the oracle stamps the order of the group before driving. The run of a confirmation is none of
    // the node's turns: it comes after the turn that was killed, and must not hide it.
    expect(RUNNER).toContain('if (isGateRun(run)) continue')
    expect(RUNNER).toContain(
      'const latest = group.sort((a, b) => a.selection.sequence - b.selection.sequence).at(-1)',
    )
  })
})
