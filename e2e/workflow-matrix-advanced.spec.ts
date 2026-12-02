// End-to-end workflow catalog (advanced nested wrappers, human review/clarify
// interactions, runtime lifecycle, and depth-3 nesting). Companion to
// `workflow-matrix.spec.ts` so Playwright schedules both halves in parallel.
//
// RFC-634: independent pure-API workflows execute in 4-way concurrent waves inside `beforeAll`
// (wave 1: 7 wrapper/human scenarios; wave 2: 4 runtime-lifecycle scenarios isolated from heavy
// git/fanout tasks so the 2s per-node timeout stays jitter-free), preserving every `test(...)`
// title, ledger anchor, and assertion.

import { expect, test } from '@playwright/test'

import {
  createWorkflowMatrixHarness,
  expectHttp,
  frameKey,
  onlyRun,
  outputValue,
  pathsOf,
  runWithConcurrency,
  runsFor,
  sorted,
  type CatalogFile,
  type ClarifySummaryRow,
  type NodeRunsResponse,
  type ReviewSummaryRow,
  type TaskRow,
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

type Settled<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown }

const results = new Map<string, Settled<unknown>>()

function getResult<T>(key: string): T {
  const entry = results.get(key)
  if (!entry) throw new Error(`missing prefetched workflow-matrix-advanced result: ${key}`)
  if (!entry.ok) throw entry.error
  return entry.value as T
}

interface MixedOutcome {
  taskId: string
  humanPark: TaskRow
  clarification: ClarifySummaryRow
  firstReview: ReviewSummaryRow
  afterReject: TaskRow
  afterRejectRuns: NodeRunsResponse
  beforeFinalApproval: NodeRunsResponse
  final: TaskRow
  data: NodeRunsResponse
}

interface LoopReviewApproveOutcome {
  parked: TaskRow
  final: TaskRow
  data: NodeRunsResponse
}

interface LoopReviewRejectOutcome {
  mid: NodeRunsResponse
  final: TaskRow
  data: NodeRunsResponse
}

interface ClarifyOutcome {
  parked: TaskRow
  round: ClarifySummaryRow
  final: TaskRow
  data: NodeRunsResponse
}

interface SimpleOutcome {
  final: TaskRow
  data: NodeRunsResponse
}

interface CancelOutcome {
  started: { nodeRunId: string; targetPid: number }
  final: TaskRow
  data: NodeRunsResponse
}

test.setTimeout(180_000)

test.beforeAll(async () => {
  test.setTimeout(300_000)
  await matrix.setup()

  const runWave = async (jobs: Array<readonly [string, () => Promise<unknown>]>) => {
    await runWithConcurrency(
      process.platform === 'win32' ? 2 : 4,
      jobs.map(([key, fn]) => async () => {
        try {
          results.set(key, { ok: true, value: await fn() })
        } catch (error) {
          results.set(key, { ok: false, error })
        }
      }),
    )
  }

  // Wave 1: 7 wrapper / human-gate / deep-nesting scenarios, 4-way concurrent.
  await runWave([
    [
      'mixed',
      async (): Promise<MixedOutcome> => {
        const task = await matrix.launchOk('mixed-wrapper-human-roundtrip.yaml', {
          goal: 'ship the reviewed release',
        })
        const humanPark = await matrix.waitForTask(
          task.id,
          (row) => row.status === 'awaiting_human' || row.status === 'failed',
        )
        if (humanPark.status !== 'awaiting_human') {
          throw new Error(`mixed task parked as ${humanPark.status}: ${humanPark.errorMessage}`)
        }
        const clarification = await matrix.waitForClarify(task.id, 'self')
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
        if (afterReject.status !== 'awaiting_review') {
          throw new Error(
            `mixed workflow afterReject=${afterReject.status}: ${JSON.stringify({
              taskError: afterReject.errorMessage,
              runs: afterRejectRuns.runs,
            })}`,
          )
        }
        const secondReview = await matrix.waitForReview(task.id, firstReview.reviewIteration + 1)
        const approveInner = await matrix.apiFetch(
          `/api/reviews/${secondReview.nodeRunId}/decision`,
          {
            method: 'POST',
            body: JSON.stringify({
              decision: 'approved',
              reviewIteration: secondReview.reviewIteration,
            }),
          },
        )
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
        const approveFinal = await matrix.apiFetch(
          `/api/reviews/${finalReview.nodeRunId}/decision`,
          {
            method: 'POST',
            body: JSON.stringify({
              decision: 'approved',
              reviewIteration: finalReview.reviewIteration,
            }),
          },
        )
        await expectHttp(approveFinal, 200, 'approve mixed final review')

        const final = await matrix.waitForTerminal(task.id)
        const data = await matrix.nodeRuns(task.id)
        return {
          taskId: task.id,
          humanPark,
          clarification,
          firstReview,
          afterReject,
          afterRejectRuns,
          beforeFinalApproval,
          final,
          data,
        }
      },
    ],
    [
      'loop-review-approve',
      async (): Promise<LoopReviewApproveOutcome> => {
        const task = await matrix.launchOk('wrapper-loop-review.yaml', { topic: 'reviewed design' })
        const parked = await matrix.waitForTask(task.id, (row) => row.status === 'awaiting_review')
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
        const data = await matrix.nodeRuns(task.id)
        return { parked, final, data }
      },
    ],
    [
      'loop-review-reject',
      async (): Promise<LoopReviewRejectOutcome> => {
        const task = await matrix.launchOk('wrapper-loop-review.yaml', {
          topic: 'reviewed revision',
        })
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
        const approve = await matrix.apiFetch(`/api/reviews/${secondReview.nodeRunId}/decision`, {
          method: 'POST',
          body: JSON.stringify({
            decision: 'approved',
            reviewIteration: secondReview.reviewIteration,
          }),
        })
        await expectHttp(approve, 200, 'approve revised wrapper review')
        const final = await matrix.waitForTerminal(task.id)
        const data = await matrix.nodeRuns(task.id)
        return { mid, final, data }
      },
    ],
    [
      'clarify-self',
      async (): Promise<ClarifyOutcome> => {
        const task = await matrix.launchOk('clarify-self-roundtrip.yaml', {
          topic: 'delivery policy',
        })
        const parked = await matrix.waitForTask(
          task.id,
          (row) => row.status === 'awaiting_human' || row.status === 'failed',
        )
        const round = await matrix.waitForClarify(task.id, 'self')
        await matrix.answerClarify(round, 'q-self')
        const final = await matrix.waitForTerminal(task.id)
        const data = await matrix.nodeRuns(task.id)
        return { parked, round, final, data }
      },
    ],
    [
      'clarify-cross',
      async (): Promise<ClarifyOutcome> => {
        const task = await matrix.launchOk('clarify-cross-agent-roundtrip.yaml', {
          topic: 'cache consistency',
        })
        const parked = await matrix.waitForTask(
          task.id,
          (row) => row.status === 'awaiting_human' || row.status === 'failed',
        )
        const round = await matrix.waitForClarify(task.id, 'cross')
        await matrix.answerClarify(round, 'q-cross')
        const final = await matrix.waitForTerminal(task.id)
        const data = await matrix.nodeRuns(task.id)
        return { parked, round, final, data }
      },
    ],
    [
      'loop-in-loop',
      async (): Promise<SimpleOutcome> => {
        const task = await matrix.launchOk('wrapper-loop-nested.yaml')
        const final = await matrix.waitForTerminal(task.id, 90_000)
        const data = await matrix.nodeRuns(task.id)
        return { final, data }
      },
    ],
    [
      'depth3',
      async (): Promise<SimpleOutcome> => {
        const task = await matrix.launchOk('wrapper-nested-depth3.yaml')
        const final = await matrix.waitForTerminal(task.id, 90_000)
        const data = await matrix.nodeRuns(task.id)
        return { final, data }
      },
    ],
  ])

  // Wave 2: 4 runtime-lifecycle scenarios in parallel without heavy git/fanout contention.
  await runWave([
    [
      'runtime-retry',
      async (): Promise<SimpleOutcome> => {
        const task = await matrix.launchOk('runtime-lifecycle.yaml', { mode: 'retry' })
        const final = await matrix.waitForTerminal(task.id)
        const data = await matrix.nodeRuns(task.id)
        return { final, data }
      },
    ],
    [
      'runtime-fail',
      async (): Promise<SimpleOutcome> => {
        const task = await matrix.launchOk('runtime-lifecycle.yaml', { mode: 'fail' })
        const final = await matrix.waitForTerminal(task.id)
        const data = await matrix.nodeRuns(task.id)
        return { final, data }
      },
    ],
    [
      'runtime-timeout',
      async (): Promise<SimpleOutcome> => {
        const task = await matrix.launchOk('runtime-lifecycle.yaml', { mode: 'timeout' })
        const final = await matrix.waitForTerminal(task.id)
        const data = await matrix.nodeRuns(task.id)
        return { final, data }
      },
    ],
    [
      'runtime-cancel',
      async (): Promise<CancelOutcome> => {
        const task = await matrix.launchOk('runtime-lifecycle.yaml', { mode: 'cancel' })
        const started = await matrix.waitForRuntimeWorkerStarted(task.id)
        const cancel = await matrix.apiFetch(`/api/tasks/${task.id}/cancel`, { method: 'POST' })
        await expectHttp(cancel, 200, 'cancel runtime workflow')
        const final = await matrix.waitForTask(task.id, (row) => row.status === 'canceled')
        const data = await matrix.nodeRuns(task.id)
        return { started, final, data }
      },
    ],
  ])
})

test.afterAll(() => matrix.teardown())

test('mixed wrappers + humans: clarified decision survives review rejection before fanout and final approval', async () => {
  const {
    humanPark,
    clarification,
    firstReview,
    afterReject,
    afterRejectRuns,
    beforeFinalApproval,
    final,
    data,
  } = getResult<MixedOutcome>('mixed')

  expect(humanPark.status).toBe('awaiting_human')
  expect(clarification.askingNodeId).toBe('mixed_writer')
  expect(afterReject.status).toBe('awaiting_review')
  expect(afterRejectRuns.runs.find((run) => run.id === firstReview.nodeRunId)?.nodeId).toBe(
    'draft_review',
  )
  const writerRuns = runsFor(afterRejectRuns, 'mixed_writer').sort((a, b) =>
    a.id.localeCompare(b.id),
  )
  expect(writerRuns).toHaveLength(3)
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
  expect(outputValue(afterRejectRuns, writerRuns[2]!.id, 'answer')).toBe(
    'mixed-document-v2 target=staging',
  )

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

  expect(final.status).toBe('done')
  const output = onlyRun(data, 'final_output')
  expect(outputValue(data, output.id, 'approved_summary')).toBe('mixed-release-summary')
  expect(outputValue(data, output.id, 'changed_files')).toContain(
    'matrix-generated/mixed/release.md',
  )
})

test('wrapper-loop review: awaiting_review bubbles, approval resumes the same wrapper, port-not-empty exits', async () => {
  const { parked, final, data } = getResult<LoopReviewApproveOutcome>('loop-review-approve')
  expect(parked.status).toBe('awaiting_review')
  expect(final.status).toBe('done')
  const loop = onlyRun(data, 'loop_wrap')
  expect(loop.status).toBe('done')
  expect(outputValue(data, loop.id, 'final_doc')).toContain('review-ready-document')
})

test('wrapper-loop review: rejection injects reason and prior output into the rerun, then a second approval exits', async () => {
  const { mid, final, data } = getResult<LoopReviewRejectOutcome>('loop-review-reject')
  const writerRuns = runsFor(mid, 'writer').sort((a, b) => a.retryIndex - b.retryIndex)
  expect(writerRuns).toHaveLength(2)
  const rerun = writerRuns[1]!
  expect(rerun.promptText).toContain('## Review Rejection')
  expect(rerun.promptText).toContain('replace the first draft with the revised matrix')
  expect(rerun.promptText).toContain('## Prior Output')
  expect(rerun.promptText).toContain('review-ready-document-v1')
  expect(outputValue(mid, rerun.id, 'answer')).toBe('review-ready-document-v2')

  expect(final.status).toBe('done')
  const loop = onlyRun(data, 'loop_wrap')
  expect(outputValue(data, loop.id, 'final_doc')).toContain('review-ready-document-v2')
})

test('clarify: agent asks, the user stops ask-back, and the rerun publishes output', async () => {
  const { parked, round, final, data } = getResult<ClarifyOutcome>('clarify-self')
  expect(parked.status).toBe('awaiting_human')
  expect(round.askingNodeId).toBe('self_clarifier')
  expect(round.questionCount).toBe(1)
  expect(final.status).toBe('done')
  const runs = runsFor(data, 'self_clarifier')
  expect(runs).toHaveLength(2)
  expect(runs.map((run) => run.status)).toEqual(['done', 'done'])
  expect(runs[1]?.promptText).toContain('## Clarify Q&A')
  expect(outputValue(data, runs[1]!.id, 'answer')).toBe('self-clarify-complete')
})

test('clarify-cross-agent: only the asker reruns with Q&A and the upstream designer stays stable', async () => {
  const { parked, round, final, data } = getResult<ClarifyOutcome>('clarify-cross')
  expect(parked.status).toBe('awaiting_human')
  expect(round.askingNodeId).toBe('cross_questioner')
  expect(round.targetConsumerNodeId).toBe('cross_designer')
  expect(round.questionCount).toBe(1)
  expect(final.status).toBe('done')
  expect(runsFor(data, 'cross_designer')).toHaveLength(1)
  const questionerRuns = runsFor(data, 'cross_questioner')
  expect(questionerRuns).toHaveLength(2)
  expect(questionerRuns[1]?.promptText).toContain('## Clarify Q&A')
  expect(outputValue(data, questionerRuns[1]!.id, 'answer')).toBe('cross-clarify-complete')
})

test('runtime lifecycle: a fresh-session process retry fails once, then succeeds on the configured retry', async () => {
  const { final, data } = getResult<SimpleOutcome>('runtime-retry')
  expect(final.status).toBe('done')
  const runs = runsFor(data, 'runtime_worker').sort((a, b) => a.retryIndex - b.retryIndex)
  expect(runs).toHaveLength(2)
  expect(runs.map((run) => run.retryIndex)).toEqual([0, 1])
  expect(runs.map((run) => run.status)).toEqual(['failed', 'done'])
  expect(outputValue(data, runs[1]!.id, 'result')).toBe('retry-recovered')
})

test('runtime lifecycle: a permanent process failure exhausts the configured retry budget', async () => {
  const { final, data } = getResult<SimpleOutcome>('runtime-fail')
  expect(final.status).toBe('failed')
  const runs = runsFor(data, 'runtime_worker').sort((a, b) => a.retryIndex - b.retryIndex)
  expect(runs).toHaveLength(2)
  expect(runs.every((run) => run.status === 'failed')).toBe(true)
  expect(runs.every((run) => run.errorMessage?.includes('exited with code 13') === true)).toBe(true)
})

test('runtime lifecycle: the global per-node timeout is applied to every retry and ends in failure', async () => {
  const { final, data } = getResult<SimpleOutcome>('runtime-timeout')
  expect(final.status).toBe('failed')
  const runs = runsFor(data, 'runtime_worker').sort((a, b) => a.retryIndex - b.retryIndex)
  expect(runs).toHaveLength(2)
  expect(runs.every((run) => run.status === 'failed')).toBe(true)
  expect(
    runs.every((run) => run.errorMessage?.includes('node-timeout: exceeded 2000ms') === true),
  ).toBe(true)
})

test('runtime lifecycle: cancel interrupts a running subprocess and prevents output projection', async () => {
  const { started, final, data } = getResult<CancelOutcome>('runtime-cancel')
  expect(started.targetPid).toBeGreaterThan(0)
  expect(final.status).toBe('canceled')
  const runs = runsFor(data, 'runtime_worker')
  expect(runs).toHaveLength(1)
  expect(runs[0]?.id).toBe(started.nodeRunId)
  expect(runs[0]?.status).toBe('canceled')
  expect(runsFor(data, 'final_output')).toEqual([])
})

test('loop-in-loop: every outer round opens a fresh inner generation, and the agent really runs four times', async () => {
  const { final, data } = getResult<SimpleOutcome>('loop-in-loop')
  expect(final.status).toBe('done')

  const outer = onlyRun(data, 'outer_loop')
  expect(outer.status).toBe('done')
  expect(outer.containerRunId).toBeNull()
  expect(outer.scopePath).toBe('')

  const inner = runsFor(data, 'inner_loop')
  expect(inner).toHaveLength(2)
  expect(inner.every((run) => run.status === 'done')).toBe(true)
  expect(inner.every((run) => run.containerRunId === outer.id)).toBe(true)
  expect(sorted(inner.map((run) => String(run.iteration)))).toEqual(['0', '1'])
  expect(sorted(inner.map((run) => run.scopePath))).toEqual(['outer_loop:0', 'outer_loop:1'])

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

test('depth-3 nesting: each outer round opens its own git generation, inner generation and change set', async () => {
  const { final, data } = getResult<SimpleOutcome>('depth3')
  expect(final.status).toBe('done')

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
