// End-to-end workflow catalog (advanced nested wrappers, human review/clarify
// interactions, runtime lifecycle, and depth-3 nesting). Companion to
// `workflow-matrix.spec.ts` so Playwright schedules both halves in parallel.

import { expect, test } from '@playwright/test'

import {
  createWorkflowMatrixHarness,
  expectHttp,
  frameKey,
  onlyRun,
  outputValue,
  pathsOf,
  runsFor,
  sorted,
  type CatalogFile,
} from './helpers/workflowMatrix'

const ADVANCED_CATALOG_FILES: readonly CatalogFile[] = [
  'mixed-wrapper-human-roundtrip.yaml',
  'wrapper-loop-review.yaml',
  'clarify-self-roundtrip.yaml',
  'clarify-cross-agent-roundtrip.yaml',
  'wrapper-loop-nested.yaml',
  'wrapper-nested-depth3.yaml',
  'runtime-lifecycle.yaml',
]

const matrix = createWorkflowMatrixHarness(ADVANCED_CATALOG_FILES)

test.setTimeout(180_000)

test.beforeAll(() => matrix.setup())
test.afterAll(() => matrix.teardown())

test('mixed wrappers + humans: clarified decision survives review rejection before fanout and final approval', async () => {
  const task = await matrix.launchOk('mixed-wrapper-human-roundtrip.yaml', {
    goal: 'ship the reviewed release',
  })

  const humanPark = await matrix.waitForTask(
    task.id,
    (row) => row.status === 'awaiting_human' || row.status === 'failed',
  )
  expect(humanPark.status).toBe('awaiting_human')
  const clarification = await matrix.waitForClarify(task.id, 'self')
  expect(clarification.askingNodeId).toBe('mixed_writer')
  await matrix.answerClarify(clarification, 'q-mixed')

  await matrix.waitForTask(
    task.id,
    (row) => row.status === 'awaiting_review' || row.status === 'failed',
  )
  const firstReview = await matrix.waitForReview(task.id)
  const reject = await matrix.apiFetch(`/api/reviews/${firstReview.nodeRunId}/decision`, {
    method: 'POST',
    body: JSON.stringify({
      decision: 'rejected',
      rejectReason: 'preserve the clarified target and revise the implementation',
      reviewIteration: firstReview.reviewIteration,
    }),
  })
  await expectHttp(reject, 200, 'reject mixed inner review')

  const afterReject = await matrix.waitForTask(
    task.id,
    (row) =>
      row.status === 'awaiting_review' ||
      row.status === 'awaiting_human' ||
      row.status === 'failed',
  )
  const afterRejectRuns = await matrix.nodeRuns(task.id)
  expect(
    afterReject.status,
    JSON.stringify({
      task: { id: task.id, status: afterReject.status, errorMessage: afterReject.errorMessage },
      runs: afterRejectRuns.runs.map((run) => ({
        id: run.id,
        nodeId: run.nodeId,
        status: run.status,
        containerRunId: run.containerRunId,
        parentNodeRunId: run.parentNodeRunId,
        iteration: run.iteration,
        retryIndex: run.retryIndex,
        failureCode: run.failureCode,
        errorMessage: run.errorMessage,
        ...(run.nodeId === 'mixed_summary' ? { promptText: run.promptText } : {}),
      })),
      outputs: afterRejectRuns.outputs,
    }),
  ).toBe('awaiting_review')
  expect(afterRejectRuns.runs.find((run) => run.id === firstReview.nodeRunId)?.nodeId).toBe(
    'draft_review',
  )
  const secondReview = await matrix.waitForReview(task.id, firstReview.reviewIteration + 1)
  const revised = afterRejectRuns
  const writerRuns = runsFor(revised, 'mixed_writer').sort((a, b) => a.id.localeCompare(b.id))
  expect(writerRuns).toHaveLength(3)
  // RFC-131 aging intentionally removes old Q&A after the agent has emitted a
  // valid output. The resolved choice survives through Prior Output instead.
  expect(writerRuns[2]?.promptText).not.toContain('## Clarify Q&A')
  expect(writerRuns[2]?.promptText).not.toContain('answers above')
  expect(writerRuns[2]?.promptText).toContain('## Review Rejection')
  expect(writerRuns[2]?.promptText).toContain(
    'preserve the clarified target and revise the implementation',
  )
  expect(writerRuns[2]?.promptText).toContain('## Prior Output')
  expect(writerRuns[2]?.promptText).toContain('mixed-document-v1 target=staging')
  expect(writerRuns[2]?.promptText).toContain(
    'resolved context preserved in Prior Output or the resumed session',
  )
  expect(outputValue(revised, writerRuns[2]!.id, 'answer')).toBe('mixed-document-v2 target=staging')

  const approveInner = await matrix.apiFetch(`/api/reviews/${secondReview.nodeRunId}/decision`, {
    method: 'POST',
    body: JSON.stringify({
      decision: 'approved',
      reviewIteration: secondReview.reviewIteration,
    }),
  })
  await expectHttp(approveInner, 200, 'approve revised mixed inner review')

  const postInner = await matrix.waitForTask(
    task.id,
    (row) => row.status === 'awaiting_review' || row.status === 'failed',
  )
  if (postInner.status === 'failed') {
    const failedRuns = await matrix.nodeRuns(task.id)
    throw new Error(
      `mixed workflow failed after inner approval: ${JSON.stringify({
        taskError: postInner.errorMessage,
        runs: failedRuns.runs.map((run) => ({
          nodeId: run.nodeId,
          status: run.status,
          retryIndex: run.retryIndex,
          shardKey: run.shardKey,
          errorMessage: run.errorMessage,
        })),
      })}`,
    )
  }
  const finalReview = await matrix.waitForReview(task.id)
  const beforeFinalApproval = await matrix.nodeRuns(task.id)
  const git = onlyRun(beforeFinalApproval, 'git_wrap')
  const changed = outputValue(beforeFinalApproval, git.id, 'git_diff')
  expect(changed).toContain('matrix-generated/mixed/release.md')
  expect(changed).toContain('matrix-generated/mixed/checks.md')

  const auditRuns = runsFor(beforeFinalApproval, 'mixed_auditor')
  expect(auditRuns).toHaveLength(2)
  expect(auditRuns.every((run) => run.parentNodeRunId !== null)).toBe(true)
  expect(
    auditRuns.every(
      (run) =>
        run.promptText?.includes('ship the reviewed release') === true &&
        run.promptText?.includes('<aw-input name="shard-key"') === true &&
        run.promptText?.includes(`\n${run.shardKey}\n</aw-input>`) === true,
    ),
  ).toBe(true)
  expect(onlyRun(beforeFinalApproval, 'mixed_summary').promptText).toContain(
    'aggregated-fanout-report',
  )

  const approveFinal = await matrix.apiFetch(`/api/reviews/${finalReview.nodeRunId}/decision`, {
    method: 'POST',
    body: JSON.stringify({
      decision: 'approved',
      reviewIteration: finalReview.reviewIteration,
    }),
  })
  await expectHttp(approveFinal, 200, 'approve mixed final review')

  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')
  const data = await matrix.nodeRuns(task.id)
  const output = onlyRun(data, 'final_output')
  expect(outputValue(data, output.id, 'approved_summary')).toBe('mixed-release-summary')
  expect(outputValue(data, output.id, 'changed_files')).toContain(
    'matrix-generated/mixed/release.md',
  )
})

test('wrapper-loop review: awaiting_review bubbles, approval resumes the same wrapper, port-not-empty exits', async () => {
  const task = await matrix.launchOk('wrapper-loop-review.yaml', { topic: 'reviewed design' })
  const parked = await matrix.waitForTask(task.id, (row) => row.status === 'awaiting_review')
  expect(parked.status).toBe('awaiting_review')

  const pending = await matrix.waitForReview(task.id)

  const approve = await matrix.apiFetch(`/api/reviews/${pending.nodeRunId}/decision`, {
    method: 'POST',
    body: JSON.stringify({
      decision: 'approved',
      reviewIteration: pending.reviewIteration,
    }),
  })
  await expectHttp(approve, 200, 'approve wrapper review')

  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')
  const data = await matrix.nodeRuns(task.id)
  const loop = onlyRun(data, 'loop_wrap')
  expect(loop.status).toBe('done')
  expect(outputValue(data, loop.id, 'final_doc')).toContain('review-ready-document')
})

test('wrapper-loop review: rejection injects reason and prior output into the rerun, then a second approval exits', async () => {
  const task = await matrix.launchOk('wrapper-loop-review.yaml', { topic: 'reviewed revision' })
  await matrix.waitForTask(task.id, (row) => row.status === 'awaiting_review')
  const firstReview = await matrix.waitForReview(task.id)

  const reject = await matrix.apiFetch(`/api/reviews/${firstReview.nodeRunId}/decision`, {
    method: 'POST',
    body: JSON.stringify({
      decision: 'rejected',
      rejectReason: 'replace the first draft with the revised matrix',
      reviewIteration: firstReview.reviewIteration,
    }),
  })
  await expectHttp(reject, 200, 'reject first wrapper review')

  const secondReview = await matrix.waitForReview(task.id, firstReview.reviewIteration + 1)
  const mid = await matrix.nodeRuns(task.id)
  const writerRuns = runsFor(mid, 'writer').sort((a, b) => a.retryIndex - b.retryIndex)
  expect(writerRuns).toHaveLength(2)
  const rerun = writerRuns[1]!
  expect(rerun.promptText).toContain('## Review Rejection')
  expect(rerun.promptText).toContain('replace the first draft with the revised matrix')
  expect(rerun.promptText).toContain('## Prior Output')
  expect(rerun.promptText).toContain('review-ready-document-v1')
  expect(outputValue(mid, rerun.id, 'answer')).toBe('review-ready-document-v2')

  const approve = await matrix.apiFetch(`/api/reviews/${secondReview.nodeRunId}/decision`, {
    method: 'POST',
    body: JSON.stringify({
      decision: 'approved',
      reviewIteration: secondReview.reviewIteration,
    }),
  })
  await expectHttp(approve, 200, 'approve revised wrapper review')

  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')
  const data = await matrix.nodeRuns(task.id)
  const loop = onlyRun(data, 'loop_wrap')
  expect(outputValue(data, loop.id, 'final_doc')).toContain('review-ready-document-v2')
})

test('clarify: agent asks, the user stops ask-back, and the rerun publishes output', async () => {
  const task = await matrix.launchOk('clarify-self-roundtrip.yaml', { topic: 'delivery policy' })
  const parked = await matrix.waitForTask(
    task.id,
    (row) => row.status === 'awaiting_human' || row.status === 'failed',
  )
  expect(parked.status).toBe('awaiting_human')

  const round = await matrix.waitForClarify(task.id, 'self')
  expect(round.askingNodeId).toBe('self_clarifier')
  expect(round.questionCount).toBe(1)
  await matrix.answerClarify(round, 'q-self')

  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')
  const data = await matrix.nodeRuns(task.id)
  const runs = runsFor(data, 'self_clarifier')
  expect(runs).toHaveLength(2)
  // Sealing the clarification settles the original asking row before the
  // follow-up row publishes the final output.
  expect(runs.map((run) => run.status)).toEqual(['done', 'done'])
  expect(runs[1]?.promptText).toContain('## Clarify Q&A')
  expect(outputValue(data, runs[1]!.id, 'answer')).toBe('self-clarify-complete')
})

test('clarify-cross-agent: only the asker reruns with Q&A and the upstream designer stays stable', async () => {
  const task = await matrix.launchOk('clarify-cross-agent-roundtrip.yaml', {
    topic: 'cache consistency',
  })
  const parked = await matrix.waitForTask(
    task.id,
    (row) => row.status === 'awaiting_human' || row.status === 'failed',
  )
  expect(parked.status).toBe('awaiting_human')

  const round = await matrix.waitForClarify(task.id, 'cross')
  expect(round.askingNodeId).toBe('cross_questioner')
  expect(round.targetConsumerNodeId).toBe('cross_designer')
  expect(round.questionCount).toBe(1)
  await matrix.answerClarify(round, 'q-cross')

  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')
  const data = await matrix.nodeRuns(task.id)
  expect(runsFor(data, 'cross_designer')).toHaveLength(1)
  const questionerRuns = runsFor(data, 'cross_questioner')
  expect(questionerRuns).toHaveLength(2)
  expect(questionerRuns[1]?.promptText).toContain('## Clarify Q&A')
  expect(outputValue(data, questionerRuns[1]!.id, 'answer')).toBe('cross-clarify-complete')
})

test('runtime lifecycle: a fresh-session process retry fails once, then succeeds on the configured retry', async () => {
  const task = await matrix.launchOk('runtime-lifecycle.yaml', { mode: 'retry' })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const runs = runsFor(data, 'runtime_worker').sort((a, b) => a.retryIndex - b.retryIndex)
  expect(runs).toHaveLength(2)
  expect(runs.map((run) => run.retryIndex)).toEqual([0, 1])
  expect(runs.map((run) => run.status)).toEqual(['failed', 'done'])
  expect(outputValue(data, runs[1]!.id, 'result')).toBe('retry-recovered')
})

test('runtime lifecycle: a permanent process failure exhausts the configured retry budget', async () => {
  const task = await matrix.launchOk('runtime-lifecycle.yaml', { mode: 'fail' })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('failed')

  const data = await matrix.nodeRuns(task.id)
  const runs = runsFor(data, 'runtime_worker').sort((a, b) => a.retryIndex - b.retryIndex)
  expect(runs).toHaveLength(2)
  expect(runs.every((run) => run.status === 'failed')).toBe(true)
  expect(runs.every((run) => run.errorMessage?.includes('exited with code 13') === true)).toBe(true)
})

test('runtime lifecycle: the global per-node timeout is applied to every retry and ends in failure', async () => {
  const task = await matrix.launchOk('runtime-lifecycle.yaml', { mode: 'timeout' })
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('failed')

  const data = await matrix.nodeRuns(task.id)
  const runs = runsFor(data, 'runtime_worker').sort((a, b) => a.retryIndex - b.retryIndex)
  expect(runs).toHaveLength(2)
  expect(runs.every((run) => run.status === 'failed')).toBe(true)
  expect(
    runs.every((run) => run.errorMessage?.includes('node-timeout: exceeded 2000ms') === true),
  ).toBe(true)
})

test('runtime lifecycle: cancel interrupts a running subprocess and prevents output projection', async () => {
  const task = await matrix.launchOk('runtime-lifecycle.yaml', { mode: 'cancel' })
  const started = await matrix.waitForRuntimeWorkerStarted(task.id)
  expect(started.targetPid).toBeGreaterThan(0)

  const cancel = await matrix.apiFetch(`/api/tasks/${task.id}/cancel`, { method: 'POST' })
  await expectHttp(cancel, 200, 'cancel runtime workflow')
  const final = await matrix.waitForTask(task.id, (row) => row.status === 'canceled')
  expect(final.status).toBe('canceled')

  const data = await matrix.nodeRuns(task.id)
  const runs = runsFor(data, 'runtime_worker')
  expect(runs).toHaveLength(1)
  expect(runs[0]?.id).toBe(started.nodeRunId)
  expect(runs[0]?.status).toBe('canceled')
  expect(runsFor(data, 'final_output')).toEqual([])
})

// RFC-354 —— loop-in-loop, through the whole daemon.
test('loop-in-loop: every outer round opens a fresh inner generation, and the agent really runs four times', async () => {
  const task = await matrix.launchOk('wrapper-loop-nested.yaml')
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const outer = onlyRun(data, 'outer_loop')
  expect(outer.status).toBe('done')
  expect(outer.containerRunId).toBeNull()
  expect(outer.scopePath).toBe('')

  // One inner GENERATION per outer round, both hanging off the outer row.
  const inner = runsFor(data, 'inner_loop')
  expect(inner).toHaveLength(2)
  expect(inner.every((run) => run.status === 'done')).toBe(true)
  expect(inner.every((run) => run.containerRunId === outer.id)).toBe(true)
  expect(sorted(inner.map((run) => String(run.iteration)))).toEqual(['0', '1'])
  expect(sorted(inner.map((run) => run.scopePath))).toEqual(['outer_loop:0', 'outer_loop:1'])

  // outer 2 × inner 2 = 4 agent runs, two rounds inside EACH inner generation.
  const workers = runsFor(data, 'loop_worker')
  expect(workers).toHaveLength(4)
  expect(workers.every((run) => run.status === 'done')).toBe(true)
  for (const generation of inner) {
    const inGeneration = workers.filter((run) => run.containerRunId === generation.id)
    expect(sorted(inGeneration.map((run) => String(run.iteration)))).toEqual(['0', '1'])
  }
  expect(sorted(workers.map((run) => run.scopePath))).toEqual([
    'outer_loop:0/inner_loop:0',
    'outer_loop:0/inner_loop:1',
    'outer_loop:1/inner_loop:0',
    'outer_loop:1/inner_loop:1',
  ])
  expect(new Set(workers.map(frameKey)).size).toBe(4)

  for (const run of workers) {
    expect(run.promptText).toContain(`iteration=${run.iteration}`)
  }

  expect(outputValue(data, outer.id, 'final_status')).toBe('done')
  expect(outputValue(data, outer.id, 'outer_signal')).toBe('done')
})

// RFC-354 —— depth 3 (`loop ⊃ git ⊃ loop ⊃ agent`), authored directly in the v6 edge model.
test('depth-3 nesting: each outer round opens its own git generation, inner generation and change set', async () => {
  const task = await matrix.launchOk('wrapper-nested-depth3.yaml')
  const final = await matrix.waitForTerminal(task.id)
  expect(final.status).toBe('done')

  const data = await matrix.nodeRuns(task.id)
  const outer = onlyRun(data, 'd3_outer')
  expect(outer.containerRunId).toBeNull()

  const gits = runsFor(data, 'd3_git')
  expect(gits).toHaveLength(2)
  expect(gits.every((run) => run.status === 'done')).toBe(true)
  expect(gits.every((run) => run.containerRunId === outer.id)).toBe(true)
  expect(sorted(gits.map((run) => run.scopePath))).toEqual(['d3_outer:0', 'd3_outer:1'])

  const inners = runsFor(data, 'd3_inner')
  expect(inners).toHaveLength(2)
  expect(sorted(inners.map((run) => run.containerRunId))).toEqual(sorted(gits.map((run) => run.id)))

  const workers = runsFor(data, 'd3_worker')
  expect(workers).toHaveLength(4)
  expect(workers.every((run) => run.status === 'done')).toBe(true)
  expect(sorted(workers.map((run) => run.scopePath))).toEqual([
    'd3_outer:0/d3_git:0/d3_inner:0',
    'd3_outer:0/d3_git:0/d3_inner:1',
    'd3_outer:1/d3_git:1/d3_inner:0',
    'd3_outer:1/d3_git:1/d3_inner:1',
  ])
  expect(new Set(workers.map(frameKey)).size).toBe(4)

  const round0 = gits.find((run) => run.iteration === 0)!
  const round1 = gits.find((run) => run.iteration === 1)!
  expect(pathsOf(data, round0.id, 'git_diff')).toEqual([
    'matrix-generated/depth3/call-1.txt',
    'matrix-generated/depth3/call-2.txt',
  ])
  expect(pathsOf(data, round1.id, 'git_diff')).toEqual([
    'matrix-generated/depth3/call-3.txt',
    'matrix-generated/depth3/call-4.txt',
  ])

  expect(pathsOf(data, outer.id, 'last_round_changed')).toEqual([
    'matrix-generated/depth3/call-3.txt',
    'matrix-generated/depth3/call-4.txt',
  ])
})
