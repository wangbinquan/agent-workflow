// RFC-751 — a wrapper that has finished goes on when a node in it is to run again. The rules behind that, without a
// database: which run has the body of a wrapper and in which round it is, what in it is unfinished, whether it still fits
// the workflow, and with which run the wrapper is opened. finished-wrapper-goes-on.test.ts and the files beside it play the
// same with real agents.
//
// Each case names what goes wrong without its rule. Taken wrongly, a wrapper does over what it had done, goes on in a body
// that no longer fits the workflow, fails at once every time that the task goes on, or never hears what it was asked.
import { describe, expect, test } from 'bun:test'
import type { NodeRunStatus, WorkflowDefinition } from '@agent-workflow/shared'

import { needsNodeFolders } from '@/modules/task-execution/domain/nodeFolders'
import { runsByPlace } from '@/modules/task-execution/domain/runsByPlace'
import {
  bodyFrameOf,
  firstRound,
  fitsItsBody,
  hasDeadEnd,
  hasWrapperToTakeUp,
  isOpenWrapperRun,
  isTakenUpAfterFailure,
  isWhereItsNodeRunsNow,
  loopRoundLimit,
  unfinishedBodyRun,
  wrapperStructure,
} from '@/modules/task-execution/domain/wrapperBody'
import { wrapperOpening } from '@/modules/task-execution/domain/wrapperOpening'

import { addProgress, graph, runs } from './helpers/wrapperRuns'

const TOP = { containerRunId: null, iteration: 0 } as const
const idsOf = (rows: readonly { readonly id: string }[]) => rows.map(({ id }) => id).sort()

describe('where the runs are', () => {
  test('the runs of one place are in the order they were made, whatever the order of the rows', () => {
    const rows = runs('box:failed', 'a:done@box', 'box:running', 'a:failed@box', 'a:pending@box')
    const found = runsByPlace([...rows].reverse())
    const here = { nodeId: 'a', containerRunId: 'r2', iteration: 0 }
    expect(found.at(here).map(({ id }) => id)).toEqual(['r3', 'r4'])
    expect(found.newestAt(here)?.id).toBe('r4')
    expect(found.newestAt({ ...here, iteration: 1 })).toBeUndefined()
  })

  test('the rounds of a node come in the order of their numbers', () => {
    const rows = runs('loop:running', 'a:done@loop#10', 'a:done@loop#2', 'a:done@loop#2')
    const rounds = runsByPlace(rows).placesIn('r0', 'a')
    expect(rounds.map(({ iteration }) => iteration)).toEqual([2, 10])
  })

  test('a body holds all that hangs off its run, however deep, and the parts of a fan-out too, which have no place', () => {
    const found = runsByPlace(
      runs('loop:running', 'fan:done@loop#1', 'part:done@fan', 'a:done@loop#2', 'b:done'),
    )
    expect(idsOf(found.within('r0'))).toEqual(['r1', 'r2', 'r3'])
    expect(idsOf(found.within('r0', 1))).toEqual(['r1', 'r2'])
    expect(found.placesIn('r1', 'part')).toEqual([])
  })
})

describe('the body of a wrapper run', () => {
  test('one that goes on has the body of the first run and its last round; one that starts anew has its own', () => {
    const rows = runs(
      'loop:failed',
      'a:failed@loop#1',
      'loop:done',
      'a:done@loop#2',
      'loop:done goes-on',
      'a:done@loop#3',
      // Killed before it has written down where it is.
      'loop:interrupted goes-on',
    )
    const found = runsByPlace(rows)
    const loops = rows.filter(({ nodeId }) => nodeId === 'loop')
    expect(loops.map((run) => bodyFrameOf(run, found, 'wrapper-loop'))).toEqual([
      { containerRunId: 'r0', iteration: 1 },
      { containerRunId: 'r2', iteration: 2 },
      { containerRunId: 'r2', iteration: 3 },
      { containerRunId: 'r2', iteration: 3 },
    ])
    expect(loops.map((run) => firstRound(run, found, 'wrapper-loop'))).toEqual([0, 0, 2, 3])
  })

  test('the runs in it are where the scheduler looks only in the last round of the last body', () => {
    const rows = runs(
      'git:failed',
      'loop:failed@git',
      'a:failed@loop',
      'git:awaiting_human',
      'loop:done@git',
      'a:done@loop#1',
      'a:done@loop#2',
      'loop:awaiting_human@git goes-on',
    )
    const definition = graph({ git: ['loop'], loop: ['a'] })
    const found = runsByPlace(rows)
    const looksAt = rows.filter((run) => isWhereItsNodeRunsNow(run, found, definition))
    expect(idsOf(looksAt)).toEqual(['r0', 'r3', 'r4', 'r6', 'r7'])
  })

  test.each([
    ['the first run', false, 0, 3],
    ['one that goes on from the second round', false, 1, 4],
    ['one that goes on from the last round', false, 2, 5],
    ['the first run, which may end with its rounds used up', true, 0, 3],
    ['such a one that goes on has only the rounds that were left', true, 1, 3],
    ['and with none left it still ends the round that it is in', true, 2, 3],
    ['also after it has gone past them once', true, 3, 4],
  ])('of three rounds, %s', (_, continueOnMaxIterations, first, limit) => {
    expect(loopRoundLimit({ maxIterations: 3, continueOnMaxIterations }, first)).toBe(limit)
  })
})

describe('the run that a finished wrapper still has to end', () => {
  const definition = graph(
    { git: ['a', 'b', 'gitIn'], gitIn: ['c'], loop: ['d', 'e'], fan: ['part'] },
    ...['a>b', 'd>e'],
  )
  const DONE = ['a:done@git', 'b:done@git', 'gitIn:done@git', 'c:done@gitIn']

  test.each<[string, string[], string | null]>([
    ['none when everything in it is done', ['git:done', ...DONE], null],
    ['nor when a branch in it was not taken', ['git:done', 'a:done@git', 'b:skipped@git'], null],
    ...(['pending', 'failed', 'interrupted', 'canceled', 'awaiting_human'] as const).map(
      (status): [string, string[], string] => [
        `one that is ${status}`,
        ['git:done', ...DONE, `b:${status}@git`],
        'r5',
      ],
    ),
    [
      'the first in the order of the nodes when there are two',
      ['git:done', ...DONE, 'b:pending@git', 'a:pending@git'],
      'r6',
    ],
    ['one in a wrapper within it', ['git:done', ...DONE, 'c:pending@gitIn'], 'r5'],
    [
      'also when that wrapper has gone on once already',
      ['git:done', ...DONE, 'gitIn:done@git goes-on', 'c:pending@gitIn'],
      'r6',
    ],
    ['not in a wrapper that was not taken', ['git:done', 'gitIn:skipped@git'], null],
    [
      'one that was put into a new wrapper within it later: that wrapper has never run',
      ['git:done', 'a:done@git', 'b:done@git', 'c:done@git', 'c:pending@git'],
      'r4',
    ],
    ['not a node without a run, as a sync adds one', ['git:done', 'a:done@git'], null],
    [
      'only in the round that a loop has stopped in',
      ['loop:done', 'd:done@loop#0', 'e:failed@loop#0', 'd:done@loop#1', 'e:done@loop#1'],
      null,
    ],
    [
      'and there it is',
      ['loop:done', 'd:done@loop#0', 'e:done@loop#0', 'd:done@loop#1', 'e:failed@loop#1'],
      'r4',
    ],
    ['never the part of a fan-out', ['fan:done', 'part:pending@fan'], null],
  ])('%s', (_, texts, expected) => {
    const rows = runs(...texts)
    expect(unfinishedBodyRun(rows[0]!, runsByPlace(rows), definition)?.id ?? null).toBe(expected)
  })
})

describe('a wrapper run that the wrapper takes up again', () => {
  const OPEN = [
    'pending',
    'running',
    'awaiting_human',
    'awaiting_review',
    'interrupted',
    'canceled',
  ]
  const statuses = [...OPEN, 'done', 'failed', 'skipped', 'exhausted'] as NodeRunStatus[]
  const taken = (text: (status: NodeRunStatus) => string) =>
    statuses.filter((status) => {
      const [run] = runs(text(status))
      return isOpenWrapperRun(run!) || isTakenUpAfterFailure(run!)
    })

  test('an open one, unless a review sends it back; and a failed one that went on or had stood aside', () => {
    expect(taken((status) => `git:${status} isolating`)).toEqual(OPEN as NodeRunStatus[])
    expect(taken((status) => `git:${status} sent-back`)).toEqual([])
    const [going, stoodAside] = runs('git:failed', 'git:failed goes-on', 'git:failed handed-over=1')
      .slice(1)
      .map(isTakenUpAfterFailure)
    expect([going, stoodAside]).toEqual([true, true])
  })

  // The hourly clean-up asks this for a task that has failed, and keeps the folders of its nodes then.
  test.each([
    [true, ['git:interrupted isolating']],
    [true, ['git:done merged', 'git:failed goes-on']],
    [true, ['git:done merged', 'loop:failed handed-over=0', 'fan:failed']],
    // It had begun to bring back what it has: some of that can be out already.
    [true, ['git:failed isolating stands-aside=0']],
    [false, ['git:failed isolating', 'loop:exhausted', 'fan:failed']],
    [false, ['git:failed merge-failed ends=0:a']],
    [false, ['git:failed handed-over=0', 'git:done merged']],
    [false, []],
  ])('%j for a failed task with %j', (expected, texts) => {
    expect(hasWrapperToTakeUp(runs(...texts))).toBe(expected)
  })

  // And whether any other node has done something that lies in its folder only: an agent that has asked, or one whose merge
  // waits for a person. An agent that has been answered and has not begun yet goes on in the folder of the run before.
  test.each([
    [true, ['git:interrupted isolating', 'a:done merged']],
    [true, ['a:done isolating']],
    [true, ['a:done isolating', 'a:pending answered', 'b:failed']],
    [true, ['a:done conflict-human', 'git:failed']],
    [true, ['a:done pending-merge']],
    [false, ['a:done isolating', 'a:failed isolating']],
    [false, ['a:done isolating', 'a:failed isolating answered']],
    [false, ['a:done isolating', 'a:pending answered', 'a:done answered merged']],
    [false, ['a:done isolating', 'a:pending retried']],
    [false, ['a:done merged', 'b:done merge-failed', 'c:done abandoned', 'd:awaiting_review']],
    [false, ['fan:failed', 'part:done@fan isolating']],
    // A member of a group has asked, and nobody can have that group go on.
    [false, ['__wg_member__:done isolating', '__wg_member__:pending answered']],
  ])('%j, the other nodes included, for %j', (expected, texts) => {
    const roleOf = (nodeId: string) =>
      nodeId.startsWith('__')
        ? 'synthetic'
        : /^(git|loop|fan)/.test(nodeId)
          ? 'container'
          : 'node-attempt'
    const rows = runs(...texts).map((run) => ({ ...run, role: roleOf(run.nodeId) }) as const)
    expect(needsNodeFolders(rows)).toBe(expected)
  })
})

test.each<[string, string[], boolean]>([
  ['a loop in it has used up its rounds', ['git:failed', 'loop:exhausted@git'], true],
  ['a change in it could not be merged', ['git:failed', 'a:done@git merge-failed'], true],
  [
    'the same in an open wrapper within it',
    ['git:failed', 'gitIn:interrupted@git', 'b:done@gitIn merge-failed'],
    true,
  ],
  [
    'not when that one starts anew by itself',
    ['git:failed', 'gitIn:failed@git', 'b:done@gitIn merge-failed'],
    false,
  ],
  [
    'not when it has run again since',
    ['git:failed', 'a:done@git merge-failed', 'a:done@git merged'],
    false,
  ],
  ['nor when a node has only failed: that one is repeated', ['git:failed', 'a:failed@git'], false],
])('nothing comes of going on with a body: %s', (_, texts, expected) => {
  const definition = graph({ git: ['a', 'loop', 'gitIn'], loop: ['c'], gitIn: ['b'] })
  const rows = runs(...texts)
  expect(hasDeadEnd(rows[0]!, runsByPlace(rows), definition)).toBe(expected)
})

describe('whether a body still fits its wrapper', () => {
  const wrappers = { loop: ['a', 'b', 'gitIn'], gitIn: ['c'] }
  const edges = ['plan>a', 'a>b', 'b>loop', 'loop>reader']
  const now = graph(wrappers, ...edges)
  const changed = (change: (loop: Record<string, unknown>, all: WorkflowDefinition) => void) => {
    const definition = structuredClone(now)
    const loop = definition.nodes.find(({ id }) => id === 'loop')
    change(loop as unknown as Record<string, unknown>, definition)
    return definition
  }
  const withEdge = (edge: string) => graph(wrappers, ...edges, edge)

  test.each<[string, WorkflowDefinition]>([
    ['a node more', graph({ ...wrappers, loop: ['a', 'b', 'gitIn', 'd'] }, ...edges)],
    ['a node less', graph({ ...wrappers, loop: ['a', 'b'] }, ...edges)],
    [
      'a node in a wrapper of its own now',
      graph({ ...wrappers, loop: ['gitNew', 'b', 'gitIn'], gitNew: ['a'] }, ...edges),
    ],
    ['another way to end', changed((loop) => (loop.exitCondition = { kind: 'port-empty' }))],
    ['more rounds', changed((loop) => (loop.maxIterations = 4))],
    ['going on without rounds left', changed((loop) => (loop.continueOnMaxIterations = true))],
    ['another output', changed((loop) => (loop.outputBindings = [{ name: 'out' }]))],
    ['an edge among its nodes', withEdge('b>gitIn')],
    ['an edge to the wrapper itself', withEdge('other>loop')],
    ['a parameter that a node takes from it', withEdge('loop>b')],
  ])('not with %s', (_, definition) => {
    expect(wrapperStructure(definition, 'loop')).not.toBe(wrapperStructure(now, 'loop'))
  })

  test.each<[string, WorkflowDefinition]>([
    [
      'when its nodes are told something else',
      changed((_loop, { nodes }) => {
        Object.assign(nodes.find(({ id }) => id === 'a')!, { promptTemplate: 'Be brief.' })
      }),
    ],
    [
      'when it is drawn in another way',
      changed((loop) => {
        Object.assign(loop, { title: 'Desk', position: { x: 1, y: 2 }, size: { width: 3 } })
      }),
    ],
    [
      'when its nodes are in another order',
      graph({ ...wrappers, loop: ['gitIn', 'b', 'a'] }, ...edges),
    ],
    [
      'when its edges have other ids, in another order',
      changed((_loop, all) => {
        all.edges = [...all.edges].reverse().map((edge, index) => ({ ...edge, id: `n${index}` }))
      }),
    ],
    ['when another node reads from it', withEdge('loop>second')],
    ['when a node in it reads something more from outside', withEdge('other>b')],
    ['when a wrapper in it has changed', graph({ ...wrappers, gitIn: ['c', 'd'] }, ...edges)],
    // The page writes the switch down as soon as somebody has touched it.
    [
      'when going on without rounds left was switched on and off again',
      changed((loop) => (loop.continueOnMaxIterations = false)),
    ],
  ])('%s', (_, definition) => {
    expect(wrapperStructure(definition, 'loop')).toBe(wrapperStructure(now, 'loop'))
  })

  const fits = (definition: WorkflowDefinition, structure: string | null, ...texts: string[]) => {
    const rows = runs(...texts)
    if (structure !== null) addProgress(rows[0]!, { structure })
    return fitsItsBody(rows[0]!, runsByPlace(rows), definition)
  }

  test('it is asked of what was written down when the body was made', () => {
    const more = graph({ ...wrappers, loop: ['a', 'b', 'gitIn', 'd'] }, ...edges)
    const body = ['loop:done', 'gitIn:done@loop#2']
    expect(fits(now, wrapperStructure(now, 'loop'), ...body)).toBe(true)
    expect(fits(more, wrapperStructure(now, 'loop'), ...body)).toBe(false)
    // A run from before the upgrade has written nothing down.
    expect(fits(more, null, ...body)).toBe(true)
  })

  test('without that, not when a wrapper is in it that has never run in this body, in the round it stopped in', () => {
    expect(fits(now, null, 'loop:done', 'a:done@loop')).toBe(false)
    expect(fits(now, null, 'loop:done', 'gitIn:done@loop#1', 'a:done@loop#2')).toBe(false)
    expect(fits(now, null, 'loop:done', 'gitIn:skipped@loop#2')).toBe(true)
  })
})

describe('with which run a wrapper is opened', () => {
  /** `plan`: the run of the node before it that it would read now; null for a fan-out, which goes by its parts. */
  const open = (definition: WorkflowDefinition, texts: readonly string[], plan: string | null) => {
    const [wrapper] = definition.nodes
    const opening = wrapperOpening(
      { nodeId: wrapper!.id, ...TOP },
      runsByPlace(runs(...texts)),
      definition,
      plan === null ? null : { plan },
    )
    const what =
      opening.kind === 'take-up'
        ? `${opening.run.id}, reads ${opening.readsAnew ? 'anew' : 'as before'}`
        : opening.kind === 'go-on'
          ? `a new one from ${opening.from.id}`
          : 'anew'
    const { notEnded, notMerged } = opening.leftBehind
    return [
      what,
      ...(notEnded.length === 0 ? [] : [`ends ${idsOf(notEnded).join(' ')}`]),
      ...(notMerged.length === 0 ? [] : [`gives up ${idsOf(notMerged).join(' ')}`]),
    ].join('; ')
  }

  test.each<[string, string[], string, string?]>([
    ['the first time', [], 'anew'],
    ...(['running', 'awaiting_human', 'awaiting_review', 'interrupted', 'canceled'] as const).map(
      (status): [string, string[], string] => [
        `one that is ${status}`,
        ['git:done merged', `git:${status} isolating reads=plan:r8`],
        'r1, reads as before',
      ],
    ),
    ['one that has no folder yet', ['git:pending'], 'r0, reads anew'],
    [
      'one that has stood aside, for something that ran again before it',
      ['git:pending merged stands-aside=0 reads=plan:r8'],
      'r0, reads anew',
      'r9',
    ],
    [
      'an open one with a folder, whatever ran again before it: its folder does not hold that',
      ['git:awaiting_human isolating reads=plan:r8'],
      'r0, reads as before',
      'r9',
    ],
    ['one whose folder is gone', ['git:interrupted abandoned'], 'anew'],
    ['one that a review sends back', ['git:canceled merged sent-back'], 'anew'],
    ['one that had finished', ['git:done merged reads=plan:r8'], 'a new one from r0'],
    [
      'the same, when something before it ran again',
      ['git:done merged reads=plan:r8'],
      'anew',
      'r9',
    ],
    ['the same, when the wrapper has changed', ['git:done merged made=other'], 'anew'],
    ['one that failed in its first attempt', ['git:failed isolating'], 'anew'],
    [
      'one that failed while it went on',
      ['git:done merged', 'git:failed isolating goes-on'],
      'r1, reads as before',
    ],
    [
      'one that failed after it had stood aside',
      ['git:failed isolating handed-over=0 reads=plan:r8'],
      'r0, reads as before',
    ],
    [
      'the same, when something before it ran again',
      ['git:failed isolating handed-over=0 reads=plan:r8'],
      'anew',
      'r9',
    ],
    [
      'the same, when the wrapper has changed',
      ['git:failed isolating handed-over=0 made=other'],
      'anew',
    ],
    [
      'the same, when a change in it could not be merged',
      ['git:failed isolating handed-over=0', 'a:done@git merge-failed'],
      'anew',
    ],
    ['one that was not taken', ['git:skipped'], 'anew'],
  ])('%s', (_, texts, expected, plan = 'r8') => {
    expect(open(graph({ git: ['a'] }, 'plan>a'), texts, plan)).toBe(expected)
  })

  // Otherwise the page shows work that nobody will do, and asks people for answers that nobody will hear: a node that waits
  // for its turn, a document, a question, a merge.
  test('starting anew ends what waits in the bodies before, at any depth, and gives up what is not merged', () => {
    const nested = graph({ git: ['a', 'gitIn', 'review'], gitIn: ['b', 'c', 'gate'] })
    const texts = [
      'git:failed isolating',
      'a:pending@git',
      'git:failed isolating',
      'a:done@git conflict-human',
      'gitIn:awaiting_human@git conflict-human',
      'b:done@gitIn pending-merge',
      'b:pending@gitIn',
      'c:done@gitIn isolating',
      'gate:awaiting_human@gitIn',
      'review:awaiting_review@git',
      // These are over, each in its own way.
      ...['merged', 'abandoned', 'merge-failed'].map((state) => `c:done@gitIn ${state}`),
      ...['failed', 'interrupted', 'canceled'].map((status) => `c:${status}@gitIn isolating`),
    ]
    expect(open(nested, texts, 'r8')).toBe('anew; ends r1 r4 r6 r8 r9; gives up r3 r4 r5 r7')
  })

  test.each<[string, string[], string]>([
    [
      'its own run that waited, when somebody has it done over',
      ['git:awaiting_human conflict-human', 'gate:awaiting_human@git', 'git:failed retried'],
      'anew; ends r0 r1; gives up r0',
    ],
    [
      'what an earlier body has left, also when it goes on in the last one',
      ['git:failed isolating', 'review:awaiting_review@git', 'git:done merged', 'a:pending@git'],
      'a new one from r2; ends r1',
    ],
    [
      'the same for one that takes its run up: what the version before has left is still there',
      ['git:failed isolating', 'review:awaiting_review@git', 'git:interrupted'],
      'r2, reads anew; ends r1',
    ],
    [
      'nothing in the body that it goes on with, which several runs can have worked on',
      [
        'git:done merged',
        'a:pending@git',
        'review:awaiting_review@git',
        'git:failed isolating goes-on',
      ],
      'r3, reads as before',
    ],
  ])('it ends %s', (_, texts, expected) => {
    expect(open(graph({ git: ['a', 'review', 'gate'] }), texts, 'r8')).toBe(expected)
  })

  test('a fan-out never goes on as it is, and finds by itself what it can use again of the parts before', () => {
    const parts = graph({ fan: ['part'] }, 'plan>fan')
    expect(open(parts, ['fan:interrupted isolating reads=plan:r8'], null)).toBe(
      'r0, reads as before',
    )
    expect(open(parts, ['fan:done merged', 'part:pending@fan'], null)).toBe('anew')
  })
})
