// RFC-737 (D12, design §5): the one rule for the run of a node the task page shows when nobody picked one. Until then
// four places took the run whose clock says it started last: with several shards at work the canvas could call a node done
// because the shard that started last had finished, and with equal or turned-back clocks the page disagreed with the
// server. Each row of the design's table is one test here; the page itself is covered in task-detail-route-selection.
import type { NodeRun } from '@agent-workflow/shared'
import { describe, expect, test } from 'vitest'
import { shownNodeRun, shownNodeRunByNode } from '@/lib/shown-node-run'
import { nextTabForFailedJump } from '@/lib/task-detail-tabs'
import { deriveCanvasNodeStatuses } from '@/routes/tasks.detail'

/** Runs of node `n` in the order they were created; the second value is the clock at their start (null: not started). */
function runsOf(
  ...rows: readonly (readonly [NodeRun['status'], number | null, Partial<NodeRun>?])[]
): NodeRun[] {
  return rows.map(
    ([status, startedAt, more], index) =>
      ({ id: `run-${index}`, seq: index, nodeId: 'n', status, startedAt, ...more }) as NodeRun,
  )
}

const shownId = (runs: readonly NodeRun[]) => shownNodeRun(runs)?.id

describe('the run of a node the task page shows', () => {
  test('of several shards at work it is the one created last, whichever started last', () => {
    expect(shownId(runsOf(['running', 30], ['running', 10], ['running', 20]))).toBe('run-2')
    expect(shownId(runsOf(['running', 30], ['running', 10], ['pending', 5]))).toBe('run-1')
  })

  test('a shard at work comes before one that started later and has finished', () => {
    expect(shownId(runsOf(['running', 10], ['done', 20]))).toBe('run-0')
    expect(shownId(runsOf(['running', 10], ['failed', 20], ['done', 30]))).toBe('run-0')
  })

  test('a shard that goes on after an interruption is shown while it works', () => {
    expect(shownId(runsOf(['running', 90], ['interrupted', 20], ['done', 30]))).toBe('run-0')
  })

  test('a retry that waits for its turn already replaces the attempt before it', () => {
    expect(shownId(runsOf(['failed', 10], ['pending', 20]))).toBe('run-1')
  })

  test('the rerun a person asked for is shown once it starts, not before', () => {
    const [reviewed, rerun] = runsOf(['done', 10], ['pending', null]) as [NodeRun, NodeRun]
    expect(shownId([reviewed, rerun])).toBe('run-0')
    expect(shownId([reviewed, { ...rerun, status: 'running', startedAt: 50 }])).toBe('run-1')
  })

  test('with equal or turned-back clocks the order of creation decides', () => {
    expect(shownId(runsOf(['failed', 10], ['done', 10]))).toBe('run-1')
    expect(shownId([...runsOf(['failed', 10], ['done', 10])].reverse())).toBe('run-1')
    expect(shownId(runsOf(['failed', 500], ['done', 10]))).toBe('run-1')
  })

  test('without any started run it is the one created last; without a run there is none', () => {
    expect(shownId(runsOf(['canceled', null], ['pending', null]))).toBe('run-1')
    expect(shownId([])).toBeUndefined()
  })

  test('a run that waits for a person is not at work', () => {
    expect(shownId(runsOf(['running', 10], ['awaiting_human', 20]))).toBe('run-0')
    expect(shownId(runsOf(['done', 10], ['awaiting_review', 20]))).toBe('run-1')
  })
})

describe('everybody on the page takes that run', () => {
  const [mine, other] = [
    runsOf(['running', 10], ['done', 20]),
    runsOf(['failed', 500, { nodeId: 'm', id: 'm-0' }], ['done', 10, { nodeId: 'm', id: 'm-1' }]),
  ]

  test('each node has its own, whatever the order of the list', () => {
    for (const runs of [[...mine, ...other], [...other, ...mine].reverse()]) {
      const shown = shownNodeRunByNode(runs)
      expect([...shown].map(([nodeId, run]) => [nodeId, run.id]).sort()).toEqual([
        ['m', 'm-1'],
        ['n', 'run-0'],
      ])
    }
  })

  test('the canvas has its colour, and the jump to the failed node opens it', () => {
    expect(deriveCanvasNodeStatuses([...mine, ...other])).toEqual({ n: 'running', m: 'done' })
    expect(nextTabForFailedJump([...mine, ...other], 'n').runId).toBe('run-0')
    expect(nextTabForFailedJump([...mine, ...other], 'm').runId).toBe('m-1')
  })
})
