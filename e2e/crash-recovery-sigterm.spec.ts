// RFC-054 W1-3 / RFC-632 Track A3: companion spec split from `e2e/crash-recovery.spec.ts`
// so the graceful SIGTERM/drain shutdown recovery case runs in its own Playwright worker
// while keeping default per-case retry mode and zero assertion reduction.
import { test, expect } from '@playwright/test'
import { rmSync } from 'node:fs'

import { startDaemon } from './harness'
import {
  PROGRESS_TIMEOUT_MS,
  getTaskStatus,
  launchTask,
  makeFixtureRepo,
  pollUntilTerminal,
  seedAgentAndWorkflow,
  waitForStatus,
} from './helpers/crashRecovery'

test.describe.configure({ mode: 'default' })
test.setTimeout(120_000)

test('SIGTERM (graceful) → task ends interrupted and remains resumable', async () => {
  const repo = makeFixtureRepo()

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
      'A-running-sigterm',
    )

    // SIGTERM walks the graceful-shutdown path: gracefulShutdown.ts aborts
    // in-flight runners (their AbortControllers SIGTERM the opencode child).
    // RFC-202 records this as daemon-restart/interrupted, not a user cancel,
    // so the existing task remains resumable after the daemon returns.
    // 35s SIGKILL fallback gives the 30s graceful budget headroom.
    // RFC-254 T7: ask for a DRAIN, not a signal. Windows has no SIGTERM —
    // `child.kill('SIGTERM')` there delivers TerminateProcess — so a spec that
    // signalled would be testing a crash while asserting the graceful outcome.
    // On POSIX this is still exactly `SIGTERM`.
    await daemonA.requestGracefulShutdown(35_000)

    // LOCKS: a daemon-owned shutdown must not masquerade as a user cancel.
    // The harness disables boot auto-resume, so exercise the explicit resume
    // endpoint and prove the original task can still reach done.
    const daemonB = await startDaemon({
      home,
      stubMode: 'slow',
      extraEnv: { STUB_OPENCODE_SLEEP_MS: '0' },
    })
    try {
      const afterRestart = await getTaskStatus(daemonB, taskId)
      expect(afterRestart).toBe('interrupted')

      const resumeRes = await fetch(`${daemonB.baseUrl}/api/tasks/${taskId}/resume`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemonB.token}` },
      })
      expect(resumeRes.ok).toBe(true)
      const resumed = await pollUntilTerminal(daemonB, taskId, 30_000)
      expect(resumed).toBe('done')

      // Sanity: we can still launch a NEW task on the same workflow + repo
      // (graceful shutdown didn't poison the daemon's runtime).
      const newTaskId = await launchTask(daemonB, fixtures.workflowId, repo.repoDir, 'relaunch')
      const final = await pollUntilTerminal(daemonB, newTaskId, 30_000)
      expect(final).toBe('done')
    } finally {
      await daemonB.stop()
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
