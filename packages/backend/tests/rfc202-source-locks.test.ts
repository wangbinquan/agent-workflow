import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { readTaskAgentSources } from './helpers/taskAgentSource'
// RFC-202 — source-text locks for wiring that is impractical to drive in a
// unit harness (scheduler abort checkpoints, runner persist branch, frontend
// inline judgments). Per CLAUDE.md's test policy these are the minimum
// regression fence when runtime coverage of a giant component is not
// feasible; the behavioral contracts themselves are locked in
// rfc202-lifecycle-exits.test.ts / rfc202-empty-review-auto-approve.test.ts.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..', '..', '..')
const read = (rel: string): string =>
  /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(rel)
    ? readDaemonGraphSource()
    : readFileSync(resolve(ROOT, rel), 'utf8')

describe('RFC-202 source locks', () => {
  test('task engine abort checkpoints thread signal.reason into the provider-neutral lifecycle', () => {
    // RFC-408: the task control plane's terminal writes and outcome settlement moved to
    // engine/task/taskSettlement.ts (`cancelRuntimeTask` is `cancelTaskRun` on the control-plane ports).
    const application = read(
      'packages/backend/src/modules/task-execution/engine/task/taskSettlement.ts',
    )
    // All four checkpoints must pass the abort reason — dropping it silently
    // reverts daemon shutdowns to "canceled by user" (audit P1 F-13). RFC-331
    // now owns that decision behind the runtime lifecycle port.
    const threaded = application.match(/cancelTaskRun\([^)]*ports\.signal\??\.reason\)/g)
    expect(threaded?.length ?? 0).toBeGreaterThanOrEqual(4)
    const helper = application.slice(
      application.indexOf('export async function cancelTaskRun('),
      application.indexOf(
        '\nexport async function settleTaskScopeOutcome(',
        application.indexOf('export async function cancelTaskRun('),
      ),
    )
    // RFC-359 W3-T14：关机 / 会话暂停 / 会话关闭三种 daemon 层中断由同一个判据识别（isDaemonInterruptionAbortReason）。
    expect(helper).toContain('isDaemonInterruptionAbortReason(abortReason)')
    expect(helper).toContain('ports.persistence.runtimeLifecycle.trySet({')
    expect(helper).toContain("to: 'interrupted'")
    expect(helper).toContain('DAEMON_RESTART_ERROR_SUMMARY')
  })

  test('runner persists shutdown-aborted node_runs as interrupted (resume rollback eligibility)', () => {
    const src = readTaskAgentSources()
    // RFC-712: every daemon-level interruption (shutdown, provider-session pause or close) — the script node's
    // criterion; before it only `daemon-shutdown` was, and a provider switch left agent nodes `canceled`.
    expect(src).toContain(
      "status === 'canceled' && isDaemonInterruptionAbortReason(opts.signal?.reason)",
    )
    expect(src).not.toContain('opts.signal?.reason === DAEMON_SHUTDOWN_ABORT_REASON')
    expect(src).toMatch(/persistedStatus\s*=/)
    // resume's rollback-target selection only covers failed/interrupted; a
    // 'canceled' row would be revived WITHOUT rollback (dirty worktree).
    expect(src).toContain("? 'interrupted'")
  })

  test('shutdown survivors + checkpoint interrupts stamp the summary autoResume matches', () => {
    const shutdown = read(
      'packages/backend/src/modules/task-execution/application/recovery/gracefulShutdown.ts',
    )
    expect(shutdown).toContain(
      'dependencies.controller.shutdownActive(DAEMON_SHUTDOWN_ABORT_REASON, budgetMs)',
    )
    expect(shutdown).toContain('dependencies.operations.interruptSurvivor({')
    for (const adapter of [
      'packages/backend/src/modules/task-execution/infrastructure/taskExecutionShutdownOperations.ts',
    ]) {
      const source = read(adapter)
      expect(source).toContain('DAEMON_RESTART_ERROR_SUMMARY')
      expect(source).toContain('errorSummary: DAEMON_RESTART_ERROR_SUMMARY')
      expect(source).not.toContain("errorSummary: 'daemon-shutdown'")
    }
  })

  test('frontend cancel affordance covers awaiting_review/awaiting_human', () => {
    const src = read('packages/frontend/src/routes/tasks.detail.tsx')
    const cancelable = src.slice(
      src.indexOf('const cancelable'),
      src.indexOf('const cancelable') + 400,
    )
    expect(cancelable).toContain("'awaiting_review'")
    expect(cancelable).toContain("'awaiting_human'")
  })

  test('clarify detail wires the sealed-round copy (both causes) and the sealed footer', () => {
    const src = read('packages/frontend/src/routes/clarify.detail.tsx')
    expect(src).toContain('clarify.roundSealedByTaskTerminal')
    expect(src).toContain('clarify.roundDismissedNoHuman')
    expect(src).toContain('clarify.detail.roundSealedFooter')
    for (const bundle of [
      'packages/frontend/src/i18n/zh-CN.ts',
      'packages/frontend/src/i18n/en-US.ts',
    ]) {
      const b = read(bundle)
      expect(b).toContain('roundSealedByTaskTerminal')
      expect(b).toContain('roundDismissedNoHuman')
      expect(b).toContain('roundSealedFooter')
      expect(b).toContain("'task-terminal'")
      expect(b).toContain("'clarify-round-terminal'")
      expect(b).toContain("'workflow-scheduled-referenced'")
      expect(b).not.toContain('resumeFailedAfterSubmit')
    }
  })

  test('terminal sweep is owned by the committed-event consumer with no ambient hook slot', () => {
    const start = read('packages/backend/src/bootstrap/daemonStart.ts')
    const consumers = read(
      'packages/backend/src/modules/task-execution/application/taskLifecycleConsumers.ts',
    )
    expect(start).toContain('createTaskLifecycleDurableConsumerDefinitions')
    // RFC-359 W4-B3：清扫命令只有一份实现，两个 bootstrap 仍经各自的具名绑定装配。
    expect(start).toContain('createHumanGateTerminalSweepCommand')
    expect(start).toContain('createHumanGateTerminalSweepCommand')
    expect(start).toContain('closeTerminalGates(taskId, status)')
    expect(consumers).toContain("id: 'task-terminal-gate-close'")
    expect(start).not.toContain('registerTerminalTaskHook')
    // RFC-733: the writer itself (this read the deleted second copy in `taskLifecycle.ts`).
    const lifecycle = read(
      'packages/backend/src/modules/task-execution/infrastructure/taskRuntimeLifecyclePersistence.ts',
    )
    expect(lifecycle).toContain('publishCommittedEventsAfterCommit(')
    expect(lifecycle).not.toContain('registerTerminalTaskHook')
    expect(lifecycle).not.toContain("from '@/services/terminalSweep'")
    expect(lifecycle).not.toContain("from '@/modules/collaboration/infrastructure/review'")
    expect(lifecycle).not.toContain("from '@/services/clarify")
  })

  test('durable decision receipts remove all three obsolete resume-failure branches', () => {
    for (const file of [
      'packages/frontend/src/routes/reviews.detail.tsx',
      'packages/frontend/src/routes/clarify.detail.tsx',
      'packages/frontend/src/components/tasks/TaskQuestionList.tsx',
    ]) {
      expect(read(file)).not.toContain('resumeFailedAfterSubmit')
    }
  })
})
