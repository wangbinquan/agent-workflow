// RFC-751 — an open wrapper stands aside when a node in front of it is to run again: it brings back what it has first. The
// rules behind that, without a database: who holds work, who has to wait for whom, and what the scheduler starts at one
// step. open-wrapper-stands-aside.test.ts plays the same with real agents.
//
// Judged wrongly, the node in front works on code in which half of the changes are missing, the task ends as “scheduler
// stalled”, or a folder is merged in which a person is at work.
import { describe, expect, test } from 'bun:test'
import {
  buildWorkflowScopeParentMap,
  type NodeRunStatus,
  type WorkflowDefinition,
} from '@agent-workflow/shared'

import { runsByPlace } from '@/modules/task-execution/domain/runsByPlace'
import {
  hasLeftUnendedWork,
  holdsWork,
  isMergeWithAPerson,
  wrappersInTheWay,
} from '@/modules/task-execution/domain/steppingAside'
import { retryNodeIds } from '@/modules/task-execution/domain/taskRetry'
import { nodesBefore } from '@/modules/task-execution/domain/wrapperGraph'
import {
  deriveFrontier,
  type FrontierRunRow,
} from '@/modules/task-execution/engine/scope/dagFrontier'
import { buildScopeUpstreams } from '@/modules/task-execution/engine/scope/dagGraph'

import { newestInFrame } from './helpers/frontierSelection'
import { graph, runs } from './helpers/wrapperRuns'

const TOP = { containerRunId: null, iteration: 0 } as const

describe('who holds work', () => {
  const MERGES = ['', 'isolating', 'pending-merge', 'conflict-human', 'merge-failed', 'merged']
  // A merge state for each column of a line; `x`: something is not brought back yet, or it waits for a person.
  test.each<[NodeRunStatus, string]>([
    ['pending', '. x x x x .'],
    ['running', '. x x x x .'],
    ['interrupted', '. x x x x .'],
    ['canceled', '. x x x x .'],
    ['awaiting_human', 'x x x x x x'],
    ['awaiting_review', 'x x x x x x'],
    ['done', '. . . . . .'],
    ['failed', '. . . . . .'],
    ['skipped', '. . . . . .'],
    ['exhausted', '. . . . . .'],
  ])('a wrapper run that is %s: %s', (status, expected) => {
    const holds = MERGES.map((state) => holdsWork(runs(`git:${status} ${state}`.trim())[0]!))
    expect(holds.map((yes) => (yes ? 'x' : '.')).join(' ')).toBe(expected)
  })

  test('not one whose merge was given up, nor one that a review has sent back', () => {
    for (const status of ['awaiting_human', 'interrupted', 'canceled']) {
      expect(holdsWork(runs(`git:${status} abandoned`)[0]!)).toBe(false)
      expect(holdsWork(runs(`git:${status} isolating sent-back`)[0]!)).toBe(false)
    }
  })

  // Nothing around it may be moved then, whether it is a wrapper or a node in one: half of the change is there already.
  test.each<[boolean, string]>([
    [true, 'a:done conflict-human'],
    [true, 'git:awaiting_human conflict-human'],
    [false, 'git:interrupted conflict-human'],
    [false, 'git:canceled conflict-human'],
    [false, 'git:awaiting_human isolating'],
    [false, 'a:done merged'],
  ])('%j: a person is at the merge of %s', (expected, text) => {
    expect(isMergeWithAPerson(runs(text)[0]!)).toBe(expected)
  })

  // As long as it has, nothing is committed by itself: the commit would take in half of somebody's work.
  test.each<[boolean, string[]]>([
    [true, ['git:pending merged stands-aside=0']],
    [true, ['git:interrupted merged stands-aside=0']],
    // It has begun to, and a person is at the merge: that may be in the second of its repositories.
    [true, ['git:awaiting_human conflict-human stands-aside=0']],
    [true, ['git:running isolating handed-over=0']],
    [true, ['git:failed handed-over=0']],
    [true, ['git:failed handed-over=0', 'git:running']],
    [true, ['git:failed handed-over=0', 'git:failed']],
    [false, ['git:done merged handed-over=0']],
    [false, ['git:failed handed-over=0', 'git:done merged']],
    [false, ['git:failed handed-over=0', 'git:skipped']],
    [false, ['git:failed', 'git:running isolating']],
    [false, []],
  ])('%j: half of its work lies in the folder of the task after %j', (expected, texts) => {
    expect(hasLeftUnendedWork({ nodeId: 'git', ...TOP }, runsByPlace(runs(...texts)))).toBe(
      expected,
    )
  })

  // The review puts an end to its run in any case. All of the work is in the folder of the task only when it was done then.
  test.each<[boolean, string, string[]]>([
    [true, 'waited after it had stood aside', ['git:canceled merged stands-aside=0 sent-back']],
    [true, 'had gone on after that', ['git:canceled isolating handed-over=0 sent-back']],
    [true, 'was at its last merge', ['git:canceled conflict-human handed-over=0 ends=1 sent-back']],
    [
      true,
      'waited, and its new run has not ended yet',
      ['git:canceled merged stands-aside=0 sent-back', 'git:running isolating'],
    ],
    [false, 'was done', ['git:canceled merged handed-over=0 ends=1 sent-back']],
    [false, 'was done, a loop', ['git:canceled merged handed-over=0 sent-back']],
    [
      false,
      'waited, and its new run has ended',
      ['git:canceled merged stands-aside=0 sent-back', 'git:done merged'],
    ],
  ])('%j: the same when a review has sent it back while it %s', (expected, _, texts) => {
    expect(hasLeftUnendedWork({ nodeId: 'git', ...TOP }, runsByPlace(runs(...texts)))).toBe(
      expected,
    )
  })
})

test('the open wrappers that something has to wait for, each with all that lies before it', () => {
  const definition = graph(
    { gitA: ['a'], gitB: ['b'], loopC: ['c'], fanD: ['d'] },
    'plan>a',
    'gitA>b',
    'gitB>loopC',
    'gitB>d',
  )
  const rows = runs(
    'plan:awaiting_human',
    'gitA:done merged',
    'gitB:awaiting_human isolating',
    'loopC:interrupted conflict-human',
    'fanD:awaiting_human conflict-human',
  )
  const inTheWay = (atWork: string[] = []) =>
    wrappersInTheWay(
      new Map(rows.map((run) => [run.nodeId, run])),
      definition,
      new Set(atWork),
    ).map(({ nodeId, because, before }) => `${nodeId} ${because}: ${[...before].sort().join(' ')}`)
  expect(inTheWay()).toEqual([
    'gitB holds-work: a gitA plan',
    // Nobody is at this merge any more: the run was cut short, and it is merged once more.
    'loopC holds-work: a b gitA gitB plan',
    'fanD merge-with-a-person: a b gitA gitB plan',
  ])
  // Whoever is just being started counts as well, although its run does not say so yet.
  expect(inTheWay(['gitA', 'gitB'])[0]).toBe('gitA at-work: plan')
  expect(inTheWay(['gitA', 'gitB'])[1]).toBe('gitB at-work: a gitA plan')
})

describe('what lies before a node is what the scheduler waits for before it starts that node', () => {
  test.each<[string, WorkflowDefinition]>([
    ['nodes in a row', graph({}, 'a>b', 'b>c', 'a>d')],
    [
      'wrappers behind each other, with edges to the wrapper and to a node in it',
      graph(
        { git: ['a'], loop: ['b', 'c'], fan: ['d'] },
        ...['plan>git', 'git>b', 'b>c', 'loop>fan', 'fan>last', 'plan>last'],
      ),
    ],
    [
      'wrappers in wrappers',
      graph(
        { loop: ['gitA', 'gitB', 'judge'], gitA: ['a'], gitB: ['b', 'loopIn'], loopIn: ['c', 'd'] },
        ...['plan>a', 'gitA>b', 'gitA>d', 'b>loopIn', 'c>d', 'gitB>judge', 'loop>last'],
      ),
    ],
    [
      'wrappers that take a parameter of the one around them, and give it their output',
      graph(
        { loop: ['gitA', 'gitB'], gitA: ['a'], gitB: ['b'] },
        ...['plan>loop', 'loop>gitB', 'gitA>gitB', 'gitB>loop', 'loop>last'],
      ),
    ],
  ])('%s', (_, definition) => {
    const parents = buildWorkflowScopeParentMap(definition)
    const scopes = [null, ...new Set(parents.values())]
    for (const scope of scopes) {
      const ids = new Set(
        definition.nodes.map(({ id }) => id).filter((id) => (parents.get(id) ?? null) === scope),
      )
      const direct = buildScopeUpstreams(definition, ids, scope, parents)
      const waitsFor = (nodeId: string): string[] =>
        direct.get(nodeId)!.flatMap((source) => [source, ...waitsFor(source)])
      for (const nodeId of ids) {
        const before = [...nodesBefore(nodeId, definition)].filter((id) => ids.has(id))
        expect(before.sort(), `${nodeId} in ${scope}`).toEqual(
          [...new Set(waitsFor(nodeId))].sort(),
        )
      }
    }
  })
})

/** What is so while the scheduler looks, beside the runs. Nodes by their names, runs by their ids. */
interface Now {
  readonly atWork?: readonly string[]
  /** Started in this drive already, and the runs that something was started for. */
  readonly started?: readonly string[]
  readonly startedFor?: readonly string[]
  /** Runs that have asked and have no answer yet. */
  readonly asking?: readonly string[]
  /** Nodes with a question that is not sent yet. */
  readonly unsent?: readonly string[]
  /** Wrappers that were to stand aside in this drive and could not. */
  readonly stayed?: readonly string[]
}

function step(definition: WorkflowDefinition, rows: readonly FrontierRunRow[], now: Now = {}) {
  const parents = buildWorkflowScopeParentMap(definition)
  const scopeNodes = definition.nodes.filter(({ id }) => !parents.has(id))
  const ids = new Set(scopeNodes.map(({ id }) => id))
  return deriveFrontier(
    newestInFrame(rows),
    'task',
    rows,
    definition,
    scopeNodes,
    ids,
    TOP,
    buildScopeUpstreams(definition, ids, null, parents),
    new Set(now.atWork),
    new Set(now.started),
    new Set(),
    new Set(now.asking),
    new Set(now.startedFor),
    new Set(now.unsent),
    new Set(now.stayed),
  )
}
const rowsOf = (...texts: readonly string[]): FrontierRunRow[] =>
  runs(...texts).map((row) => ({ ...row, shardKey: null }))

describe('what the scheduler does at one step', () => {
  /** git{a} → git{b, git{c}}; `other` is beside them. */
  const definition = graph({ gitA: ['a'], gitB: ['b', 'gitC'], gitC: ['c'] }, 'gitA>b', 'x>other')
  const looks = async (texts: readonly string[], now?: Now) => {
    const found = await step(definition, rowsOf('x:done', 'other:done reads=x:r0', ...texts), now)
    return [
      `starts ${found.ready.join(' ')}`,
      `lets stand aside ${[...found.stepsAside.keys()].join(' ')}`,
      `waits for a person at ${found.awaitingHuman.join(' ')}`,
    ].filter((line) => !line.endsWith(' '))
  }
  const FINISHED = ['gitA:done merged', 'a:done@gitA merged']
  const AGAIN = [...FINISHED, 'a:pending@gitA']
  const RAN_AGAIN = [...FINISHED, 'gitA:done merged goes-on']
  const B = (about: string) => `gitB:${about} reads=gitA:r2`

  test.each<[string, string[], Now, string[]]>([
    ['a finished wrapper goes on for a node in it that waits', AGAIN, {}, ['starts gitA']],
    ['once for each such run', AGAIN, { started: ['gitA'], startedFor: ['r4'] }, []],
    [
      'and again for a new one',
      [...AGAIN, 'a:pending@gitA'],
      { started: ['gitA'], startedFor: ['r4'] },
      ['starts gitA'],
    ],
    [
      'a finished wrapper waits for a person while a question for a node in it is not sent, at any depth',
      [...FINISHED, B('done merged'), 'gitC:done@gitB', 'c:done@gitC'],
      { unsent: ['c'] },
      ['waits for a person at gitB'],
    ],
    [
      'but goes on for a node in it that waits, although such a question is there too',
      AGAIN,
      { unsent: ['a'] },
      ['starts gitA'],
    ],
    [
      'an open wrapper behind stands aside first',
      [...AGAIN, B('awaiting_human isolating')],
      {},
      ['lets stand aside gitB', 'waits for a person at gitB'],
    ],
    ['also after a restart', [...AGAIN, B('interrupted isolating')], {}, ['lets stand aside gitB']],
    [
      'it is not asked twice in one drive, and what is in front of it keeps waiting',
      [...AGAIN, B('awaiting_human isolating')],
      { stayed: ['gitB'] },
      ['waits for a person at gitB'],
    ],
    [
      'nothing starts in front of it while it is at work',
      [...AGAIN, B('running')],
      { atWork: ['gitB'] },
      [],
    ],
    [
      'nor while a person is at its merge',
      [...AGAIN, B('awaiting_human conflict-human')],
      {},
      ['waits for a person at gitB'],
    ],
    [
      'which nothing in it takes up either',
      [...FINISHED, B('awaiting_human conflict-human'), 'b:pending@gitB'],
      {},
      ['waits for a person at gitB'],
    ],
    [
      'it has stood aside: the node in front starts',
      [...AGAIN, B('pending merged stands-aside=4')],
      {},
      ['starts gitA'],
    ],
    [
      'nothing in front of it is left to run: it goes on from what has changed',
      [...RAN_AGAIN, B('pending merged stands-aside=4')],
      {},
      ['starts gitB'],
    ],
    // So only a task gets there that was open when the service was updated from version 0.20.1.
    [
      'what it reads has run again before it had stood aside: it does so first, before it goes on',
      [...RAN_AGAIN, B('interrupted isolating')],
      {},
      ['lets stand aside gitB'],
    ],
    [
      'not twice in one drive either, when it could not',
      [...RAN_AGAIN, B('interrupted isolating')],
      { stayed: ['gitB'] },
      [],
    ],
    [
      'and it waits for the person who settles its merge',
      [...RAN_AGAIN, B('awaiting_human conflict-human')],
      { stayed: ['gitB'] },
      ['waits for a person at gitB'],
    ],
    [
      'when its folder is gone, there is nothing to bring back: it starts',
      [...RAN_AGAIN, B('interrupted abandoned')],
      {},
      ['starts gitB'],
    ],
    [
      'an open wrapper is woken by a retry of a node in it, be a question of that node still open',
      [...FINISHED, B('awaiting_human isolating'), 'b:done@gitB', 'b:failed@gitB retried'],
      { asking: ['r5'] },
      ['starts gitB'],
    ],
    [
      'once for each retry',
      [...FINISHED, B('awaiting_human isolating'), 'b:done@gitB', 'b:failed@gitB retried'],
      { asking: ['r5'], started: ['gitB'], startedFor: ['r6'] },
      ['waits for a person at gitB'],
    ],
    [
      'and not when the node has run since, and asks again',
      [...FINISHED, B('awaiting_human isolating'), 'b:failed@gitB retried', 'b:done@gitB merged'],
      { asking: ['r6'] },
      ['waits for a person at gitB'],
    ],
  ])('%s', async (_, texts, now, expected) => {
    expect(await looks(texts, now)).toEqual(expected)
  })

  test('what is beside the wrapper that stands aside does not wait for it', async () => {
    const rows = rowsOf('x:done', ...AGAIN, 'gitB:awaiting_human isolating')
    const found = await step(definition, rows)
    expect(found.ready).toEqual(['other'])
    expect([...found.stepsAside]).toEqual([['gitB', 'r4']])
  })
})

// It looks at every step, in tasks with thousands of runs. The runs are sorted once per step for that. If every wrapper went
// through all of them again, a step would read more of each run the more wrappers there are.
test('the work of one step grows only with the number of runs, however many wrappers there are', async () => {
  /** How often a step reads a column, for each run. Every other loop is open, and the others have finished. */
  const readsPerRun = async (size: number) => {
    const loops = Array.from({ length: size }, (_, index) => `loop${index}`)
    const rows = rowsOf(
      ...loops.flatMap((loop, index) => [
        `${loop}:${index % 2 === 0 ? 'done merged' : 'awaiting_human isolating'}`,
        ...loops.map((_loop, round) => `in-${loop}:done@${loop}#${round} merged`),
      ]),
    )
    let reads = 0
    const get = (row: FrontierRunRow, column: string) => {
      reads += 1
      return row[column as keyof FrontierRunRow]
    }
    const definition = graph(Object.fromEntries(loops.map((loop) => [loop, [`in-${loop}`]])))
    await step(
      definition,
      rows.map((row) => new Proxy(row, { get })),
    )
    return reads / rows.length
  }
  expect(await readsPerRun(16)).toBeLessThanOrEqual(await readsPerRun(4))
})

// It asks this for every open wrapper at every step. Read anew for each node on the way, a workflow with a thousand nodes
// took a tenth of a second for one step.
test('what lies before a node is found with one look at the workflow, however many nodes there are', () => {
  /** How often the lists of nodes and edges are taken, for the last of so many nodes in a row. */
  const looksFor = (length: number) => {
    let looks = 0
    const row = Array.from({ length }, (_, index) => `n${index}>n${index + 1}`)
    const definition = new Proxy(graph({}, ...row), {
      get: (of, key: keyof WorkflowDefinition) => {
        looks += 1
        return of[key]
      },
    })
    expect(nodesBefore(`n${length}`, definition).size).toBe(length)
    return looks
  }
  expect(looksFor(40)).toBe(looksFor(4))
})

describe('what a retry starts again behind the node that is retried', () => {
  /** plan → loop{a → b, git{c → d}, late} → last; `late` takes a second parameter, which does not come from `plan`. */
  const definition = graph(
    { loop: ['a', 'b', 'git', 'late'], git: ['c', 'd'] },
    ...['plan>loop', 'loop>a', 'loop>git', 'git>c', 'a>b', 'c>d', 'b>loop', 'loop>last'],
  )
  definition.edges.push({
    id: 'second',
    source: { nodeId: 'loop', portName: 'second' },
    target: { nodeId: 'late', portName: 'doc' },
    boundary: 'wrapper-input',
  })
  const startsAgain = (from: WorkflowDefinition, nodeId: string, open: readonly string[]) =>
    [...retryNodeIds(from, nodeId, true, (id) => open.includes(id))].sort().join(' ')

  test.each<[string, string, string[], string]>([
    ['a wrapper that is over: it does all in it anew', 'plan', [], 'last loop plan'],
    [
      // They keep no record of what came in, so nothing else tells them that it has changed.
      'not an open one, which goes on; but who in it takes what comes in, and who is behind them',
      'plan',
      ['loop', 'git'],
      'a b c d last plan',
    ],
    ['a wrapper in it that is over', 'plan', ['loop'], 'a b git last plan'],
    ['always the one that is retried', 'loop', ['loop', 'git'], 'last loop'],
    ['not what is behind the wrapper that it is in', 'a', ['loop'], 'a b'],
  ])('%s', (_, retried, open, expected) => {
    expect(startsAgain(definition, retried, open)).toBe(expected)
  })

  test('not whom it has asked something', () => {
    const asks = graph({}, 'writer>asker', 'asker>last', 'asker>gate', 'gate>writer')
    const [, , question, answer] = asks.edges
    question!.source.portName = '__clarify__'
    question!.target.portName = 'questions'
    answer!.source.portName = 'to_designer'
    answer!.target.portName = '__external_feedback__'
    expect(startsAgain(asks, 'asker', [])).toBe('asker last')
    expect(startsAgain(asks, 'writer', [])).toBe('asker last writer')
  })
})
