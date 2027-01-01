// A question given to a node asks for its rerun. Nothing came of that rerun, and nobody was told, when a wrapper stood in
// the way (found on 2026-12-27, tests/question-given-to-another-node.test.ts plays it with real turns). Every such question
// was refused with the reason first. Since RFC-751 most of them are heard: a wrapper that has finished goes on for a node in
// it, and an open one stands aside for a node before it. The cases that were refused until then and are taken now have
// changed on purpose.
//
// What is left, and refused with the reason:
// - The branch of the node, or of a wrapper around it, was not taken: the rerun is skipped as well. Or a loop around it
//   has used up its rounds.
// - The node is in a fan-out, whose parts read no questions.
// Such a node may run again all the same: in the next round of a loop, or because something before it does. It hears its
// question then, so that one is taken. But nothing except a person starts a loop again that has used up its rounds. Until
// 2026-12-30 the question was taken there too when something before the loop was to run again: that ran, the loop did not,
// and nobody heard the question.
//
// The last part has the place where a rerun waits. It used to be the round that the node ran in last. When a loop had
// gone round again since, or a wrapper had started anew, the scheduler never looked there, and the task hung for good.
// And it has who of a batch needs a rerun of its own. Whoever runs by itself behind the others gets none. That was read off
// the canvas, and after a sync of the workflow it was not true any more: a node that has finished follows another one only
// if it has read it. The answer to its question was never heard, and the task ended as if nothing had been asked (seen on
// 2026-12-30; tests/wrappers-after-a-sync.test.ts plays it with real turns).
import { describe, expect, test } from 'bun:test'
import type { WorkflowDefinition } from '@agent-workflow/shared'
import fc from 'fast-check'

import { waitingForAnother } from '@/modules/collaboration/application/questions/rerunReach'
import { parseDefinition } from '@/modules/collaboration/domain/questionDispatchPlan'
import { nodePlaces } from '@/modules/task-execution/domain/nodePlaces'
import { runsAgainAfter } from '@/modules/task-execution/domain/runsAgain'
import { wrapperStructure } from '@/modules/task-execution/domain/wrapperBody'
import { createRerunReach } from '@/modules/task-execution/public/queries'

import { addProgress, graph, havingRead, runs, type RunRow } from './helpers/wrapperRuns'

/**
 * `*node`: a person gave it the question. `?node`: it is not in the batch, but somebody can still start it. The runs have
 * read what the workflow says, unless they say themselves what they have read.
 */
function find(definition: WorkflowDefinition, rows: RunRow[], ...batch: string[]) {
  const marked = (mark: string) =>
    batch.filter((name) => name.startsWith(mark)).map((name) => name.slice(1))
  return createRerunReach(definition, havingRead(definition, rows)).outOfReach({
    nodes: new Set(batch.filter((name) => !name.startsWith('?')).map((n) => n.replace('*', ''))),
    given: new Set(marked('*')),
    startable: new Set(marked('?')),
  })
}
const refused = (nodeId: string, wrapperNodeId: string | null) =>
  ({ reason: 'will-not-rerun', nodeId, wrapperNodeId }) as const

const OPEN = ['pending', 'running', 'awaiting_human', 'awaiting_review', 'interrupted', 'canceled']

// loop → asker, with a writer in the loop, which has gone one round before its newest run.
test.each<[string, 'goes on there' | 'starts anew' | 'nothing comes of it']>([
  ...[...OPEN, 'done', 'failed goes-on', 'failed handed-over=2'].map(
    (about): [string, 'goes on there'] => [about, 'goes on there'],
  ),
  ['failed', 'starts anew'],
  ['canceled sent-back', 'starts anew'],
  ['exhausted', 'nothing comes of it'],
  ['skipped', 'nothing comes of it'],
])('a question for a node in a wrapper that is %s: it %s', (about, expected) => {
  const rows = runs('loop:done', 'writer:done@loop', `loop:${about}`, 'writer:done@loop#1')
  const definition = graph({ loop: ['writer'] }, 'loop>asker')
  const reach = createRerunReach(definition, rows)
  expect({
    refused: find(definition, rows, '*writer', 'asker'),
    waitsIn: reach.openFrameAround('writer'),
    waitsForTheWrapper: reach.waitsForItsWrapper('writer'),
  }).toEqual({
    refused: expected === 'nothing comes of it' ? refused('writer', 'loop') : null,
    waitsIn:
      expected === 'goes on there'
        ? { containerRunId: about.endsWith('goes-on') ? 'r0' : 'r2', iteration: 1 }
        : null,
    waitsForTheWrapper: expected === 'nothing comes of it',
  })
})

describe('a node that will not run again', () => {
  const branches = (wrapper: string) =>
    graph({ [wrapper]: ['chooser', 'left', 'right'] }, 'chooser>left', 'chooser>right')
  const NOT_TAKEN = ['chooser:done@loop', 'left:done@loop', 'right:skipped@loop']

  test('its branch was not taken', () => {
    const rows = runs('chooser:done', 'left:done', 'right:skipped')
    const definition = graph({}, 'chooser>left', 'chooser>right')
    expect(find(definition, rows, '*right')).toEqual(refused('right', null))
    expect(find(definition, rows, '*left')).toBeNull()
  })

  // The loop has rounds left, but it goes on only in the round that it had ended with.
  test.each([
    ['has finished', []],
    ['has failed while it went on, and is taken up there', ['loop:failed goes-on']],
  ])('the same in a loop that %s before its last round', (_, more) => {
    const rows = runs('loop:done', ...NOT_TAKEN, ...more)
    expect(find(branches('loop'), rows, '*right')).toEqual(refused('right', null))
    expect(find(branches('loop'), rows, '*left')).toBeNull()
  })

  test('not so when a review can be sent back to the wrapper around it: that one gets a new body then', () => {
    expect(find(branches('loop'), runs('loop:done', ...NOT_TAKEN), '*right', '?loop')).toBeNull()
  })

  test('the branch of a wrapper around it was not taken: that one is named, or the outermost of two', () => {
    const definition = graph(
      { loop: ['chooser', 'gitOut'], gitOut: ['git'], git: ['writer'] },
      'chooser>gitOut',
    )
    const rows = runs('loop:done', 'chooser:done@loop', 'gitOut:skipped@loop')
    expect(find(definition, rows, '*writer')).toEqual(refused('writer', 'gitOut'))
  })

  test('the newest run of its wrapper counts, not an earlier one', () => {
    const definition = graph({ loop: ['writer'] }, 'loop>asker')
    const failed = ['loop:failed', 'writer:done@loop']
    const over = ['loop:exhausted', 'writer:done@loop']
    expect(find(definition, runs(...failed, ...over), '*writer')).toEqual(refused('writer', 'loop'))
    expect(find(definition, runs(...over, ...failed), '*writer')).toBeNull()
  })

  test('not so for the answers of the node that asked', () => {
    const definition = graph({ loop: ['asker'] }, 'writer>asker')
    const rows = runs('writer:done', 'loop:exhausted', 'asker:done@loop')
    expect(find(definition, rows, 'asker')).toBeNull()
  })

  test('a loop that has used up its rounds stays as it is when something before it runs again', () => {
    const definition = graph({ loop: ['writer'] }, 'planner>writer', 'planner>loop')
    const once = ['planner:done', 'loop:exhausted', 'writer:done@loop']
    const inTheLoop = refused('writer', 'loop')
    expect(find(definition, runs(...once), '*writer', '*planner')).toEqual(inTheLoop)
    expect(find(definition, runs(...once), '*writer', '?planner')).toEqual(inTheLoop)
    for (const status of ['pending', 'running', 'done', 'failed'])
      expect(find(definition, runs(...once, `planner:${status}`), '*writer'), status).toEqual(
        inTheLoop,
      )
    // A review can be sent back to the loop itself.
    expect(find(definition, runs(...once), '*writer', '?loop')).toBeNull()
  })

  test('every node that was given a question is looked at', () => {
    const definition = graph({ loop: ['writer'] }, 'loop>asker')
    const rows = runs('loop:exhausted', 'writer:done@loop', 'asker:done')
    expect(find(definition, rows, '*asker', '*writer')).toEqual(refused('writer', 'loop'))
    expect(find(definition, rows, '*writer', '*asker')).toEqual(refused('writer', 'loop'))
  })

  test('a node that never ran is none of these', () => {
    expect(find(graph({ loop: ['writer'] }), [], '*writer')).toBeNull()
  })
})

describe('a branch that was not taken may be taken after all, and the node hears what it was asked', () => {
  // loop { chooser → git { writer }, or something else }
  const inALoop = graph({ loop: ['chooser', 'git'], git: ['writer'] }, 'chooser>git')
  const round = (number: number) => [`chooser:done@loop#${number}`, `git:skipped@loop#${number}`]

  test.each(OPEN)('in the next round of a loop that is %s, but not in its last one', (status) => {
    const rows = [`loop:${status}`, ...round(0), ...round(1)]
    expect(find(inALoop, runs(...rows), '*writer')).toBeNull()
    expect(find(inALoop, runs(...rows, ...round(2)), '*writer')).toEqual(refused('writer', 'git'))
  })

  test('one that goes on counts its rounds from the one that it began with', () => {
    const rows = ['loop:done', ...round(2), 'loop:awaiting_human goes-on']
    expect(find(inALoop, runs(...rows, ...round(3)), '*writer')).toBeNull()
    expect(find(inALoop, runs(...rows, ...round(4)), '*writer')).toEqual(refused('writer', 'git'))
  })

  test('in the next round of the loop around that one', () => {
    const nested = graph(
      { loopOut: ['loop'], loop: ['chooser', 'git'], git: ['writer'] },
      'chooser>git',
    )
    const inRoundOf = (outer: number) =>
      runs('loopOut:running', `loop:awaiting_human@loopOut#${outer}`, ...round(2))
    expect(find(nested, inRoundOf(1), '*writer')).toBeNull()
    expect(find(nested, inRoundOf(2), '*writer')).toEqual(refused('writer', 'git'))
  })

  test('also in the last round, as long as that has not come to the node yet', () => {
    const rows = runs('loop:awaiting_human', ...round(1), 'chooser:done@loop#2')
    expect(find(inALoop, rows, '*writer')).toBeNull()
  })

  test('a wrapper around it has failed: it starts anew when the task goes on, or has done so already', () => {
    const definition = graph({ gitOut: ['chooser', 'git'], git: ['writer'] }, 'chooser>git')
    const failed = ['gitOut:failed', 'chooser:done@gitOut', 'git:skipped@gitOut']
    expect(find(definition, runs(...failed), '*writer')).toBeNull()
    expect(find(definition, runs(...failed, 'gitOut:running'), '*writer')).toBeNull()
  })

  describe('something before it runs again', () => {
    // planner → git { writer, helper } → asker; the planner writes for another node as well.
    const plain = graph(
      { git: ['writer', 'helper'] },
      ...['planner>git', 'planner>other', 'git>asker'],
    )
    const before = ['planner:done', 'git:skipped', 'asker:done']

    test.each(['pending', 'running', 'done', 'awaiting_human', 'failed'])(
      'it has a later run, which is %s',
      (status) => {
        expect(find(plain, runs(...before, `planner:${status}`), '*writer')).toBeNull()
      },
    )

    test('it is in the same batch, or somebody can still start it', () => {
      expect(find(plain, runs(...before), '*writer', '*planner', 'asker')).toBeNull()
      expect(find(plain, runs(...before), '*writer', '?planner')).toBeNull()
    })

    // An open wrapper does not start anew for it: it goes on in its round, where nothing has changed for the branch.
    test('it comes before a wrapper around that: one that has finished starts anew, one that is open does not', () => {
      const nested = graph(
        { gitOut: ['chooser', 'git', 'helper'], git: ['writer'] },
        ...['planner>helper', 'chooser>git'],
      )
      const inside = ['chooser:done@gitOut', 'git:skipped@gitOut', 'helper:done@gitOut']
      const around = (status: string) => runs('planner:done', `gitOut:${status}`, ...inside)
      expect(find(nested, around('done'), '*writer', '?planner')).toBeNull()
      expect(find(nested, around('done'), '*writer')).toEqual(refused('writer', 'git'))
      for (const status of OPEN) {
        const rows = around(status)
        expect(find(nested, rows, '*writer', '?planner'), status).toEqual(refused('writer', 'git'))
        // What the choice depends on does come before the branch.
        expect(find(nested, rows, '*writer', '?chooser'), status).toBeNull()
      }
    })

    // The wrapper was skipped for what it had read, and that is as it was.
    test('not so when a sync has put that there since: the branch is not judged anew for it', () => {
      const synced = graph({ git: ['writer', 'helper'] }, 'planner>git', 'rules>git', 'git>asker')
      const rows = () => havingRead(plain, runs(...before, 'rules:done'))
      expect(find(synced, rows(), '*writer', '?rules')).toEqual(refused('writer', 'git'))
      expect(find(synced, rows(), '*writer', '*rules')).toEqual(refused('writer', 'git'))
      expect(find(synced, rows(), '*writer', '?planner')).toBeNull()
    })

    test('not so when that is behind it, beside it, or the node itself', () => {
      const rows = runs(...before, 'other:done', 'asker:pending', 'other:pending')
      for (const name of ['asker', 'other', 'writer', 'helper', 'git'])
        expect(find(plain, rows, '*writer', `?${name}`), name).toEqual(refused('writer', 'git'))
    })
  })
})

describe('a node in a fan-out reads no questions', () => {
  const parts = graph({ loop: ['fan', 'asker'], fan: ['checker'] }, 'writer>fan', 'fan>asker')
  const IN_A_FAN_OUT = { reason: 'in-a-fan-out', nodeId: 'checker', wrapperNodeId: 'fan' } as const

  test.each(['done', 'running', 'failed'])(
    'the fan-out is %s: it does not matter whether it runs again',
    (status) => {
      const rows = runs('writer:done', 'loop:running', `fan:${status}@loop`, 'checker:done@fan')
      expect(find(parts, rows, '*checker')).toEqual(IN_A_FAN_OUT)
      expect(find(parts, rows, '*checker', 'asker', '?writer')).toEqual(IN_A_FAN_OUT)
      expect(find(parts, rows, '*asker')).toBeNull()
      expect(createRerunReach(parts, rows).openFrameAround('checker')).toBeNull()
    },
  )
})

// The question used to be refused: a node inside an open wrapper that was to follow one before it never got its turn.
test.each([...OPEN, 'done', 'failed', 'skipped'])(
  'a node before a wrapper that is %s runs again together with one inside it',
  (status) => {
    const definition = graph(
      { loop: ['asker', 'helper'] },
      ...['writer>loop', 'writer>asker', 'asker>helper'],
    )
    const rows = runs('writer:done', `loop:${status}`, 'asker:done@loop', 'helper:done@loop')
    expect(find(definition, rows, '*writer', 'asker')).toBeNull()
    expect(find(definition, rows, 'writer', '*asker')).toBeNull()
  },
)

describe('the round that a rerun waits in', () => {
  const definition = graph({ loop: ['git', 'asker'], git: ['writer'] }, 'git>asker')
  const around = (nodeId: string, ...texts: string[]) =>
    createRerunReach(definition, runs(...texts)).openFrameAround(nodeId)
  const once = ['loop:running', 'git:done@loop', 'writer:done@git', 'asker:done@loop']

  test('a loop counts its own rounds, and the wrapper in it goes with the round', () => {
    expect(around('asker', ...once)).toEqual({ containerRunId: 'r0', iteration: 0 })
    const again = [...once, 'git:awaiting_human@loop#1']
    expect(around('writer', ...again)).toEqual({ containerRunId: 'r4', iteration: 1 })
    expect(around('asker', ...again)).toEqual({ containerRunId: 'r0', iteration: 1 })
  })

  // Between two rounds nothing has run in the new one yet. The task may stop there: for a question to its first node.
  test('it is what the loop says, not where its runs are', () => {
    const rows = runs(...once)
    addProgress(rows[0]!, { iteration: 1 })
    const reach = createRerunReach(definition, rows)
    expect(reach.openFrameAround('asker')).toEqual({ containerRunId: 'r0', iteration: 1 })
    expect(reach.openFrameAround('writer')).toBeNull()
  })

  test.each([...OPEN, 'done'])(
    'a wrapper that has started anew: its new run, which is %s',
    (status) => {
      const failed = ['loop:failed', 'git:failed@loop', 'writer:done@git']
      const rows = [...failed, `loop:${status}`, `git:${status}@loop`]
      expect(around('writer', ...rows)).toEqual({ containerRunId: 'r4', iteration: 0 })
    },
  )

  test('none when the outer one of two wrappers is over, whatever the inner one says', () => {
    for (const status of ['exhausted', 'skipped', 'failed'])
      expect(around('writer', `loop:${status}`, 'git:running@loop', 'writer:done@git')).toBeNull()
  })

  test('none when the wrapper has not started in this round', () => {
    expect(around('writer', ...once, 'asker:running@loop#1')).toBeNull()
  })

  // Not the same as "none": what a person has run again there gets its place, also while the wrappers beside it are over.
  test('the top for a node that no wrapper is around', () => {
    const top = { containerRunId: null, iteration: 0 }
    for (const status of ['running', 'exhausted', 'skipped', 'failed'])
      expect(around('loop', `loop:${status}`, 'git:done@loop')).toEqual(top)
    expect(around('loop')).toEqual(top)
  })

  // The sync has moved the node there. An open wrapper comes to the new one by itself; a finished one has to be started,
  // and is started only for a run that waits directly in it.
  test('a wrapper around it is new in one that has finished: the last round of that one', () => {
    const moved = graph({ loop: ['gitNew'], gitNew: ['writer'] })
    const rows = (status: string) => runs(`loop:${status}`, 'writer:done@loop#1')
    const place = { containerRunId: 'r0', iteration: 1 }
    expect(createRerunReach(moved, rows('done')).openFrameAround('writer')).toEqual(place)
    expect(createRerunReach(moved, rows('running')).openFrameAround('writer')).toBeNull()
  })
})

// A question given to it could not be sent: what is sent is a rerun, and a node without a run has none.
describe('a node that a sync has put into a wrapper which has finished', () => {
  const synced = graph({ loop: ['git', 'added'], git: ['writer', 'inner'] }, 'writer>inner')
  const isNew = (nodeId: string, ...texts: string[]) =>
    createRerunReach(synced, runs(...texts)).isNewInAFinishedWrapper(nodeId)

  test('the wrapper has finished, once or after it had gone on', () => {
    const once = ['loop:done', 'git:done@loop', 'writer:done@git']
    for (const rows of [once, [...once, 'loop:done goes-on']]) {
      expect(isNew('added', ...rows)).toBe(true)
      expect(isNew('inner', ...rows)).toBe(true)
      expect(isNew('writer', ...rows)).toBe(false)
    }
  })

  test('the wrapper around it is new as well', () => {
    expect(isNew('inner', 'loop:done')).toBe(true)
  })

  test.each([...OPEN, 'failed', 'exhausted', 'skipped'])(
    'not so when a wrapper around it is %s: that one comes to it, or does not go on at all',
    (status) => {
      expect(isNew('inner', `loop:${status}`, 'git:done@loop', 'writer:done@git')).toBe(
        // The inner one has finished, and the outer one goes on for a node that waits in it.
        OPEN.includes(status),
      )
      expect(isNew('added', `loop:${status}`, 'git:done@loop', 'writer:done@git')).toBe(false)
    },
  )

  test('nor when it has run before, wherever that was, nor when no wrapper is around it', () => {
    expect(isNew('added', 'loop:failed', 'added:done@loop', 'loop:done')).toBe(false)
    expect(isNew('loop')).toBe(false)
  })
})

// What was held back for a node waits for that one (`held-back-questions.test.ts` plays it with real turns).
describe('the last run of a node, where that one runs now', () => {
  const nested = graph({ loop: ['git', 'asker'], git: ['writer'] })
  const last = (nodeId: string, ...texts: string[]) =>
    createRerunReach(nested, runs(...texts)).lastRun(nodeId)

  // Another run would take its place, and what this one has changed would be lost. Of these, only a merge that is being made
  // comes to its end by itself.
  const NEITHER = {
    isNotMerged: false,
    isAtWork: false,
    isMergeWithAPerson: false,
    isYetToBegin: false,
  }
  test.each([
    ['isolating', { isAtWork: true }],
    ['pending-merge', { isAtWork: true }],
    ['conflict-human', { isMergeWithAPerson: true }],
    ['merge-failed', {}],
  ])(
    'its agent has ended, and the merge was not made, or waits for a person, or broke off: %s',
    (mergeState, whoseTurn) => {
      const about = { ...NEITHER, isNotMerged: true, ...whoseTurn }
      const alone = ['loop:interrupted', `asker:done@loop ${mergeState}`]
      expect(last('asker', ...alone)).toEqual({ id: 'r1', ...about })
      const deeper = ['loop:interrupted', 'git:interrupted@loop', `writer:done@git ${mergeState}`]
      expect(last('writer', ...deeper)).toEqual({ id: 'r2', ...about })
      expect(last('loop', `loop:done ${mergeState}`)).toEqual({ id: 'r0', ...about })
    },
  )

  test.each([
    ['done', NEITHER],
    ['done merged', NEITHER],
    ['done abandoned', NEITHER],
    ['interrupted isolating', NEITHER],
    ['failed isolating', NEITHER],
    ['canceled isolating', NEITHER],
    ['running', { ...NEITHER, isAtWork: true }],
    ['running isolating', { ...NEITHER, isAtWork: true }],
    // It has its folder: it is just about to start, or another service has taken it over with its agent at work.
    ['pending isolating', { ...NEITHER, isAtWork: true }],
    ['pending', { ...NEITHER, isYetToBegin: true }],
  ])('nothing is left to merge of one that is %s', (about, expected) => {
    const [status, ...mergeState] = about.split(' ')
    const texts = ['loop:interrupted', [`asker:${status}@loop`, ...mergeState].join(' ')]
    expect(last('asker', ...texts)).toEqual({ id: 'r1', ...expected })
  })

  test('only the newest one there counts, and none from an earlier round or an earlier body', () => {
    const left = 'asker:done@loop pending-merge'
    expect(last('asker', 'loop:running', left, 'asker:pending@loop')?.id).toBe('r2')
    expect(last('asker', 'loop:running', left, 'git:running@loop#1')).toBeNull()
    // This one starts anew, and has done so.
    expect(last('asker', 'loop:failed', left)).toBeNull()
    expect(last('asker', 'loop:failed', left, 'loop:running')).toBeNull()
  })
})

// The wrapper stands aside for those, or starts anew behind them. A rerun that one answer has got its node meanwhile takes
// what is sent together with them as well: refused because of that rerun, they would wait for each other for good.
describe('a rerun waits for the nodes before it, and for those before a wrapper around it', () => {
  const waitsFor = (body: Parameters<typeof graph>[0], ...edges: string[]) =>
    [...createRerunReach(graph(body, ...edges), []).waitsFor('asker')].sort()

  test('whoever in the wrapper reads what they say, and however deep the node is in it', () => {
    expect(waitsFor({ git: ['asker'] }, 'writer>git', 'git>asker')).toEqual(['writer'])
    expect(waitsFor({ git: ['asker', 'judge'] }, 'writer>git', 'git>judge')).toEqual(['writer'])
    expect(waitsFor({ git: ['asker', 'judge'] }, 'writer>judge')).toEqual(['writer'])
    expect(waitsFor({ loop: ['git'], git: ['asker'] }, 'planner>writer', 'writer>loop')).toEqual([
      'planner',
      'writer',
    ])
  })

  test('also when that is in the outer one of two wrappers itself', () => {
    expect(waitsFor({ loop: ['writer', 'git'], git: ['asker'] }, 'writer>git')).toEqual(['writer'])
  })

  test('not for one beside it in the wrapper, nor for one behind that', () => {
    expect(waitsFor({ git: ['asker', 'judge'] }, 'git>writer')).toEqual([])
    expect(waitsFor({ git: ['asker', 'judge'] }, 'judge>asker')).toEqual(['judge'])
  })

  test('nor for one that waits itself, for a wrapper around it that is over in this round', () => {
    const wrapped = graph(
      { loop: ['box', 'git'], box: ['writer'], git: ['asker'] },
      ...['writer>box', 'box>git'],
    )
    const waiting = (box: string) =>
      waitingForAnother(
        new Set(['writer', 'asker']),
        createRerunReach(wrapped, runs('loop:running', `box:${box}@loop`)),
      )
    expect(waiting('done')).toEqual(['asker'])
    expect(waiting('exhausted')).toEqual([])
  })
})

// A review that is to be asked again is asked in the new body then, and what was decided in the old one stays.
describe('once these nodes have run again, a node is done anew in a new body', () => {
  // plan → gitOut { draft → loop { write → check } } → asker
  const LAYERS = { gitOut: ['draft', 'loop'], loop: ['write', 'check'] }
  const EDGES = ['plan>gitOut', 'draft>loop', 'write>check', 'gitOut>asker']
  const FINISHED = ['plan:done', 'gitOut:done', 'draft:done@gitOut', 'loop:done@gitOut']
  const before = graph(LAYERS, ...EDGES)
  const after = (runAgain: string[], rows = FINISHED, now = before) =>
    createRerunReach(now, havingRead(before, runs(...rows))).isInANewBodyAfter(
      'check',
      new Set(runAgain),
    )

  test('one of them is before a wrapper around it that has finished, however deep that one is', () => {
    expect(after(['plan'])).toBe(true)
    expect(after(['draft'])).toBe(true)
    expect(after(['asker', 'draft'])).toBe(true)
  })

  test('not when they are beside it in its innermost wrapper, or behind the wrappers', () => {
    expect(after(['write'])).toBe(false)
    expect(after(['asker'])).toBe(false)
    expect(after([])).toBe(false)
  })

  test('an open wrapper goes on in its body, one that has failed does not', () => {
    const rows = (status: string) => [...FINISHED.slice(0, 3), `loop:${status}@gitOut`]
    expect(after(['draft'], rows('awaiting_review'))).toBe(false)
    expect(after(['draft'], rows('failed'))).toBe(true)
  })

  test('a sync has changed a wrapper around it since: always', () => {
    const rows = [...FINISHED.slice(0, 3), 'loop:done@gitOut made=otherwise']
    for (const runAgain of [['write'], ['asker'], []]) expect(after(runAgain, rows)).toBe(true)
  })

  test('a fan-out has no body to go on with: always', () => {
    const parts = graph({ fan: ['checker'] }, 'writer>fan')
    const rows = havingRead(parts, runs('writer:done', 'fan:done', 'checker:done@fan'))
    expect(createRerunReach(parts, rows).isInANewBodyAfter('checker', new Set())).toBe(true)
  })

  test('a sync has put one of them there since: the wrappers have not read it, and go on', () => {
    const synced = graph(LAYERS, ...EDGES, 'rules>gitOut', 'rules>plan')
    const rows = [...FINISHED, 'rules:done']
    expect(after(['rules'], rows, synced)).toBe(false)
    // The plan was read, and has read the rules when it has run again after the sync.
    const planned = [...rows, 'plan:done reads=rules:r4', 'gitOut:done reads=plan:r5']
    expect(after(['rules'], [...planned, 'draft:done@gitOut', 'loop:done@gitOut'], synced)).toBe(
      true,
    )
  })
})

describe('a rerun that waits for the wrapper around it holds nobody back', () => {
  const definition = graph(
    { loop: ['box', 'asker'], box: ['writer'] },
    ...['planner>writer', 'writer>box', 'box>asker'],
  )
  const waits = (nodeId: string, ...texts: string[]) =>
    createRerunReach(definition, runs(...texts)).waitsForItsWrapper(nodeId)

  test('either of two wrappers may be over', () => {
    for (const status of ['exhausted', 'skipped']) {
      expect(waits('writer', 'loop:running', `box:${status}@loop`)).toBe(true)
      expect(waits('writer', `loop:${status}`, 'box:running@loop')).toBe(true)
    }
  })

  test('not when the wrapper has not started in this round, nor when there is none', () => {
    const once = ['planner:done', 'loop:running', 'box:exhausted@loop', 'writer:done@box']
    expect(waits('writer', ...once)).toBe(true)
    expect(waits('writer', ...once, 'asker:running@loop#1')).toBe(false)
    expect(waits('asker', ...once)).toBe(false)
    expect(waits('planner', ...once)).toBe(false)
  })

  // loop { box { writer } → asker }: the branch of the box was not taken in this round, or it has used up its own rounds.
  const LAST_ROUND = ['planner:done', 'loop:running', 'box:done@loop', 'writer:done@box']
  const inThisRound = (box: string) => [...LAST_ROUND, `box:${box}@loop#1`, 'asker:done@loop#1']

  test('the node behind it starts with it then', () => {
    expect(
      needARerun(definition, runs(...LAST_ROUND, 'asker:done@loop'), 'writer', 'asker'),
    ).toEqual(['writer'])
    for (const box of ['skipped', 'exhausted'])
      expect(needARerun(definition, runs(...inThisRound(box)), 'writer', 'asker'), box).toEqual([
        'asker',
        'writer',
      ])
  })

  // The writer waits for the planner, and the box has read it. But nobody comes to either of them.
  test.each([
    ['its branch was not taken', inThisRound('skipped')],
    [
      'it has used up its rounds when it was started again',
      [...inThisRound('done'), 'writer:done@box', 'box:exhausted@loop#1'],
    ],
  ])('the same when something before all of them runs again as well: %s', (_, rows) => {
    expect(needARerun(definition, runs(...rows), 'planner', 'writer', 'asker')).toEqual([
      'asker',
      'planner',
      'writer',
    ])
  })
})

/**
 * Those of the nodes that need a rerun of their own, in the order of their names. The runs have read what the workflow says,
 * unless they say themselves what they have read.
 */
const needARerun = (definition: WorkflowDefinition, rows: RunRow[], ...nodes: string[]) =>
  [...createRerunReach(definition, havingRead(definition, rows)).needARerun(new Set(nodes))].sort()

describe('who of a batch needs a rerun of its own', () => {
  /** Every node has run once, after all that is before it, and nothing since. */
  const allDone = (definition: WorkflowDefinition): string[] => {
    const { waitsFor } = createRerunReach(definition, [])
    const inOrder = [...definition.nodes].sort((a, b) => waitsFor(a.id).size - waitsFor(b.id).size)
    const around = new Map(
      definition.nodes.flatMap(({ id, nodeIds }) =>
        ((nodeIds ?? []) as string[]).map((member) => [member, id] as const),
      ),
    )
    const texts: string[] = []
    const run = (id: string): void => {
      const wrapper = around.get(id)
      texts.push(`${id}:done${wrapper === undefined ? '' : `@${wrapper}`}`)
      for (const member of inOrder) if (around.get(member.id) === id) run(member.id)
    }
    for (const { id } of inOrder) if (!around.has(id)) run(id)
    return texts
  }
  const both = (body: Parameters<typeof graph>[0], ...edges: string[]) => {
    const definition = graph(body, ...edges)
    return needARerun(definition, runs(...allDone(definition)), 'writer', 'asker')
  }

  test('not one behind another of them, however far', () => {
    expect(both({}, 'writer>asker')).toEqual(['writer'])
    expect(both({}, 'writer>judge', 'judge>asker')).toEqual(['writer'])
    expect(both({}, 'judge>writer', 'judge>asker')).toEqual(['asker', 'writer'])
  })

  // Behind a git wrapper it got a rerun of its own at first. That was a second one if one of its answers had been sent
  // alone before, and the batch was refused for it. And an agent that goes on in its session heard the answers only, not
  // what the wrapper hands over now.
  test('what is in a wrapper comes before the node behind the wrapper, though no edge says so', () => {
    expect(both({ git: ['writer'] }, 'git>asker')).toEqual(['writer'])
    expect(both({ loop: ['git'], git: ['writer'] }, 'loop>asker')).toEqual(['writer'])
    expect(both({ git: ['coder'] }, 'writer>coder', 'git>asker')).toEqual(['writer'])
    // The loop hands on what the judge says.
    expect(both({ loop: ['writer', 'judge'] }, 'judge>loop', 'loop>asker')).toEqual(['writer'])
    expect(both({ git: ['writer', 'asker'] })).toEqual(['asker', 'writer'])
  })

  // The agents have the numbers 0 to 5, and read only what comes from lower ones. A wrapper holds a row of them, and may be
  // in another one. Outside of it, what it hands over is read, and whoever reads for a node in it is that node or the wrapper.
  const agent = fc.integer({ min: 0, max: 5 })
  const row = fc.tuple(agent, agent).map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as const)
  const link = fc.record({ ends: row, intoTheWrapper: fc.boolean() })
  const batchOfThem = fc.uniqueArray(agent, { minLength: 2, maxLength: 4 })
  const drawnWith = (
    rows: readonly (readonly [number, number])[],
    links: readonly { ends: readonly [number, number]; intoTheWrapper: boolean }[],
    ...edges: string[]
  ) => {
    const wrappers: (readonly [string, number, number])[] = []
    for (const [from, to] of [...rows].sort((a, b) => b[1] - b[0] - (a[1] - a[0])))
      if (wrappers.every(([, a, b]) => to < a || b < from || (a <= from && to <= b)))
        wrappers.push([`${wrappers.length % 2 === 0 ? 'git' : 'loop'}${wrappers.length}`, from, to])
    const around = (node: number) =>
      wrappers.filter(([, from, to]) => from <= node && node <= to).map(([name]) => name)
    /** The outermost wrapper around one node that is not around the other as well, or the node. */
    const seenFrom = (node: number, other: number) =>
      around(node).find((name) => !around(other).includes(name)) ?? `a${node}`
    return graph(
      Object.fromEntries(
        wrappers.map(([name], index) => [
          name,
          [
            ...wrappers
              .slice(index + 1)
              .flatMap(([inner, from]) =>
                around(from)[around(from).indexOf(inner) - 1] === name ? [inner] : [],
              ),
            ...[0, 1, 2, 3, 4, 5]
              .filter((node) => around(node).at(-1) === name)
              .map((node) => `a${node}`),
          ],
        ]),
      ),
      ...links
        .filter(({ ends: [from, to] }) => from !== to)
        .map(
          ({ ends: [from, to], intoTheWrapper }) =>
            `${seenFrom(from, to)}>${intoTheWrapper ? seenFrom(to, from) : `a${to}`}`,
        ),
      ...edges,
    )
  }
  test('in a task whose workflow nobody has changed, the canvas tells it: those with nobody of the batch before them', () => {
    fc.assert(
      fc.property(
        fc.array(row, { maxLength: 3 }),
        fc.array(link, { maxLength: 9 }),
        batchOfThem,
        (rows, links, batch) => {
          const definition = drawnWith(rows, links)
          const nodes = batch.map((node) => `a${node}`).sort()
          const { waitsFor } = createRerunReach(definition, [])
          expect(needARerun(definition, runs(...allDone(definition)), ...nodes)).toEqual(
            nodes.filter((node) => !nodes.some((other) => waitsFor(node).has(other))),
          )
        },
      ),
      { numRuns: 500 },
    )
  })

  // It keeps no record of what it has read from the wrapper. As long as the wrapper is open, nothing before that starts it
  // again, and its answer would wait for good. One that has finished starts over, with everything in it.
  test('a node that reads an input of the wrapper around it: only while that is open', () => {
    const takesAnInput = graph({ git: ['asker'] }, 'writer>git', 'git>asker')
    const around = (status: string) => runs('writer:done', `git:${status}`, 'asker:done@git')
    expect(needARerun(takesAnInput, around('running'), 'writer', 'asker')).toEqual([
      'asker',
      'writer',
    ])
    expect(needARerun(takesAnInput, around('done'), 'writer', 'asker')).toEqual(['writer'])
    const readsItself = graph({ git: ['asker'] }, 'writer>git', 'writer>asker')
    for (const status of ['running', 'done'])
      expect(needARerun(readsItself, around(status), 'writer', 'asker'), status).toEqual(['writer'])
  })

  test('what is still to run, but behind none of them, does not follow them', () => {
    const definition = graph({}, 'writer>asker', 'helper>other')
    for (const status of ['pending', 'failed'])
      expect(
        needARerun(
          definition,
          runs('writer:done', 'asker:done', `helper:${status}`),
          ...['writer', 'asker', 'helper'],
        ),
        status,
      ).toEqual(['helper', 'writer'])
  })

  // Until its sixth version the format named what a review reads in a field of the review, not with an edge.
  test('in a task of an older version, what a review reads comes before the node behind the review', () => {
    const agent = (id: string) => ({ id, kind: 'agent-single' })
    const old = {
      $schema_version: 3,
      inputs: [],
      nodes: [
        agent('writer'),
        { id: 'look', kind: 'review', inputSource: { nodeId: 'writer', portName: 'out' } },
        agent('asker'),
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'look', portName: 'approved_doc' },
          target: { nodeId: 'asker', portName: 'doc' },
        },
      ],
    }
    const read = parseDefinition(JSON.stringify(old))!
    const rows = runs('writer:done', 'look:done', 'asker:done')
    expect(needARerun(read, rows, 'asker', 'writer')).toEqual(['writer'])
  })

  describe('a sync has put one of them in front of the other', () => {
    // Before the sync, the rules were not there: planner → git { coder } → asker.
    const BODY = { git: ['coder'] }
    const EDGES = ['planner>coder', 'git>asker']
    const FINISHED = ['planner:done', 'git:done', 'coder:done@git', 'asker:done', 'rules:done']
    const synced = (edges: string[], texts: string[], ...nodes: string[]) =>
      needARerun(
        graph(BODY, ...EDGES, ...edges),
        havingRead(graph(BODY, ...EDGES), runs(...FINISHED, ...texts)),
        ...nodes,
      )

    test('nobody has read it by then, so nobody follows it: each needs its own', () => {
      expect(synced(['rules>coder'], [], 'rules', 'coder')).toEqual(['coder', 'rules'])
      expect(synced(['rules>coder'], [], 'rules', 'asker')).toEqual(['asker', 'rules'])
      // The one behind the wrapper does follow the one in it.
      expect(synced(['rules>coder'], [], 'rules', 'coder', 'asker')).toEqual(['coder', 'rules'])
      // It is in front of what everybody else has read, and that has not read it.
      expect(synced(['rules>planner'], [], 'rules', 'coder')).toEqual(['coder', 'rules'])
      expect(synced(['rules>planner'], [], 'rules', 'planner', 'asker')).toEqual([
        'planner',
        'rules',
      ])
    })

    test('only an edge is new: the same', () => {
      const alone = graph(BODY, 'planner>coder', 'planner>asker')
      const drawn = graph(BODY, 'planner>coder', 'planner>asker', 'git>asker')
      const rows = () => havingRead(alone, runs(...FINISHED.slice(0, 4)))
      expect(needARerun(drawn, rows(), 'coder', 'asker')).toEqual(['asker', 'coder'])
      expect(needARerun(drawn, rows(), 'planner', 'asker')).toEqual(['planner'])
    })

    test('whoever has run again since has read it, and follows', () => {
      const since = [
        'git:done reads=planner:r0,rules:r4',
        'coder:done@git reads=planner:r0,rules:r4',
      ]
      expect(synced(['rules>coder'], since, 'rules', 'coder')).toEqual(['rules'])
      expect(synced(['rules>coder'], [...since, 'asker:done'], 'rules', 'asker')).toEqual(['rules'])
    })

    // It waits for everything before it on the canvas, and runs then. There was nothing to rerun of one that has never run,
    // so the whole batch would be refused.
    test('what is still to run follows all the same, also behind one that does not', () => {
      const withMore = [...EDGES, 'rules>planner', 'asker>checker', 'checker>editor']
      const after = (...now: string[]) =>
        needARerun(
          graph(BODY, ...withMore),
          havingRead(graph(BODY, ...EDGES), runs(...FINISHED, ...now)),
          ...['rules', 'checker', 'editor'],
        )
      expect(after()).toEqual(['rules'])
      for (const status of ['pending', 'failed', 'interrupted', 'canceled'])
        expect(after(`checker:${status}`), status).toEqual(['rules'])
      // One that has run, is at work or waits for its answer needs one.
      for (const status of ['done', 'running', 'awaiting_human', 'skipped'])
        expect(after(`checker:${status} reads=asker:r3`), status).toEqual(['checker', 'rules'])
      // What it has read is out of date: it runs again without a word.
      expect(after('checker:done reads=asker:r3', 'asker:done')).toEqual(['rules'])
    })

    // It ends after that, and whoever has read an earlier run of it follows. Nothing in it needs to run for that: a person may
    // still have to settle its merge.
    test('so does a wrapper that is open, and what is behind it', () => {
      for (const status of ['running', 'awaiting_human', 'awaiting_review']) {
        const open = [`git:${status}`, 'coder:done@git']
        expect(synced(['rules>coder'], open, 'rules', 'asker'), status).toEqual(['rules'])
      }
    })

    // A sync has turned the edge round: each is behind the other, by the canvas or by what it has read.
    test('nobody is left out for one that is left out for it', () => {
      const [was, is] = [graph({}, 'coder>asker'), graph({}, 'asker>coder')]
      const rows = () => havingRead(was, runs('coder:done', 'asker:done'))
      expect(needARerun(is, rows(), 'coder', 'asker')).toEqual(['asker', 'coder'])

      // The wrapper starts over for its new structure, and by the canvas the coder in it is behind the asker now.
      const [wrapped, turned] = [
        graph({ git: ['coder'] }, 'git>asker'),
        graph({ git: ['coder', 'more'] }, 'asker>coder'),
      ]
      const wrapper = () =>
        havingRead(wrapped, runs('git:done made=otherwise', 'coder:done@git', 'asker:done'))
      expect(needARerun(turned, wrapper(), 'coder', 'asker')).toEqual(['asker', 'coder'])
    })

    // The wrapper has not read the rules. It starts over for a rerun of either of its nodes, and the other one runs anew then,
    // behind the rules. Without any, nobody starts it: both questions were lost.
    test('one of two in a wrapper that starts over gets one, and never the one that has never run', () => {
      const was = graph({ git: ['coder', 'tester'] }, 'input>coder', 'input>tester', 'input>rules')
      const texts = ['rules:done', 'git:done made=otherwise', 'coder:done@git', 'tester:done@git']
      const needed = (is: WorkflowDefinition, ...nodes: string[]) =>
        needARerun(is, havingRead(was, runs(...texts)), ...nodes)

      const joined = graph({ git: ['coder', 'tester'] }, 'rules>coder', 'coder>tester')
      expect(needed(joined, 'rules', 'coder', 'tester')).toEqual(['rules', 'tester'])
      expect(needed(joined, 'tester', 'coder', 'rules')).toEqual(['coder', 'rules'])
      expect(needed(joined, 'rules', 'coder')).toEqual(['coder', 'rules'])

      const put = graph(
        { git: ['new', 'coder', 'tester'] },
        'rules>new',
        'new>coder',
        'rules>tester',
      )
      for (const inThisOrder of [
        ['rules', 'coder', 'new'],
        ['new', 'coder', 'rules'],
      ])
        expect(needed(put, ...inThisOrder)).toEqual(['coder', 'rules'])
    })

    // The asker has read the coder. The coder is to run again for the planner, and waits for the checker now, which has read
    // the asker.
    test('neither waits for the other: each gets its own, although each would bring the other along', () => {
      const was = graph({}, 'planner>coder', 'coder>asker', 'asker>checker')
      const is = graph({}, 'planner>coder', 'checker>coder', 'input>asker')
      const texts = ['planner:done', 'coder:done', 'asker:done', 'checker:done', 'planner:done']
      const rows = havingRead(was, runs(...texts))
      expect(needARerun(is, rows, 'coder', 'asker')).toEqual(['asker', 'coder'])
    })
  })

  // It has read the first one, or somebody who has, and would run again behind it. But it does not wait for it any more, and
  // should the first one fail, it would not run again at all. Its last run would count then, which has only asked something,
  // and whoever is behind it would start with that.
  describe('a sync has cut one of them off from the other: each needs its own', () => {
    const EDGES = ['planner>rules', 'rules>coder', 'coder>tester', 'tester>asker']
    const FINISHED = ['planner', 'rules', 'coder', 'tester', 'asker'].map((id) => `${id}:done`)
    const cutOff = (edges: string[], ...nodes: string[]) =>
      needARerun(
        graph({}, ...EDGES.filter((edge) => edge !== 'coder>tester'), ...edges),
        havingRead(graph({}, ...EDGES), runs(...FINISHED)),
        ...nodes,
      )

    test('also when it has more before it than the first one', () => {
      expect(cutOff([], 'coder', 'asker')).toEqual(['asker', 'coder'])
      expect(cutOff([], 'planner', 'asker')).toEqual(['asker', 'planner'])
      const more = ['input>one', 'one>two', 'two>three', 'three>tester']
      expect(cutOff(more, 'coder', 'asker')).toEqual(['asker', 'coder'])
    })

    test('those behind it follow it', () => {
      expect(cutOff([], 'coder', 'tester', 'asker')).toEqual(['coder', 'tester'])
    })

    // The asker waits for the coder again. It has read only the tester, and that one is cut off from the coder.
    test('and when it waits for the first one in another way, but has read it only over somebody who is cut off', () => {
      expect(cutOff(['coder>asker'], 'coder', 'asker')).toEqual(['asker', 'coder'])
      expect(cutOff(['coder>asker'], 'coder', 'tester', 'asker')).toEqual(['coder', 'tester'])
    })
  })

  // Agents with the numbers 0 to 6. Each had read some with lower numbers when the sync added edges, cut some and turned some.
  test('whatever a sync has done to the edges: who gets none waits for one that does, and runs by itself behind it', () => {
    type Edge = [from: number, to: number]
    const agent = fc.integer({ min: 0, max: 6 })
    const edge = fc
      .tuple(agent, agent)
      .filter(([a, b]) => a !== b)
      .map(([a, b]): Edge => [Math.min(a, b), Math.max(a, b)])
    const which = fc.array(fc.nat({ max: 8 }), { maxLength: 2 })
    const drawn = (edges: readonly Edge[]) =>
      graph(
        {},
        ...[0, 1, 2, 3, 4, 5, 6].map((id) => `input>a${id}`),
        ...edges.map(([from, to]) => `a${from}>a${to}`),
      )
    const goesRound = (edges: readonly Edge[]) => {
      const { waitsFor } = createRerunReach(drawn(edges), [])
      return edges.some(([from, to]) => waitsFor(`a${from}`).has(`a${to}`))
    }
    fc.assert(
      fc.property(
        fc.uniqueArray(edge, { maxLength: 9, selector: String }),
        fc.record({ cut: which, turned: which, added: fc.array(edge, { maxLength: 2 }) }),
        fc.uniqueArray(agent, { minLength: 2, maxLength: 4 }),
        (was, sync, batch) => {
          let is = was.filter((_, index) => !sync.cut.includes(index))
          for (const turned of sync.turned) {
            const next = is.map(
              ([from, to], index): Edge => (index === turned ? [to, from] : [from, to]),
            )
            if (!goesRound(next)) is = next
          }
          for (const added of sync.added) if (!goesRound([...is, added])) is.push(added)
          const definition = drawn(is)
          const rows = havingRead(drawn(was), runs(...allDone(drawn(was))))
          const reach = createRerunReach(definition, rows)
          const nodes = batch.map((id) => `a${id}`)
          const needed = reach.needARerun(new Set(nodes))
          const { nodes: again } = runsAgainAfter(needed, nodePlaces(definition, rows))
          for (const node of nodes.filter((other) => !needed.has(other))) {
            expect(again.has(node)).toBe(true)
            expect([...needed].some((other) => reach.waitsFor(node).has(other))).toBe(true)
          }
        },
      ),
      { numRuns: 500 },
    )
  })

  // The same with wrappers, which a sync has also drawn anew, and with a node that it has put in: that one has never run.
  test('whatever it has done to the wrappers: the same, and the order of the batch does not count for one that has never run', () => {
    const without = (definition: WorkflowDefinition, nodeId: string): WorkflowDefinition => ({
      ...definition,
      nodes: definition.nodes.flatMap((node) =>
        node.id === nodeId
          ? []
          : Array.isArray(node.nodeIds)
            ? [{ ...node, nodeIds: node.nodeIds.filter((member) => member !== nodeId) }]
            : [node],
      ),
      edges: definition.edges.filter(
        ({ source, target }) => source.nodeId !== nodeId && target.nodeId !== nodeId,
      ),
    })
    const all = [0, 1, 2, 3, 4, 5].map((id) => `input>a${id}`)
    fc.assert(
      fc.property(
        fc.record({
          rows: fc.array(row, { maxLength: 2 }),
          links: fc.array(link, { maxLength: 8 }),
        }),
        fc.record({
          rows: fc.option(fc.array(row, { maxLength: 2 })),
          cut: fc.array(fc.nat({ max: 7 }), { maxLength: 2 }),
          added: fc.array(link, { maxLength: 3 }),
          put: fc.option(agent),
        }),
        batchOfThem,
        ({ rows, links }, sync, batch) => {
          const left = links.filter((_, index) => !sync.cut.includes(index))
          const definition = drawnWith(sync.rows ?? rows, [...left, ...sync.added], ...all)
          const [drawn, isNew] = [drawnWith(rows, links, ...all), `a${sync.put}`]
          const was = without(drawn, isNew)
          const before = havingRead(was, runs(...allDone(was)))
          for (const run of before)
            if (/^(git|loop)/.test(run.nodeId))
              addProgress(run, { structure: wrapperStructure(was, run.nodeId) })
          const reach = createRerunReach(definition, before)
          const nodes = batch.map((node) => `a${node}`)
          const needed = reach.needARerun(new Set(nodes))
          const { nodes: again } = runsAgainAfter(needed, nodePlaces(definition, before))
          for (const node of nodes.filter((other) => !needed.has(other))) {
            expect(again.has(node)).toBe(true)
            expect([...needed].some((other) => reach.waitsFor(node).has(other))).toBe(true)
          }
          const turnedRound = reach.needARerun(new Set([...nodes].reverse()))
          expect(turnedRound.has(isNew)).toBe(needed.has(isNew))
        },
      ),
      { numRuns: 500 },
    )
  })

  describe('a wrapper around one of them starts over', () => {
    // planner → git { coder, tester } → asker; only the tester reads the planner.
    const definition = graph({ git: ['coder', 'tester'] }, 'planner>tester', 'git>asker')
    const FINISHED = ['planner:done', 'git:done', 'coder:done@git', 'tester:done@git', 'asker:done']

    test('everything in it runs anew, also what does not read the other one', () => {
      expect(needARerun(definition, runs(...FINISHED), 'planner', 'coder', 'asker')).toEqual([
        'planner',
      ])
    })

    test('not when it is open: it goes on in its round, and only what has read the other one follows', () => {
      const open = ['planner:done', 'git:running', ...FINISHED.slice(2, 4)]
      expect(needARerun(definition, runs(...open), 'planner', 'coder', 'tester')).toEqual([
        'coder',
        'planner',
      ])
    })

    // The tester has read it, and starts again. The wrapper goes on for that: it does not read the planner any more.
    test('not when a sync has cut what it had read: only what has read the other one itself follows', () => {
      const cut = graph({ git: ['coder', 'tester'] }, 'planner>other', 'git>asker')
      const rows = () => havingRead(definition, runs(...FINISHED))
      expect(needARerun(cut, rows(), 'planner', 'coder')).toEqual(['coder', 'planner'])
      expect(needARerun(cut, rows(), 'planner', 'tester')).toEqual(['planner', 'tester'])
    })

    test('it does so for the rerun itself, when a sync has changed it: that rerun is needed all the same', () => {
      const rows = runs(...FINISHED.map((text) => (text === 'git:done' ? `${text} made=so` : text)))
      expect(needARerun(definition, rows, 'coder')).toEqual(['coder'])
      expect(needARerun(definition, rows, 'coder', 'asker')).toEqual(['coder'])
    })
  })

  // The first versions did not write it down. The scheduler never takes such a run for out of date.
  test('nobody knows what the runs have read: nobody follows', () => {
    const definition = graph({ git: ['coder'] }, 'planner>coder', 'git>asker')
    const rows = runs('planner:done', 'git:done', 'coder:done@git', 'asker:done')
    const reach = createRerunReach(definition, rows)
    expect([...reach.needARerun(new Set(['planner', 'coder', 'asker']))].sort()).toEqual([
      ...['asker', 'coder', 'planner'],
    ])
  })
})
