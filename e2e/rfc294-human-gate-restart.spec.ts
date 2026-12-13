// RFC-294 pre-refactor compatibility oracle — human gates must survive daemon
// replacement without changing task/gate identity or losing continuation.
//
// This deliberately crosses the real production seams that W2/W3 will move:
// public HTTP -> task scheduler -> runtime protocol -> collaboration storage ->
// daemon boot recovery -> continuation dispatch.  Unit tests already cover the
// individual review/clarify state machines; this test protects the user journey
// that is easiest to lose while those pieces move into bounded contexts:
//
//   launch -> clarify parks -> SIGKILL/restart -> answer -> review parks ->
//   SIGKILL/restart -> approve -> task done with the original run identities.

import { expect, test } from '@playwright/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { initGitRepo, repoRemoteUrl } from './command'
import { startDaemon, type DaemonHandle } from './harness'
import {
  expectOk,
  pendingClarify,
  pendingReview,
  seedWorkflow,
  taskStatus,
  waitForTaskStatus,
} from './helpers/humanGateRestart'

// Every case owns its daemon/home. Keep file order, but retry only the failed case.
// Companion commit-before-wake SIGKILL cases run in `e2e/rfc294-human-gate-restart-review.spec.ts`.
test.describe.configure({ mode: 'default' })
test.setTimeout(150_000)

test('clarify and review keep their durable identities across separate daemon crashes', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'aw-rfc294-gate-restart-repo-'))
  const stubState = mkdtempSync(join(tmpdir(), 'aw-rfc294-gate-restart-stub-'))
  writeFileSync(join(repoDir, 'README.md'), '# RFC-294 human gate restart\n', 'utf8')
  initGitRepo(repoDir)

  let daemonA: DaemonHandle | undefined
  let daemonB: DaemonHandle | undefined
  let daemonC: DaemonHandle | undefined
  let home: string | undefined
  try {
    daemonA = await startDaemon({
      stubMode: 'clarify',
      extraEnv: { CLARIFY_STUB_STATE: stubState, AW_E2E_OS_CADENCE_MS: '150' },
    })
    home = daemonA.home
    const workflowId = await seedWorkflow(daemonA)
    const launchResponse = await fetch(`${daemonA.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemonA.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        workflowId,
        name: 'rfc294-human-gate-restart-task',
        repoUrl: repoRemoteUrl(repoDir),
        ref: 'main',
        inputs: { topic: 'durable bounded-context migration' },
      }),
    })
    expectOk(launchResponse, 'launch restart task')
    const taskId = ((await launchResponse.json()) as { id: string }).id

    await waitForTaskStatus(daemonA, taskId, 'awaiting_human')
    const clarifyBeforeCrash = await pendingClarify(daemonA, taskId)
    expect(clarifyBeforeCrash.askingNodeId).toBe('designer')
    expect(clarifyBeforeCrash.iteration).toBe(0)
    expect(clarifyBeforeCrash.questionCount).toBe(2)

    await daemonA.killChild('SIGKILL')
    daemonA = undefined
    daemonB = await startDaemon({
      home,
      stubMode: 'clarify',
      extraEnv: { CLARIFY_STUB_STATE: stubState, AW_E2E_OS_CADENCE_MS: '150' },
    })

    // A parked task owns no live runtime process. Boot recovery must preserve
    // the gate instead of converting it to interrupted/canceled or re-minting it.
    expect(await taskStatus(daemonB, taskId)).toBe('awaiting_human')
    const clarifyAfterRestart = await pendingClarify(daemonB, taskId)
    expect(clarifyAfterRestart.intermediaryNodeRunId).toBe(clarifyBeforeCrash.intermediaryNodeRunId)
    expect(clarifyAfterRestart.iteration).toBe(clarifyBeforeCrash.iteration)

    const answerResponse = await fetch(
      `${daemonB.baseUrl}/api/clarify/${clarifyAfterRestart.intermediaryNodeRunId}/answers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemonB.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          answers: [
            {
              questionId: 'q-db',
              selectedOptionIndices: [0],
              selectedOptionLabels: [],
              customText: '',
            },
            {
              questionId: 'q-lang',
              selectedOptionIndices: [0],
              selectedOptionLabels: [],
              customText: '',
            },
          ],
          directive: 'stop',
          ifMatchIteration: clarifyAfterRestart.iteration,
        }),
      },
    )
    expectOk(answerResponse, 'answer clarify after restart')
    expect((await answerResponse.json()) as { ok: boolean }).toMatchObject({ ok: true })

    const reviewBeforeCrash = await pendingReview(daemonB, taskId)
    expect(reviewBeforeCrash.reviewIteration).toBe(0)
    await daemonB.killChild('SIGKILL')
    daemonB = undefined
    daemonC = await startDaemon({
      home,
      stubMode: 'clarify',
      extraEnv: { CLARIFY_STUB_STATE: stubState, AW_E2E_OS_CADENCE_MS: '150' },
    })

    expect(await taskStatus(daemonC, taskId)).toBe('awaiting_review')
    const reviewAfterRestart = await pendingReview(daemonC, taskId)
    expect(reviewAfterRestart.nodeRunId).toBe(reviewBeforeCrash.nodeRunId)
    expect(reviewAfterRestart.reviewIteration).toBe(reviewBeforeCrash.reviewIteration)

    const approveResponse = await fetch(
      `${daemonC.baseUrl}/api/reviews/${reviewAfterRestart.nodeRunId}/decision`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemonC.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approved', reviewIteration: 0 }),
      },
    )
    expectOk(approveResponse, 'approve review after restart')
    await waitForTaskStatus(daemonC, taskId, 'done')

    // The final read crosses the task query adapter and proves continuation
    // completed the original rows rather than merely flipping the task status.
    const runsResponse = await fetch(`${daemonC.baseUrl}/api/tasks/${taskId}/node-runs`, {
      headers: { Authorization: `Bearer ${daemonC.token}` },
    })
    expectOk(runsResponse, 'read final node runs')
    const execution = (await runsResponse.json()) as {
      runs: Array<{ id: string; nodeId: string; status: string }>
      outputs: Array<{ port: string; value: string }>
    }
    expect(
      execution.runs.find((run) => run.id === clarifyAfterRestart.intermediaryNodeRunId),
    ).toMatchObject({ nodeId: 'clarify', status: 'done' })
    expect(execution.runs.find((run) => run.id === reviewAfterRestart.nodeRunId)).toMatchObject({
      nodeId: 'review',
      status: 'done',
    })
    expect(execution.outputs.some((output) => output.port === 'doc')).toBe(true)
  } finally {
    if (daemonC !== undefined) await daemonC.stop()
    if (daemonB !== undefined) await daemonB.stop()
    if (daemonA !== undefined) await daemonA.stop()
    if (home !== undefined) rmSync(home, { recursive: true, force: true })
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(stubState, { recursive: true, force: true })
  }
})
