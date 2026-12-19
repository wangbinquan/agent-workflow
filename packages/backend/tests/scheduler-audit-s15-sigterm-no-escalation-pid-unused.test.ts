import { readTaskAgentSources } from './helpers/taskAgentSource'
// POSITIVE GUARD (flipped) — design/scheduler-audit-2026-06-10.md S-15, fixed
// by RFC-098 WP-8 (design/RFC-098-scheduler-closeout, survey §wp8-wp9).
//
// This file used to be a CURRENT-BEHAVIOR LOCK pinning the three S-15
// indictments (single fire-and-forget SIGTERM, unbounded `await child.exited`,
// write-only nodeRuns.pid). The fix landed; per the FLIP instructions in the
// original header the assertions are now POSITIVE source-text guards for the
// mechanisms that replaced them:
//
//   1. Kill escalation — POSIX spawns detached (child = its own process-group
//      leader), while Windows stays flat because its tree kill uses Job
//      Object/taskkill and detached Bun children can lose output. `killTree`
//      delegates both host shapes to the same SIGTERM → grace → SIGKILL chain.
//   2. Bounded reaping — `child.exited` and the stdout/stderr pumps race a
//      final reap deadline (grace + margin, armed at first kill / at exit);
//      overrun ⟹ status='failed' + errorMessage='child-unkillable' (with
//      pid), stream readers canceled (`LinePump.cancel`), `child.unref()`.
//   3. pid governance — `platform/execution/local/process.ts` owns isProcessAlive (re-exported
//      from daemonLock.ts beside it) + killProcessTree + killStaleRunProcessTree (the
//      kill-then-proceed helper with the 48h startedAt window and the
//      `ps -o command=` PID-reuse gates). orphans.ts kills live orphans
//      before flipping rows; task.ts resumeTask/retryNode kill before the
//      worktree rollback; stuckTaskDetector grew the S5 rule whose detail
//      carries per-run {nodeRunId,nodeId,pid,lastEventTs}.
//
// Behavioral oracles (stubborn child, group kill reaches the grandchild,
// bounded wall clock) live in tests/rfc098-process-governance.test.ts; this
// file only keeps the wiring honest at the source level.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { detachedProcessGroup } from '../src/platform/execution/local/process'

const BACKEND_SRC = resolve(import.meta.dir, '..', 'src')

const MANAGED_PROCESS = resolve(BACKEND_SRC, 'platform', 'execution', 'local', 'managedProcess.ts')
const ORPHANS = resolve(
  BACKEND_SRC,
  'modules',
  'task-execution',
  'infrastructure',
  'local',
  'orphanRunReap.ts',
)
const STUCK = resolve(
  BACKEND_SRC,
  'modules',
  'task-execution',
  'application',
  'lifecycleAlerts',
  'stuckTaskDetector.ts',
)
// RFC-359 W4-B1 批 2e：恢复读 / 写只有一份 provider 中立实现。
const RECOVERY = resolve(
  BACKEND_SRC,
  'modules',
  'task-execution',
  'infrastructure',
  'taskRecoveryOperations.ts',
)
// RFC-478：`services/task.ts` 退役。恢复与重试的「先杀后回滚」现场是下面两个生产文件。
// RFC-694：续跑迁入 application（`application/taskResume.ts`），杀进程树与工作树重置经续跑存储的效果端口。
const RESUME_PARTICIPANT = resolve(
  BACKEND_SRC,
  'modules',
  'task-execution',
  'application',
  'taskResume.ts',
)
// RFC-681: retry / sync's continuation safety moved to task-execution's application; the kill and the reset are the
// commands' continuation port (implemented in `infrastructure/taskRouteCommandSession.ts`).
const RETRY_OPERATIONS = resolve(
  BACKEND_SRC,
  'modules',
  'task-execution',
  'application',
  'taskRoutes',
  'retryNode.ts',
)
const RETRY_EFFECTS = resolve(
  BACKEND_SRC,
  'modules',
  'task-execution',
  'infrastructure',
  'taskRouteCommandSession.ts',
)
// RFC-572: the process helpers and the daemon lock moved from util/ into platform/execution/local.
const PROCESS_UTIL = resolve(BACKEND_SRC, 'platform', 'execution', 'local', 'process.ts')
const LOCK_UTIL = resolve(BACKEND_SRC, 'platform', 'execution', 'local', 'daemonLock.ts')

function isCommentLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
}

function nonCommentLines(content: string): string[] {
  return content.split('\n').filter((l) => !isCommentLine(l))
}

function countNonCommentMatches(content: string, re: RegExp): number {
  let n = 0
  for (const line of nonCommentLines(content)) {
    const m = line.match(re)
    if (m) n += m.length
  }
  return n
}

describe('S-15 guard: SIGTERM→SIGKILL escalation + group kill (managedProcess.ts)', () => {
  // RFC-280 T7: the kill-escalation + bounded-reap mechanism moved OUT of
  // runner.ts into the unified process primitive (platform/execution/local/
  // managedProcess.ts). The runner now delegates the whole child lifecycle to
  // the selected execution participant; its native implementation still uses
  // runAgentProcess. These guards follow the mechanism to its new home. The
  // behavioral oracles (stubborn child, group kill reaches the grandchild,
  // bounded wall clock) still live in tests/rfc098-process-governance.test.ts.
  const mpSrc = readFileSync(MANAGED_PROCESS, 'utf8')
  const runnerSrc = readTaskAgentSources()
  const nativeExecutionSrc = readFileSync(
    resolve(
      import.meta.dir,
      '../src/modules/task-execution/infrastructure/local/agentExecutionEffect.ts',
    ),
    'utf8',
  )

  test('spawn uses POSIX groups, keeps Windows flat, and delegates tree kill', () => {
    // POSIX needs a process-group leader for `-pid`; Windows has no such group
    // and uses Job Object/taskkill. The predicate is the shared
    // detachedProcessGroup() (RFC-396), which also locks the Windows output fix
    // shared with spawnVersionProbe and the verification/adapter executors.
    expect(countNonCommentMatches(mpSrc, /detached: detachedProcessGroup\(\)/g)).toBe(1)
    expect(detachedProcessGroup('win32')).toBe(false)
    expect(detachedProcessGroup('linux')).toBe(true)
    expect(detachedProcessGroup('darwin')).toBe(true)
    // killTree delegates the group signal to killProcessTree (platform/execution/local/process),
    // keeping the single-process `child.kill` fallback.
    expect(countNonCommentMatches(mpSrc, /killProcessTree\(pid, signal\)/g)).toBe(1)
    expect(mpSrc).toContain("child.kill(signal === 'SIGKILL' ? 9 : 15)")
    // The runner no longer spawns or kills directly — it hands the child to the
    // unified executor through the selected agent invocation (RFC-370 M1).
    expect(runnerSrc).toContain('await invocation.execute(')
    expect(countNonCommentMatches(runnerSrc, /Bun\.spawn\(/g)).toBe(0)
  })

  test('escalation chain exists: SIGTERM now, SIGKILL after the grace timer', () => {
    // managedProcess `escalate()` fires SIGTERM immediately, arms an unref'd
    // grace timer, then SIGKILLs.
    const escStart = mpSrc.indexOf('const escalate = (): void => {')
    const escEnd = mpSrc.indexOf('\n  const onAbort', escStart)
    expect(escStart).toBeGreaterThan(-1)
    expect(escEnd).toBeGreaterThan(escStart)
    const escSrc = mpSrc.slice(escStart, escEnd)
    // RFC-356 T10：三处杀树都改走 `killTreeForRun`（同一个 `killTree`，外加「本次运行
    // 杀过树」的门，供收尾等树静默用）。升级链的判据不变——先 SIGTERM、宽限后 SIGKILL。
    expect(countNonCommentMatches(escSrc, /killTreeForRun\('SIGTERM'\)/g)).toBe(1)
    expect(countNonCommentMatches(escSrc, /killTreeForRun\('SIGKILL'\)/g)).toBe(1)
    // The grace timer must be unref'd (a wedged child can't pin bun test).
    expect(escSrc).toContain('killTimer.unref()')
    // Both the caller abort and the timeout route through the same escalate().
    expect(countNonCommentMatches(mpSrc, /\bescalate\(\)/g)).toBeGreaterThanOrEqual(2)
  })

  test('child.exited and the pumps are bounded by a drain deadline', () => {
    // managedProcess races the pump drain against a bounded deadline; a child
    // that survives SIGKILL past it is reported `child-unkillable`, which the
    // agent adapter maps to `unreaped` and the runner turns into a
    // child-unkillable failure (with pid).
    expect(countNonCommentMatches(mpSrc, /Promise\.race/g)).toBeGreaterThanOrEqual(1)
    expect(mpSrc).toContain("outcome = 'child-unkillable'")
    expect(countNonCommentMatches(mpSrc, /\.cancel\(\)/g)).toBeGreaterThanOrEqual(2)
    // RFC-370: only the native participant formats the original PID diagnostic;
    // the runner still reports it for the same unreaped terminal outcome.
    expect(countNonCommentMatches(nativeExecutionSrc, /child-unkillable/g)).toBeGreaterThanOrEqual(
      1,
    )
    // RFC-370 M1: the invocation's outcome carries the report and message.
    expect(runnerSrc).toContain('runResult.reportUnreaped({')
    expect(runnerSrc).toContain('runResult.unreapedMessage(graceMs + FINAL_REAP_MARGIN_MS)')
    expect(runnerSrc).toContain("runResult.result === 'unreaped'")
  })
})

describe('S-15 guard: nodeRuns.pid is consumed by process governance', () => {
  test('process.ts owns the liveness + kill-tree vocabulary; daemonLock.ts re-exports', () => {
    const processSrc = readFileSync(PROCESS_UTIL, 'utf8')
    expect(countNonCommentMatches(processSrc, /export function isProcessAlive/g)).toBe(1)
    expect(countNonCommentMatches(processSrc, /export function killProcessTree/g)).toBe(1)
    expect(
      countNonCommentMatches(processSrc, /export async function killStaleRunProcessTree/g),
    ).toBe(1)
    // Both PID-reuse noise gates live in the shared helper.
    expect(processSrc).toContain('STALE_RUN_PID_MAX_AGE_MS')
    expect(processSrc).toContain("'-o', 'command='")

    const lockSrc = readFileSync(LOCK_UTIL, 'utf8')
    expect(countNonCommentMatches(lockSrc, /export \{ isProcessAlive \}/g)).toBe(1)
  })

  test('orphan reaper kills live children before flipping rows', () => {
    const orphansSrc = readFileSync(ORPHANS, 'utf8')
    // RFC-224 introduced an injectable kill dependency so boot-recovery tests
    // can prove fail-closed capability issuance. Production still falls back to
    // the same helper, and the awaited kill remains before the status flip.
    const killCall = '(dependencies.killStaleRunProcessTree ?? killStaleRunProcessTree)(r, {'
    const killIdx = orphansSrc.indexOf(killCall)
    const flipIdx = orphansSrc.indexOf('await operations.interruptNodeRun({', killIdx)
    expect(killIdx).toBeGreaterThan(-1)
    expect(flipIdx).toBeGreaterThan(killIdx)
    expect(
      countNonCommentMatches(orphansSrc, /killStaleRunProcessTree \?\? killStaleRunProcessTree/g),
    ).toBe(1)
    expect(countNonCommentMatches(orphansSrc, /\bpid\b/g)).toBeGreaterThan(0)
  })

  test('resume + retry kill-then-proceed before the worktree rollback', () => {
    // RFC-478: `services/task.ts` is gone. Its last three matches were only the test-only
    // continuation bag's injected field and type import (resumeTask / retryNode had already moved),
    // so the lock now reads the two production sites. Resume reaps each run before the real
    // rollback; retry / sync kills each run's tree before resetting the worktree.
    const resume = readFileSync(RESUME_PARTICIPANT, 'utf8')
    expect(
      countNonCommentMatches(
        resume,
        /await dependencies\.effects\.killRunProcessTree\(input\.run\)/g,
      ),
    ).toBe(1)
    const resumeStart = resume.indexOf('async function rollbackForResume(')
    const resumeRollback = resume.indexOf(
      'await dependencies.effects.rollbackRunWorktrees(rollbackTarget, run)',
      resumeStart,
    )
    expect(resumeStart).toBeGreaterThan(-1)
    expect(resumeRollback).toBeGreaterThan(resumeStart)
    expect(resume.lastIndexOf('await reapRun(dependencies, {', resumeRollback)).toBeGreaterThan(
      resumeStart,
    )

    const retry = readFileSync(RETRY_OPERATIONS, 'utf8')
    expect(
      countNonCommentMatches(
        retry,
        /await dependencies\.store\.continuation\.killRunProcessTree\(run\)/g,
      ),
    ).toBe(1)
    const retryKill = retry.indexOf('await dependencies.store.continuation.killRunProcessTree(run)')
    expect(
      retry.indexOf(
        'await dependencies.store.continuation.rollbackRunWorktrees(target, run)',
        retryKill,
      ),
    ).toBeGreaterThan(retryKill)
    const effects = readFileSync(RETRY_EFFECTS, 'utf8')
    expect(countNonCommentMatches(effects, /killStaleRunProcessTree\(run\)/g)).toBe(1)
    // RFC-725: the rollback runs on the deployment's workspace git operations.
    expect(effects).toContain('rollbackNodeRunWorktrees(target, run.rollback, {}, log, git)')
  })

  test('stuck detector grew the S5 rule and surfaces pid in its detail', () => {
    const stuckSrc = readFileSync(STUCK, 'utf8')
    expect(countNonCommentMatches(stuckSrc, /'S5'/g)).toBeGreaterThanOrEqual(2)
    expect(countNonCommentMatches(stuckSrc, /\bpid\b/g)).toBeGreaterThan(0)
    expect(stuckSrc).toContain('operations.loadStuckTaskSnapshots(')
    for (const adapter of [RECOVERY]) {
      const source = readFileSync(adapter, 'utf8')
      expect(source).toContain('latestEventTsForRun')
      expect(source).toContain('lastEventTs')
      expect(source).toContain('pid: nodeRunColumns.pid')
    }
  })
})
