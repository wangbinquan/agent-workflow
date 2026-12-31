// Before a question is sent, its card says what that does to the wrappers of the workflow: one that has finished goes on, or
// starts over, and one that is still open steps aside first. A person decides by it whether to give the question to that
// node at all: a wrapper that starts over costs a run of every node in it, and each review in it is asked again.
//
// The rules here belong to the scheduler. So the card must not say of a wrapper what the scheduler does not do: that it goes
// on when a node before it runs again first, that it has rounds left which it has not, or that it steps aside when it has
// nothing left to bring back. tests/question-dispatch-effects-board.test.ts has the same with tasks that really ran.
import { describe, expect, test } from 'bun:test'
import type {
  NodeRunStatus,
  WorkflowDefinition,
  WrapperStartsOver,
  WrapperWaitsFor,
} from '@agent-workflow/shared'

import type { TaskQuestionEntry } from '@/modules/collaboration/application/ports/taskQuestionBoard'
import { dispatchEffectsOf } from '@/modules/collaboration/application/questions/dispatchEffects'
import type { OtherQuestions } from '@/modules/task-execution/domain/rerunReach'
import { wrapperStructure } from '@/modules/task-execution/domain/wrapperBody'
import { wrapperExternalUpstreamSources } from '@/modules/task-execution/domain/wrapperGraph'
import type { OpenableWrapperRun } from '@/modules/task-execution/domain/wrapperOpening'
import { encodeWrapperProgress } from '@/modules/task-execution/domain/wrapperProgress'
import { createRerunReach, type NodeRunFactSnapshot } from '@/modules/task-execution/public/queries'

type LoopSettings = { readonly maxIterations?: number; readonly continueOnMaxIterations?: boolean }

/**
 * Wrappers as `name: [body]`, and the edges as `from>to`. `git…` is a git wrapper, `fan…` a fan-out, `loop…` a loop. Any
 * other name is an agent.
 */
function graph(
  wrappers: Readonly<Record<string, readonly string[]>>,
  edges: readonly string[] = [],
  loop: LoopSettings = { maxIterations: 3 },
): WorkflowDefinition {
  const ends = edges.map((edge) => edge.split('>') as [string, string])
  const names = new Set([
    ...Object.keys(wrappers),
    ...Object.values(wrappers).flat(),
    ...ends.flat(),
  ])
  const settingsOf = (id: string) =>
    id.startsWith('git')
      ? { kind: 'wrapper-git' }
      : id.startsWith('fan')
        ? { kind: 'wrapper-fanout' }
        : { kind: 'wrapper-loop', ...loop }
  return {
    $schema_version: 7,
    inputs: [],
    nodes: [...names].map((id) =>
      wrappers[id] === undefined
        ? { id, kind: 'agent-single' }
        : { id, ...settingsOf(id), nodeIds: wrappers[id] },
    ),
    edges: ends.map(([from, to]) => ({
      id: `${from}>${to}`,
      source: { nodeId: from, portName: 'out' },
      target: { nodeId: to, portName: 'doc' },
    })),
  } as unknown as WorkflowDefinition
}

const GOES_ON = 'wrapper-goes-on'
const HAS_ENDED: readonly string[] = ['done', 'skipped']

/** What a git or loop run keeps: the round of a loop, and what the wrapper looked like when its body was started. */
function progressOf(wrapperId: string, iteration: number, madeFor?: WorkflowDefinition): string {
  const kept = {
    ...(madeFor === undefined ? {} : { structure: wrapperStructure(madeFor, wrapperId) }),
    phase: 'inner-running' as const,
  }
  return encodeWrapperProgress(
    wrapperId.startsWith('loop')
      ? { kind: 'loop', iteration, ...kept }
      : { kind: 'git', baseline: 'c0ffee', ...kept },
  )
}

/** What a run has read: the last result by then of each node outside that it takes something from, or its body does. */
function readsOf(
  nodeId: string,
  definition: WorkflowDefinition,
  before: readonly OpenableWrapperRun[],
): string {
  const reads = [...wrapperExternalUpstreamSources(nodeId, definition)].flatMap((source) =>
    before.filter((row) => row.nodeId === source && HAS_ENDED.includes(row.status)).slice(-1),
  )
  return JSON.stringify(Object.fromEntries(reads.map((row) => [row.nodeId, row.id])))
}

/**
 * The runs of a task in the order they were made, as the scheduler leaves them:
 *
 * · `node:status`, and `node:status@wrapper` for one in the body of that wrapper; `@loop#2` in its third round, which the
 *   loop has come to then. The runs in another wrapper carry the round that this one is in.
 * · `wrapper+:status` goes on with the body of its run before.
 * · `node:status/merge` says how far its own merge is. A wrapper that is open has not merged anything yet.
 *
 * `madeFor`: the workflow as it was when the wrappers were started, and by it what each run has read. Without it the task is
 * from before that was kept.
 */
function runs(texts: readonly string[], madeFor?: WorkflowDefinition): OpenableWrapperRun[] {
  const rows: OpenableWrapperRun[] = []
  for (const [index, text] of texts.entries()) {
    const parts = /^(\w+)(\+?):(\w+)(?:\/([\w-]+))?(?:@(\w+)(?:#(\d))?)?$/.exec(text)
    if (parts === null) throw new Error(`cannot read ${text}`)
    const [, nodeId, goesOn, status, merge, wrapper, round] = parts as unknown as [
      string,
      string,
      string,
      string,
      string?,
      string?,
      string?,
    ]
    const around = rows.filter((row) => row.nodeId === wrapper && row.rerunCause !== GOES_ON).at(-1)
    if (wrapper !== undefined && around === undefined)
      throw new Error(`no run of ${wrapper} before ${text}`)
    const sameRound = wrapper?.startsWith('loop') === true ? undefined : around?.iteration
    const iteration = Number(round ?? sameRound ?? 0)
    if (round !== undefined)
      Object.assign(around!, { wrapperProgressJson: progressOf(wrapper!, iteration, madeFor) })
    // A fan-out has no folder of its own, so there is nothing to merge either.
    const hasFolder = /^(?:git|loop)/.test(nodeId)
    const before = goesOn === '' ? undefined : rows.filter((row) => row.nodeId === nodeId).at(-1)
    rows.push({
      id: `r${index}`,
      seq: index + 1,
      nodeId,
      status: status as NodeRunStatus,
      containerRunId: around?.id ?? null,
      iteration,
      parentNodeRunId: null,
      rerunCause: goesOn !== '' ? GOES_ON : hasFolder ? 'wrapper-init' : 'initial',
      mergeState:
        merge ?? (!hasFolder ? null : HAS_ENDED.includes(status) ? 'merged' : 'isolating'),
      supersededByReview: null,
      wrapperProgressJson:
        before?.wrapperProgressJson ?? (hasFolder ? progressOf(nodeId, 0, madeFor) : null),
      // One that has yet to begin has read nothing.
      consumedUpstreamRunsJson:
        madeFor === undefined || status === 'pending' ? null : readsOf(nodeId, madeFor, rows),
    })
  }
  return rows
}

type Others = { readonly [Kind in keyof OtherQuestions]?: readonly string[] }

/** What sending a question to a node does; `others`: what else there is to hear, for these nodes or runs. */
function sending(
  nodeId: string,
  definition: WorkflowDefinition,
  rows: readonly OpenableWrapperRun[],
  { sentAlong, heldBack, askingRunIds, canBeSent }: Others = {},
) {
  const reach = createRerunReach(definition, rows)
  return {
    goesOn: reach.goesOnAround(nodeId, {
      sentAlong: new Set(sentAlong),
      heldBack: new Set(heldBack),
      askingRunIds: new Set(askingRunIds),
      canBeSent: new Set(canBeSent),
    }),
    stepsAside: reach.stepsAsideFor(nodeId),
  }
}

/** Nothing but going on: no structure was changed, no loop has rounds left, nothing in front runs or has a question. */
const goingOn = (wrapperNodeId: string) => ({
  wrapperNodeId,
  startsOver: null,
  waitsFor: null,
  loops: [],
  startsOverWithOthers: null,
})
/** It starts over after a node before it has run, or once its structure was changed. */
const changed = (wrapperNodeId: string): WrapperStartsOver => ({
  wrapperNodeId,
  reason: 'structure-changed',
})
const waitsFor = (nodeId: string, wrapperNodeId = 'git'): WrapperWaitsFor => ({
  wrapperNodeId,
  reason: 'waits-for-node',
  nodeId,
})
const waitsForQuestionOf = (nodeId: string, wrapperNodeId = 'git'): WrapperWaitsFor => ({
  wrapperNodeId,
  reason: 'waits-for-question',
  nodeId,
})
const ranAgain = (nodeId: string, wrapperNodeId = 'git'): WrapperStartsOver => ({
  wrapperNodeId,
  reason: 'node-ran-again',
  nodeId,
})
const NOTHING = { goesOn: null, stepsAside: [] }

const IN_GIT = graph({ git: ['writer'] }, ['planner>writer', 'git>asker'])
const FINISHED = ['planner:done', 'git:done', 'writer:done@git', 'asker:done']

describe('the wrapper that goes on', () => {
  test('it is the finished one around the node; a node outside of all wrappers has none', () => {
    const rows = runs(FINISHED, IN_GIT)
    expect(sending('writer', IN_GIT, rows)).toEqual({ goesOn: goingOn('git'), stepsAside: [] })
    expect(sending('planner', IN_GIT, rows)).toEqual(NOTHING)
    expect(sending('asker', IN_GIT, rows)).toEqual(NOTHING)
  })

  test('a wrapper that is still open just goes on with its work: nothing is said of it', () => {
    for (const status of [
      'pending',
      'running',
      'awaiting_human',
      'awaiting_review',
      'interrupted',
      'canceled',
    ]) {
      const rows = runs(['planner:done', `git:${status}`, 'writer:done@git'], IN_GIT)
      expect(sending('writer', IN_GIT, rows).goesOn, status).toBeNull()
    }
  })

  test('a wrapper that failed has not finished, not even when it had finished once and was going on', () => {
    const failed = ['planner:done', 'git:failed', 'writer:done@git']
    expect(sending('writer', IN_GIT, runs(failed, IN_GIT)).goesOn).toBeNull()
    const goingOnFailed = [...FINISHED, 'git+:failed']
    expect(sending('writer', IN_GIT, runs(goingOnFailed, IN_GIT)).goesOn).toBeNull()
  })

  test('its newest run counts: finished after a failure, and failed after it had finished', () => {
    const [failed, done] = [
      ['git:failed', 'writer:done@git'],
      ['git:done', 'writer:done@git'],
    ]
    const after = (...texts: string[]) =>
      sending('writer', IN_GIT, runs(['planner:done', ...texts], IN_GIT)).goesOn
    expect(after(...failed, ...done)).toEqual(goingOn('git'))
    expect(after(...done, ...failed)).toBeNull()
  })

  test('several wrappers have finished: the outermost is named, for it is the one that people see at the top', () => {
    const nested = graph({ gitOut: ['git'], git: ['writer'] })
    const rows = runs(['gitOut:done', 'git:done@gitOut', 'writer:done@git'], nested)
    expect(sending('writer', nested, rows).goesOn).toEqual(goingOn('gitOut'))
  })

  test('the outermost of them in a loop that is open: the loop has not finished, so it is not named', () => {
    const nested = graph({ loop: ['git'], git: ['writer'] })
    const rows = runs(['loop:awaiting_human', 'git:done@loop#1', 'writer:done@git'], nested)
    expect(sending('writer', nested, rows).goesOn).toEqual(goingOn('git'))
  })

  test('one that has gone on before does so again, with all that is in the body of its first run', () => {
    const nested = graph({ gitOut: ['loop'], loop: ['writer'] })
    const texts = ['gitOut:done', 'loop:done@gitOut', 'writer:done@loop#0', 'gitOut+:done']
    const rows = runs(texts, nested)
    expect(sending('writer', nested, rows).goesOn).toMatchObject({
      wrapperNodeId: 'gitOut',
      loops: [{ wrapperNodeId: 'loop' }],
    })
  })

  // Such a card is on the board when the task has gone on since the question was given to the node.
  test('nothing goes on where the rerun is not reached', () => {
    const shards = graph({ git: ['fan'], fan: ['writer'] })
    const inFanOut = runs(['git:done', 'fan:done@git', 'writer:done@fan'], shards)
    expect(sending('writer', shards, inFanOut).goesOn, 'in a fan-out').toBeNull()

    const nested = graph({ gitOut: ['git'], git: ['writer'] })
    const notTaken = runs(['gitOut:done', 'git:skipped@gitOut'], nested)
    expect(sending('writer', nested, notTaken).goesOn, 'the branch was not taken').toBeNull()

    const inLoop = graph({ loop: ['git'], git: ['writer'] })
    const usedUp = runs(['loop:exhausted', 'git:done@loop#2', 'writer:done@git'], inLoop)
    expect(sending('writer', inLoop, usedUp).goesOn, 'the loop has used up its rounds').toBeNull()
  })
})

describe('the rounds that a finished loop may still go', () => {
  /** A loop that has ended with this round, which is its first one for `0`. */
  const left = (settings: LoopSettings, round: number) => {
    const definition = graph({ loop: ['writer'] }, [], settings)
    const rows = runs(['loop:done', `writer:done@loop#${round}`], definition)
    return sending('writer', definition, rows).goesOn?.loops
  }
  const rounds = (moreRounds: number) => [{ wrapperNodeId: 'loop', moreRounds }]

  test('it counts anew from the round that it had ended with, so where that was makes no difference', () => {
    expect(left({ maxIterations: 3 }, 0)).toEqual(rounds(2))
    expect(left({ maxIterations: 3 }, 2)).toEqual(rounds(2))
    expect(left({ maxIterations: 5 }, 1)).toEqual(rounds(4))
  })

  test('one that may end with its rounds used up gets no new ones: only what was left of them', () => {
    const settings = { maxIterations: 3, continueOnMaxIterations: true }
    expect(left(settings, 0)).toEqual(rounds(2))
    expect(left(settings, 1)).toEqual(rounds(1))
  })

  test('a loop that has none left is not mentioned: “up to 0 more rounds” says nothing', () => {
    expect(left({ maxIterations: 1 }, 0)).toEqual([])
    const settings = { maxIterations: 3, continueOnMaxIterations: true }
    expect(left(settings, 2)).toEqual([])
    // It went on once, in the round after its last one, or its limit was lowered since.
    expect(left(settings, 4)).toEqual([])
  })

  test('one that has gone on before counts from where that run ended', () => {
    const settings = { maxIterations: 4, continueOnMaxIterations: true }
    const definition = graph({ loop: ['writer'] }, [], settings)
    const rows = runs(['loop:done', 'writer:done@loop#1', 'loop+:done'], definition)
    // Its last run has come one round further.
    Object.assign(rows.at(-1)!, { wrapperProgressJson: progressOf('loop', 2, definition) })
    expect(sending('writer', definition, rows).goesOn?.loops).toEqual(rounds(1))
  })

  test('every finished loop around the node has its own, the outermost first; an open one is left out', () => {
    const definition = graph({ loopOut: ['loopMid'], loopMid: ['loopIn'], loopIn: ['writer'] })
    const inside = ['loopMid:done@loopOut#0', 'loopIn:done@loopMid#1', 'writer:done@loopIn#0']
    const names = (outer: string) =>
      sending(
        'writer',
        definition,
        runs([`loopOut:${outer}`, ...inside], definition),
      ).goesOn?.loops.map(({ wrapperNodeId }) => wrapperNodeId)
    expect(names('done')).toEqual(['loopOut', 'loopMid', 'loopIn'])
    expect(names('awaiting_human')).toEqual(['loopMid', 'loopIn'])
  })

  test('a loop that does not say how often it may go round is not mentioned', () => {
    expect(left({}, 0)).toEqual([])
  })
})

describe('a workflow sync has changed the structure of a wrapper that had finished', () => {
  const LAYERS = { loopOut: ['loopMid'], loopMid: ['loopIn'], loopIn: ['writer'] }
  const FINISHED_LAYERS = [
    'loopOut:done',
    'loopMid:done@loopOut#0',
    'loopIn:done@loopMid#0',
    'writer:done@loopIn#0',
  ]
  /** The workflow now, with one node more in some of the wrappers. */
  const now = (...changed: (keyof typeof LAYERS)[]) =>
    graph(
      Object.fromEntries(
        Object.entries(LAYERS).map(([id, body]) => [
          id,
          (changed as string[]).includes(id) ? [...body, `${id}Checker`] : body,
        ]),
      ),
    )
  const said = (definition: WorkflowDefinition, rows = runs(FINISHED_LAYERS, graph(LAYERS))) => {
    const goesOn = sending('writer', definition, rows).goesOn
    return {
      wrapper: goesOn?.wrapperNodeId,
      startsOver: goesOn?.startsOver,
      loops: goesOn?.loops.map(({ wrapperNodeId }) => wrapperNodeId),
    }
  }

  test('no wrapper was changed: none starts over', () => {
    const loops = ['loopOut', 'loopMid', 'loopIn']
    expect(said(now())).toEqual({ wrapper: 'loopOut', startsOver: null, loops })
  })

  test('that one starts over, and with it all that is in it: only the loops around it count on', () => {
    expect(said(now('loopOut'))).toEqual({
      wrapper: 'loopOut',
      startsOver: changed('loopOut'),
      loops: [],
    })
    expect(said(now('loopMid'))).toEqual({
      wrapper: 'loopOut',
      startsOver: changed('loopMid'),
      loops: ['loopOut'],
    })
  })

  test('several were changed: the outermost is named, the others start over with it', () => {
    expect(said(now('loopIn', 'loopMid')).startsOver).toEqual(changed('loopMid'))
  })

  test('a run from before the structure was written down counts as unchanged, as it does when it is started', () => {
    expect(said(now('loopMid'), runs(FINISHED_LAYERS)).startsOver).toBeNull()
  })

  // Somebody who reads that the planner ran again would look for the edge.
  test('the same sync has cut an edge into it: what came in there ran again since, and is not the reason', () => {
    const before = graph({ git: ['writer'] }, ['planner>writer'])
    const after = graph({ git: ['writer', 'checker'] }, ['planner>other'])
    const rows = runs(['planner:done', 'git:done', 'writer:done@git', 'planner:done'], before)
    expect(sending('writer', before, rows).goesOn?.startsOver).toEqual(ranAgain('planner'))
    expect(sending('writer', after, rows).goesOn?.startsOver).toEqual(changed('git'))
  })
})

/** desk → planner → git { drafter → writer } → asker, and the notes, from a loop of their own, go straight to the writer. */
const WITH_NOTES = graph({ git: ['drafter', 'writer'], loopNotes: ['notes'] }, [
  'desk>planner',
  'planner>drafter',
  'drafter>writer',
  'loopNotes>writer',
  'git>asker',
])
const ALL_DONE = [
  'desk:done',
  'planner:done',
  'loopNotes:done',
  'notes:done@loopNotes#0',
  'git:done',
  'drafter:done@git',
  'writer:done@git',
  'asker:done',
]

/** plan → gitOut { draft → loop { write → git { check } } → gitLast { last } } → asker */
const LAYERS = {
  gitOut: ['draft', 'loop', 'gitLast'],
  loop: ['write', 'git'],
  git: ['check'],
  gitLast: ['last'],
}
const LAYERS_EDGES = ['plan>gitOut', 'draft>loop', 'write>git', 'loop>gitLast', 'gitOut>asker']
const ALL_LAYERS_DONE = [
  ...['plan:done', 'gitOut:done', 'draft:done@gitOut', 'loop:done@gitOut'],
  ...['write:done@loop#1', 'git:done@loop#1', 'check:done@git'],
  ...['gitLast:done@gitOut', 'last:done@gitLast', 'asker:done'],
]

describe('another question that is not sent yet is for a node in front of the wrapper, and holds nobody back', () => {
  const rows = runs(ALL_DONE, WITH_NOTES)
  const together = (...canBeSent: string[]) =>
    sending('writer', WITH_NOTES, rows, { canBeSent }).goesOn?.startsOverWithOthers

  test('sent together, the wrapper starts over: from right before it, from further up, from another wrapper', () => {
    expect(together('planner')).toBe('git')
    expect(together('desk')).toBe('git')
    expect(together('notes')).toBe('git')
  })

  test('not for a question to a node in the same wrapper, though it is before the node, nor for one behind it', () => {
    expect(together()).toBeNull()
    expect(together('drafter')).toBeNull()
    expect(together('asker')).toBeNull()
  })

  // Then the wrapper at the top goes on, but not as the card says it: a part of it is done once more.
  describe('it is in a wrapper with it, in front of a finished one inside', () => {
    const layers = (now = graph(LAYERS, LAYERS_EDGES), texts = ALL_LAYERS_DONE) => {
      const ranWith = runs(texts, graph(LAYERS, LAYERS_EDGES))
      return (...canBeSent: string[]) =>
        sending('check', now, ranWith, { canBeSent }).goesOn?.startsOverWithOthers
    }

    test('the outermost of those that start over is named', () => {
      const names = layers()
      expect(names('draft')).toBe('loop')
      expect(names('write')).toBe('git')
      expect(names('write', 'draft')).toBe('loop')
      expect(names('draft', 'plan')).toBe('gitOut')
      expect(names('last')).toBeNull()
    })

    test('an open one only goes on, whatever is in front of it', () => {
      const names = layers(undefined, ['plan:done', 'gitOut:running', ...ALL_LAYERS_DONE.slice(2)])
      expect(names('plan')).toBeNull()
      expect(names('draft')).toBe('loop')
    })

    test('nothing more is said of one that a sync has changed, nor of what is in it: that starts over anyway', () => {
      const withMore = graph({ ...LAYERS, loop: [...LAYERS.loop, 'more'] }, LAYERS_EDGES)
      expect(layers(withMore)('draft', 'write')).toBeNull()
      expect(layers(withMore)('plan')).toBe('gitOut')
    })
  })
})

// The wrapper waits for that node then, however the person sends the questions. A card that says “goes on” there is wrong.
describe('a node in front of the wrapper runs again first, whatever else is sent', () => {
  const said = (others: Others, now: readonly string[] = []) =>
    sending('writer', WITH_NOTES, runs([...ALL_DONE, ...now], WITH_NOTES), others).goesOn

  test('it has a question that holds it back: the wrapper waits for that one and starts over, and no choice is offered', () => {
    for (const nodeId of ['planner', 'desk', 'notes'])
      expect(said({ heldBack: [nodeId], canBeSent: [nodeId] }), nodeId).toEqual({
        ...goingOn('git'),
        startsOver: waitsForQuestionOf(nodeId),
      })
  })

  test('it gets something with this very question, as who asked does: the same, and nothing is left to be sent', () => {
    expect(said({ sentAlong: ['planner'] })?.startsOver).toEqual(waitsFor('planner'))
  })

  test('it has asked something itself and has no answer yet, which only its newest run can wait for', () => {
    const [asked, again] = ['r8', 'r9']
    expect(said({ askingRunIds: [asked] }, ['planner:done'])?.startsOver).toEqual(
      waitsForQuestionOf('planner'),
    )
    expect(said({ askingRunIds: [asked] }, ['planner:done', 'planner:done'])?.startsOver).toEqual(
      ranAgain('planner'),
    )
    // Its question is the one that somebody gave to the writer: that is about to be sent.
    expect(
      said({ askingRunIds: [again], sentAlong: ['planner'] }, ['planner:done', 'planner:done'])
        ?.startsOver,
    ).toEqual(waitsFor('planner'))
  })

  test('it is at work, waits, was cut short, or has not brought back what it did: nobody has to send anything for that', () => {
    for (const state of [
      'pending',
      'running',
      'awaiting_human',
      'awaiting_review',
      'interrupted',
      'canceled',
      'failed',
      'done/pending-merge',
      'done/conflict-human',
    ])
      expect(said({}, [`planner:${state}`])?.startsOver, state).toEqual(waitsFor('planner'))
  })

  test('a finished wrapper in front goes on itself: this one waits for it', () => {
    expect(said({}, ['notes:pending@loopNotes#0'])?.startsOver).toEqual(waitsFor('loopNotes'))
  })

  // The wrapper waited for a question to another node, or the task stopped in this very moment.
  test('it has run again already: the wrapper has read what is out of date, and starts over although nothing is waited for', () => {
    for (const state of ['done', 'done/merged', 'skipped'])
      expect(said({}, [`planner:${state}`]), state).toEqual({
        ...goingOn('git'),
        startsOver: ranAgain('planner'),
      })
    const theirs = ['loopNotes:done', 'notes:done@loopNotes#0']
    expect(said({}, ['planner:done', ...theirs])?.startsOver).toEqual(ranAgain('loopNotes'))
    // What has gone on since has read it.
    expect(said({}, ['planner:done', 'git+:done'])).toEqual(goingOn('git'))
  })

  test('a node further up has run again, and the one after it has yet to follow: the wrapper waits for that one', () => {
    expect(said({}, ['desk:done'])?.startsOver).toEqual(waitsFor('planner'))
    expect(said({}, ['desk:done', 'planner:done'])?.startsOver).toEqual(ranAgain('planner'))
    // Its branch was not taken: that is looked at again as well.
    const rows = runs(
      ['desk:done', 'planner:skipped', ...ALL_DONE.slice(2), 'desk:done'],
      WITH_NOTES,
    )
    expect(sending('writer', WITH_NOTES, rows).goesOn?.startsOver).toEqual(waitsFor('planner'))
  })

  // The card said that the wrapper starts over for it. The wrapper has not read it, so it goes on, and only waits (seen on
  // 2026-12-30 with a node that a sync had put in front of a finished git wrapper).
  describe('a sync has put the node there since: the wrapper has not read it, and goes on behind it', () => {
    const ALL_EDGES = WITH_NOTES.edges.map(({ id }) => id)
    const BODIES = { git: ['drafter', 'writer'], loopNotes: ['notes'] }
    // Both the planner, which the wrapper has read, and a node in the wrapper read it from now on.
    const later = graph(BODIES, [...ALL_EDGES, 'more>planner', 'more>drafter'])
    const card = (others: Others, now: readonly string[] = [], definition = later) =>
      sending('writer', definition, runs([...ALL_DONE, ...now], WITH_NOTES), others).goesOn

    test('it is still to run, for the first time or once more: the wrapper waits for it', () => {
      expect(card({})).toEqual({ ...goingOn('git'), waitsFor: waitsFor('more') })
      for (const state of ['pending', 'running', 'awaiting_human', 'failed', 'done/pending-merge'])
        expect(card({}, [`more:${state}`]), state).toEqual({
          ...goingOn('git'),
          waitsFor: waitsFor('more'),
        })
      expect(card({ sentAlong: ['more'] }, ['more:done'])?.waitsFor).toEqual(waitsFor('more'))
    })

    test('it has a question that holds it back: the wrapper waits for that one', () => {
      expect(card({ heldBack: ['more'], canBeSent: ['more'] }, ['more:done'])).toEqual({
        ...goingOn('git'),
        waitsFor: waitsForQuestionOf('more'),
      })
    })

    test('it has run and has no question: nothing is waited for, and it makes no difference what is sent to it', () => {
      expect(card({}, ['more:done'])).toEqual(goingOn('git'))
      expect(card({ canBeSent: ['more'] }, ['more:done'])).toEqual(goingOn('git'))
    })

    test('one that the wrapper has read is still to run as well: it starts over, and that is all there is to say', () => {
      expect(card({}, ['planner:running'])).toEqual({
        ...goingOn('git'),
        startsOver: waitsFor('planner'),
      })
      // The planner has read it by now, and that is something the wrapper had read before.
      expect(card({}, ['more:done', 'planner:done'])).toEqual({
        ...goingOn('git'),
        startsOver: ranAgain('planner'),
      })
    })

    test('the same sync has changed the wrapper itself: it starts over, and waits for the node until then', () => {
      const changedToo = graph({ ...BODIES, git: ['drafter', 'writer', 'checker'] }, [
        ...ALL_EDGES,
        'more>drafter',
      ])
      expect(card({}, [], changedToo)?.startsOver).toEqual(waitsFor('more'))
      expect(card({}, ['more:done'], changedToo)?.startsOver).toEqual(changed('git'))
    })

    test('what is entered at the launch has no run then, and is not waited for', () => {
      const withInput = {
        ...later,
        nodes: later.nodes.map((node) =>
          node.id === 'more' ? { id: 'more', kind: 'input' } : node,
        ),
      } as unknown as WorkflowDefinition
      expect(card({}, [], withInput)).toEqual(goingOn('git'))
    })

    test('it is before the outer one of two finished wrappers: that one is named, and both go on', () => {
      const nested = (...edges: string[]) =>
        graph({ gitOut: ['drafter', 'git'], git: ['writer'] }, ['drafter>git', ...edges])
      const rows = runs(['gitOut:done', 'drafter:done@gitOut', 'git:done@gitOut'], nested())
      expect(sending('writer', nested('more>drafter'), rows).goesOn).toEqual({
        ...goingOn('gitOut'),
        waitsFor: waitsFor('more', 'gitOut'),
      })
    })
  })

  // The wrapper was not made of that edge: it led to a node in it.
  test('nor does one that a sync has cut off since', () => {
    const cutOff = graph(
      { git: ['drafter', 'writer'], loopNotes: ['notes'] },
      WITH_NOTES.edges.map(({ id }) => id).filter((id) => !id.startsWith('planner>')),
    )
    const rows = runs([...ALL_DONE, 'planner:done'], WITH_NOTES)
    expect(sending('writer', WITH_NOTES, rows).goesOn?.startsOver).toEqual(ranAgain('planner'))
    expect(sending('writer', cutOff, rows).goesOn).toEqual(goingOn('git'))
  })

  // The loop has the wrapper in it, and the node is outside: it has no run where the wrapper has its own.
  describe('the wrapper is in a loop that is still open, and the node is before that loop', () => {
    const start = ['planner:done', 'loop:awaiting_human']
    const straight = graph({ loop: ['git'], git: ['writer'] }, ['planner>writer'])
    const over = graph({ loop: ['drafter', 'git'], git: ['writer'] }, [
      'planner>drafter',
      'drafter>writer',
    ])
    const inLoop = (definition: WorkflowDefinition, ...now: readonly string[]) => {
      const drafter = definition === over ? ['drafter:done@loop#1'] : []
      const texts = [...start, ...drafter, 'git:done@loop#1', 'writer:done@git', ...now]
      return sending('writer', definition, runs(texts, definition)).goesOn?.startsOver
    }

    test('it runs again first, also when only a node in the loop reads it', () => {
      for (const definition of [straight, over]) {
        expect(inLoop(definition)).toBeNull()
        for (const state of ['running', 'awaiting_review', 'failed'])
          expect(inLoop(definition, `planner:${state}`), state).toEqual(waitsFor('planner'))
      }
    })

    test('it has run again: the wrapper starts over, once what is between them has followed', () => {
      expect(inLoop(straight, 'planner:done')).toEqual(ranAgain('planner'))
      expect(inLoop(over, 'planner:done')).toEqual(waitsFor('drafter'))
      expect(inLoop(over, 'planner:done', 'drafter:done@loop#1')).toEqual(ranAgain('drafter'))
    })
  })

  test('a node beside the one that was asked, or behind the wrapper, does not make the wrapper start over', () => {
    for (const nodeId of ['drafter', 'asker'])
      expect(said({ heldBack: [nodeId], sentAlong: [nodeId] }), nodeId).toEqual(goingOn('git'))
    expect(said({}, ['asker:pending'])).toEqual(goingOn('git'))
  })

  test('for several reasons at once, the one that a person can do something about is said', () => {
    const others = { heldBack: ['planner'], sentAlong: ['desk'] }
    expect(said(others, ['desk:running'])?.startsOver).toEqual(waitsForQuestionOf('planner'))
    const withMore = graph({ git: ['drafter', 'writer', 'more'], loopNotes: ['notes'] }, [
      ...WITH_NOTES.edges.map(({ id }) => id),
    ])
    const now = (state: string, others?: Others) =>
      sending('writer', withMore, runs([...ALL_DONE, `planner:${state}`], WITH_NOTES), others)
    expect(now('running').goesOn?.startsOver).toEqual(waitsFor('planner'))
    expect(now('done').goesOn?.startsOver).toEqual(ranAgain('planner'))
    expect(now('done', { heldBack: ['desk'] }).goesOn?.startsOver).toEqual(
      waitsForQuestionOf('desk'),
    )
  })

  test('several nodes in front: the one that the workflow lists first is named, not the nearest', () => {
    expect(said({ heldBack: ['planner', 'desk'] })?.startsOver).toEqual(waitsForQuestionOf('desk'))
    expect(said({ sentAlong: ['planner', 'desk'] })?.startsOver).toEqual(waitsFor('desk'))
  })

  describe('several wrappers around the node have finished', () => {
    const layers = graph(LAYERS, LAYERS_EDGES)
    const inside = (others: Others, now: readonly string[] = []) =>
      sending('check', layers, runs([...ALL_LAYERS_DONE, ...now], layers), others).goesOn

    test('the outer ones go on, with their rounds; the one that the node is before starts over, and so does all in it', () => {
      expect(inside({ heldBack: ['draft'] })).toEqual({
        wrapperNodeId: 'gitOut',
        startsOver: waitsForQuestionOf('draft', 'loop'),
        waitsFor: null,
        loops: [],
        startsOverWithOthers: null,
      })
      expect(inside({ sentAlong: ['write'] })).toEqual({
        wrapperNodeId: 'gitOut',
        startsOver: waitsFor('write', 'git'),
        waitsFor: null,
        loops: [{ wrapperNodeId: 'loop', moreRounds: 2 }],
        startsOverWithOthers: null,
      })
      expect(inside({ heldBack: ['plan'] })).toEqual({
        ...goingOn('gitOut'),
        startsOver: waitsForQuestionOf('plan', 'gitOut'),
      })
    })

    test('the outermost is said, whatever the reasons further in', () => {
      const others = { heldBack: ['write'], sentAlong: ['draft'] }
      expect(inside(others)?.startsOver).toEqual(waitsFor('draft', 'loop'))
    })

    test('a question that holds nobody back still makes a difference for those further out', () => {
      expect(inside({ heldBack: ['write'], canBeSent: ['write', 'plan'] })).toMatchObject({
        startsOver: waitsForQuestionOf('write', 'git'),
        startsOverWithOthers: 'gitOut',
      })
    })

    test('a run that an earlier round or an earlier body was left with says nothing about now', () => {
      const inTheFirstRound = ALL_LAYERS_DONE.flatMap((run) =>
        run === 'write:done@loop#1' ? ['write:canceled@loop#0', run] : [run],
      )
      const inABody = ['gitOut:canceled', 'draft:canceled@gitOut', ...ALL_LAYERS_DONE]
      for (const texts of [inTheFirstRound, inABody])
        expect(sending('check', layers, runs(texts, layers)).goesOn?.startsOver).toBeNull()
    })
  })
})

describe('the open wrappers that step aside', () => {
  const BEHIND = graph({ git: ['writer'], gitDesk: ['asker'] }, ['git>asker'])
  const desk = (...now: string[]) =>
    runs(['git:done', 'writer:done@git', ...now, 'asker:done@gitDesk'], BEHIND)

  test('an open one behind the finished wrapper that the node is in', () => {
    expect(sending('writer', BEHIND, desk('gitDesk:awaiting_human'))).toEqual({
      goesOn: goingOn('git'),
      stepsAside: ['gitDesk'],
    })
  })

  test('whatever it is doing or waiting for, as long as it has something that is not brought back', () => {
    for (const state of [
      'running',
      'awaiting_human',
      'awaiting_review',
      'interrupted',
      'canceled',
      'pending',
      'awaiting_human/conflict-human',
      'interrupted/pending-merge',
      // It waits for a person since it has gone on after it had stood aside.
      'awaiting_human/merged',
    ]) {
      const rows = desk(`gitDesk:${state}`)
      expect(sending('writer', BEHIND, rows).stepsAside, state).toEqual(['gitDesk'])
    }
  })

  test('not one that has stood aside already, not one that is over, and not one that starts anew anyway', () => {
    for (const state of [
      'pending/merged',
      'interrupted/merged',
      'done',
      'skipped',
      'exhausted',
      'failed',
      'canceled/abandoned',
    ]) {
      const rows = desk(`gitDesk:${state}`)
      expect(sending('writer', BEHIND, rows).stepsAside, state).toEqual([])
    }
  })

  test('not one that a review has sent back: it starts anew', () => {
    const rows = desk('gitDesk:awaiting_human')
    Object.assign(rows.find(({ nodeId }) => nodeId === 'gitDesk')!, {
      status: 'canceled',
      supersededByReview: 'rejected',
    })
    expect(sending('writer', BEHIND, rows).stepsAside).toEqual([])
  })

  test('only those behind the node, over any number of steps; one beside it or before it stays as it is', () => {
    const definition = graph(
      { gitFar: ['asker'], loopToo: ['checker'], gitBeside: ['other'], gitBefore: ['first'] },
      ['gitBefore>writer', 'writer>editor', 'editor>asker', 'writer>checker'],
    )
    const open = (...ids: string[]) => ids.map((id) => `${id}:awaiting_human`)
    const rows = runs(
      ['writer:done', 'editor:done', ...open('gitFar', 'loopToo', 'gitBeside', 'gitBefore')],
      definition,
    )
    expect([...sending('writer', definition, rows).stepsAside].sort()).toEqual([
      'gitFar',
      'loopToo',
    ])
    expect(sending('editor', definition, rows).stepsAside).toEqual(['gitFar'])
    expect(sending('asker', definition, rows).stepsAside).toEqual([])
  })

  test('a fan-out has no folder of its own: it brings nothing back, so it is not named', () => {
    const definition = graph({ fan: ['asker'], git: ['checker'] }, ['writer>asker', 'fan>checker'])
    const rows = runs(['writer:done', 'fan:awaiting_human', 'git:awaiting_human'], definition)
    expect(sending('writer', definition, rows).stepsAside).toEqual(['git'])
  })

  describe('level by level', () => {
    // gitOut { git { writer } → gitDesk { asker } } → gitLast { last }
    const nested = graph(
      { gitOut: ['git', 'gitDesk'], git: ['writer'], gitDesk: ['asker'], gitLast: ['last'] },
      ['git>asker', 'gitOut>last'],
    )
    const inner = ['git:done@gitOut', 'writer:done@git', 'gitDesk:awaiting_human@gitOut']

    test('in the open wrapper that both are in, it is the one inside, and the outer one stays where it is', () => {
      const rows = runs(['gitOut:awaiting_human', ...inner, 'asker:done@gitDesk'], nested)
      expect(sending('writer', nested, rows)).toEqual({
        goesOn: goingOn('git'),
        stepsAside: ['gitDesk'],
      })
    })

    test('every level on the way to the node is looked at, the outer one first', () => {
      const rows = runs(['gitOut:awaiting_human', ...inner, 'gitLast:interrupted'], nested)
      expect(sending('writer', nested, rows).stepsAside).toEqual(['gitLast', 'gitDesk'])
    })

    test('a wrapper in the one behind is not named: what it has comes back with that one', () => {
      const definition = graph({ git: ['writer'], gitDesk: ['loop'], loop: ['asker'] }, [
        'git>asker',
      ])
      const rows = runs(
        ['git:done', 'writer:done@git', 'gitDesk:awaiting_human', 'loop:awaiting_human@gitDesk'],
        definition,
      )
      expect(sending('writer', definition, rows).stepsAside).toEqual(['gitDesk'])
    })

    test('in a loop only the round that it is in counts', () => {
      const definition = graph({ loop: ['writer', 'gitDesk'], gitDesk: ['asker'] }, [
        'writer>asker',
      ])
      const round = (n: number, desk: string) => [
        `writer:done@loop#${n}`,
        `gitDesk:${desk}@loop#${n}`,
      ]
      const said = (...texts: string[]) =>
        sending('writer', definition, runs(['loop:awaiting_human', ...texts], definition))
          .stepsAside
      expect(said(...round(0, 'done'), ...round(1, 'awaiting_human'))).toEqual(['gitDesk'])
      // The round before was left with a run that is still open: nobody comes back to it.
      expect(said(...round(0, 'interrupted'), ...round(1, 'done'))).toEqual([])
    })
  })
})

describe('the entries of the board', () => {
  const definition = graph({ git: ['writer'], gitDesk: ['asker'] }, ['planner>writer', 'git>asker'])
  const rows = runs(
    ['planner:done', 'git:done', 'writer:done@git', 'gitDesk:awaiting_human', 'asker:done@gitDesk'],
    definition,
  ) as unknown as NodeRunFactSnapshot[]
  let entries = 0
  /** The first question of the first round, which somebody gave to another node. */
  const entry = (given: Partial<TaskQuestionEntry>) =>
    ({
      id: `entry-${++entries}`,
      originNodeRunId: 'round-1',
      questionId: 'q1',
      roleKind: 'designer',
      dispatchedAt: null,
      confirmation: 'open',
      defaultTargetNodeId: 'asker',
      overrideTargetNodeId: null,
      ...given,
    }) as TaskQuestionEntry
  const toWriter = entry({ overrideTargetNodeId: 'writer' })
  const toAsker = entry({ roleKind: 'self' })
  const toPlanner = entry({ originNodeRunId: 'round-2', defaultTargetNodeId: 'planner' })
  /** `holding`: the entries that hold their node back; `askingRunIds`: the runs that have no answer yet. */
  const reading = (
    holding: readonly TaskQuestionEntry[] = [],
    askingRunIds: readonly string[] = [],
    workflow = definition,
  ) => ({
    definition: async () => workflow,
    holdingQuestions: async () => ({
      entryIds: new Set(holding.map(({ id }) => id)),
      askingRunIds: new Set(askingRunIds),
    }),
  })

  test('each entry that is not sent says what sending it does: the one that somebody gave to another node, not where it came from', async () => {
    const effectsOf = await dispatchEffectsOf([toAsker, toWriter], rows, reading())
    expect(effectsOf(toWriter)).toEqual({ goesOn: goingOn('git'), stepsAside: ['gitDesk'] })
    expect(effectsOf(toAsker)).toEqual(NOTHING)
  })

  test('one that is sent, settled without being sent, or for nobody says nothing, and is no other question to send together', async () => {
    const quiet = [
      entry({ defaultTargetNodeId: 'planner', dispatchedAt: 1 }),
      entry({ defaultTargetNodeId: 'planner', confirmation: 'confirmed' }),
      entry({ defaultTargetNodeId: null }),
      entry({ overrideTargetNodeId: 'writer', dispatchedAt: 1 }),
    ]
    const effectsOf = await dispatchEffectsOf([...quiet, toWriter], rows, reading())
    for (const each of quiet) expect(effectsOf(each)).toEqual(NOTHING)
    expect(effectsOf(toWriter).goesOn).toEqual(goingOn('git'))

    const withPlanner = await dispatchEffectsOf([toPlanner, toWriter], rows, reading())
    expect(withPlanner(toWriter).goesOn).toEqual({
      ...goingOn('git'),
      startsOverWithOthers: 'git',
    })
  })

  test('another question holds a node in front back until it is sent: the wrapper waits for it, and that is no choice', async () => {
    const effectsOf = await dispatchEffectsOf([toPlanner, toWriter], rows, reading([toPlanner]))
    expect(effectsOf(toWriter).goesOn).toEqual({
      ...goingOn('git'),
      startsOver: waitsForQuestionOf('planner'),
    })
    // No wrapper is around the node that it is for itself: nothing goes on there, only the open one behind steps aside.
    expect(effectsOf(toPlanner)).toEqual({ goesOn: null, stepsAside: ['gitDesk'] })
  })

  // The dispatch refuses both of them until they are with one node, and then nobody in front has one any more.
  test('two questions of one round are with different nodes: the card does not say what happens when both are sent together', async () => {
    const sameRound = entry({ questionId: 'q2', defaultTargetNodeId: 'planner' })
    for (const holding of [[], [sameRound]]) {
      const effectsOf = await dispatchEffectsOf([sameRound, toWriter], rows, reading(holding))
      expect(effectsOf(toWriter).goesOn).toEqual(goingOn('git'))
    }

    const withBoth = await dispatchEffectsOf([sameRound, toPlanner, toWriter], rows, reading())
    expect(withBoth(toWriter).goesOn?.startsOverWithOthers).toBe('git')
  })

  test('two rounds have given a question to the same node: each card counts what can be sent along with it', async () => {
    const [first, second] = ['round-1', 'round-2'].map((originNodeRunId) =>
      entry({
        originNodeRunId,
        questionId: originNodeRunId === 'round-2' ? 'q2' : 'q1',
        defaultTargetNodeId: 'writer',
      }),
    )
    const effectsOf = await dispatchEffectsOf([first!, second!, toPlanner], rows, reading())
    expect(effectsOf(first!).goesOn?.startsOverWithOthers).toBe('git')
    expect(effectsOf(second!).goesOn?.startsOverWithOthers).toBeNull()
  })

  describe('who asked stands in front of the wrapper', () => {
    const before = graph({ git: ['writer'] }, ['asker>writer'])
    const ranAgain = runs(
      ['asker:done', 'git:done', 'writer:done@git', 'asker:done'],
      before,
    ) as unknown as NodeRunFactSnapshot[]
    const startsOver = async (
      others: readonly TaskQuestionEntry[],
      holding: readonly TaskQuestionEntry[],
      asking: readonly string[] = [],
    ) => {
      const read = reading(holding, asking, before)
      return (await dispatchEffectsOf([toAsker, toWriter, ...others], ranAgain, read))(toWriter)
        .goesOn?.startsOver
    }

    test('it gets its answer with the question that it gave away, so it runs again first, before the answer is given and after', async () => {
      expect(await startsOver([], [], ['r3'])).toEqual(waitsFor('asker'))
      expect(await startsOver([], [toAsker, toWriter])).toEqual(waitsFor('asker'))
    })

    test('another answer waits for it as well, of the same round or not: it is held back again after that run', async () => {
      const second = entry({ questionId: 'q2', roleKind: 'self' })
      const elsewhere = entry({ originNodeRunId: 'round-2', defaultTargetNodeId: 'asker' })
      for (const other of [second, elsewhere])
        expect(await startsOver([other], [toAsker, toWriter, other])).toEqual(
          waitsForQuestionOf('asker'),
        )
      // One that holds it back no longer than this answer does makes no difference.
      expect(await startsOver([elsewhere], [toAsker, toWriter])).toEqual(waitsFor('asker'))
    })
  })

  test('nothing is read for nothing: the workflow only for a question that is to be sent, what holds nodes back only for a node in a finished wrapper', async () => {
    const unread = async () => {
      throw new Error('read for nothing')
    }
    const nothing = { definition: unread, holdingQuestions: unread }
    const sent = entry({ overrideTargetNodeId: 'writer', dispatchedAt: 1 })
    expect((await dispatchEffectsOf([sent], rows, nothing))(sent)).toEqual(NOTHING)

    const onlyTheWorkflow = { definition: async () => definition, holdingQuestions: unread }
    const effectsOf = await dispatchEffectsOf([toPlanner], rows, onlyTheWorkflow)
    expect(effectsOf(toPlanner)).toEqual({ goesOn: null, stepsAside: ['gitDesk'] })
  })

  test('a workflow that cannot be read says nothing', async () => {
    const read = { ...reading(), definition: async () => null }
    expect((await dispatchEffectsOf([toWriter], rows, read))(toWriter)).toEqual(NOTHING)
  })
})
