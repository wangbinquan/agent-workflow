// RFC-054 W1-3 — crash-recovery e2e: SIGKILL daemon mid-task, restart against
// the same home, watch lifecycle invariants flip the orphan task to
// `interrupted`, then resume via the UI and observe it complete.
//
// LOCKS: the "daemon-restart" recovery user骨牌 (orphans.ts boot reap +
// resumeTask scheduler kick + frontend Resume button wiring). Three angles:
//
//   1. SIGKILL → restart → interrupted → click Resume → done
//      (the headline crash recovery loop — what users experience after an
//       unexpected daemon death.)
//
//   2. SIGTERM → restart → task ends `canceled` (NOT resumable via Resume)
//      (graceful shutdown is a distinct contract — the scheduler's abort
//       handler marks the task `canceled`, which `resumeTask` deliberately
//       does not accept. Users relaunch instead of resuming. Catches future
//       refactors that accidentally collapse the canceled/interrupted
//       distinction.)
//
//   3. Two SIGKILLs in a row → final resume → done
//      (resume is idempotent across multiple interrupt cycles. Catches
//       "resume only works once" regressions.)
//
// Each case rebuilds a fresh repo + workflow under its own AGENT_WORKFLOW_HOME
// so they are independent. The slow opencode stub (`stub-opencode-slow.sh`)
// is driven by env var `STUB_OPENCODE_SLEEP_MS`: on the first daemon we set
// it high so the task is in `running` when we kill; on the resume daemon we
// set it 0 so the task completes promptly.

import { test, expect } from '@playwright/test'
import { rmSync } from 'node:fs'

import { startDaemon } from './harness'
import {
  PROGRESS_TIMEOUT_MS,
  getTaskStatus,
  launchTask,
  makeFixtureRepo,
  pollUntilTerminal,
  primeAuthLocalStorage,
  resumeTaskThroughUi,
  seedAgentAndWorkflow,
  waitForStatus,
} from './helpers/crashRecovery'

// Crash-recovery loop touches the database multiple times across daemon
// restarts; default 90s timeout is enough but bump locally if the e2e box
// is slow.
// Every case owns its daemon/home and ephemeral port; run concurrently across workers (RFC-635 A4).
// Companion graceful-shutdown case runs in `e2e/crash-recovery-sigterm.spec.ts`.
test.describe.configure({ mode: 'parallel' })
test.setTimeout(120_000)

test('SIGKILL daemon mid-task → restart → task=interrupted → click Resume → done', async ({
  page,
}) => {
  const repo = makeFixtureRepo()

  // Daemon A: slow stub so the task is still running when we kill.
  const daemonA = await startDaemon({
    stubMode: 'slow',
    extraEnv: { STUB_OPENCODE_SLEEP_MS: '15000' },
  })
  const home = daemonA.home

  try {
    const fixtures = await seedAgentAndWorkflow(daemonA)
    const taskId = await launchTask(daemonA, fixtures.workflowId, repo.repoDir)

    // Wait until the task is actually in 'running' (scheduler dispatched +
    // runner spawned its child + the stub started sleeping).
    await waitForStatus(daemonA, taskId, (s) => s === 'running', PROGRESS_TIMEOUT_MS, 'A-running')

    // Hard kill — exercises orphans.reapOrphanRuns on next boot.
    await daemonA.killChild('SIGKILL')

    // Daemon B: same home, slow stub but with 0ms sleep so the resumed task
    // completes promptly.
    const daemonB = await startDaemon({
      home,
      stubMode: 'slow',
      extraEnv: { STUB_OPENCODE_SLEEP_MS: '0' },
    })

    try {
      // Boot-time reap must have flipped the orphan.
      const afterRestart = await getTaskStatus(daemonB, taskId)
      expect(afterRestart).toBe('interrupted')

      // UI surfaces the interrupted state on the task detail page.
      await primeAuthLocalStorage(page, daemonB)
      await page.goto(`${daemonB.baseUrl}/tasks/${taskId}`)
      await expect(page.locator('.status-chip', { hasText: /interrupted/i }).first()).toBeVisible({
        timeout: 15_000,
      })

      // Click Resume task — the button comes from i18n 'tasks.resumeButton'
      // = 'Resume task' under en-US.
      await resumeTaskThroughUi(page, daemonB, taskId)

      // Task reaches done.
      const final = await pollUntilTerminal(daemonB, taskId, 30_000)
      expect(final).toBe('done')

      // Cross-check via UI — the status chip flips to 'done'.
      await expect(page.locator('.status-chip', { hasText: /^done$/i }).first()).toBeVisible({
        timeout: 15_000,
      })
    } finally {
      await daemonB.stop()
    }
  } finally {
    // Both daemons share the home; second stop kept it (keepHome=true), so
    // the spec explicitly drops it now.
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
    repo.cleanup()
  }
})

test('multiple SIGKILL → restart cycles, final resume reaches done (idempotent)', async ({
  page,
}) => {
  const repo = makeFixtureRepo()

  // Cycle 1: launch + kill A.
  const daemonA = await startDaemon({
    stubMode: 'slow',
    extraEnv: { STUB_OPENCODE_SLEEP_MS: '15000' },
  })
  const home = daemonA.home

  try {
    const fixtures = await seedAgentAndWorkflow(daemonA)
    const taskId = await launchTask(daemonA, fixtures.workflowId, repo.repoDir)
    await waitForStatus(
      daemonA,
      taskId,
      (s) => s === 'running',
      PROGRESS_TIMEOUT_MS,
      'A-running-cycle1',
    )
    await daemonA.killChild('SIGKILL')

    // Cycle 2: same slow stub so the resumed task ALSO ends up running, then
    // we kill again.
    const daemonB = await startDaemon({
      home,
      stubMode: 'slow',
      extraEnv: { STUB_OPENCODE_SLEEP_MS: '15000' },
    })
    expect(await getTaskStatus(daemonB, taskId)).toBe('interrupted')

    // Resume via REST (UI variant covered in case 1).
    const r1 = await fetch(`${daemonB.baseUrl}/api/tasks/${taskId}/resume`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemonB.token}` },
    })
    expect(r1.ok).toBe(true)
    await waitForStatus(
      daemonB,
      taskId,
      (s) => s === 'running',
      PROGRESS_TIMEOUT_MS,
      'B-running-cycle2',
    )
    await daemonB.killChild('SIGKILL')

    // Cycle 3: fast stub so the final resume actually completes.
    const daemonC = await startDaemon({
      home,
      stubMode: 'slow',
      extraEnv: { STUB_OPENCODE_SLEEP_MS: '0' },
    })

    try {
      expect(await getTaskStatus(daemonC, taskId)).toBe('interrupted')

      await primeAuthLocalStorage(page, daemonC)
      await page.goto(`${daemonC.baseUrl}/tasks/${taskId}`)
      await expect(page.locator('.status-chip', { hasText: /interrupted/i }).first()).toBeVisible({
        timeout: 15_000,
      })

      await resumeTaskThroughUi(page, daemonC, taskId)
      const final = await pollUntilTerminal(daemonC, taskId, 30_000)
      expect(final).toBe('done')
    } finally {
      await daemonC.stop()
    }
  } finally {
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
    repo.cleanup()
  }
})
