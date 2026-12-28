// A question given to a node asks for its rerun. Nothing came of that rerun, and nobody was told, when a wrapper stood in
// the way (found on 2026-12-27, tests/question-given-to-another-node.test.ts plays it with real turns):
// - The node's wrapper had finished for good: the rerun waited in it, and the question was never heard. The same for a
//   node whose branch was not taken: the rerun was skipped as well.
// - The node came before a wrapper that was still open, and the agent that asked was inside: it never got its turn.
// - The node was in a fan-out, whose parts read no questions.
// All are refused with a reason now. This file has the rule behind that. A wrapper that has finished often runs again: in
// the next round of a loop, or because something before it does. Its nodes hear their questions then, so those stay.
//
// The last part has the place where a rerun waits. It used to be the round that the node ran in last. When a loop had
// gone round again since, or a wrapper had started anew, the scheduler never looked there, and the task hung for good.
// And it has the reruns that no other one waits for: those that cannot start before the wrapper around them does.
import { describe, expect, test } from 'bun:test'
import type { NodeRunStatus, WorkflowDefinition } from '@agent-workflow/shared'

import { assertNoneIsLeftBehind } from '@/modules/collaboration/application/questions/rerunReach'
import {
  computeUpstreamFrontier,
  parseDefinition,
} from '@/modules/collaboration/domain/questionDispatchPlan'
import { createRerunReach } from '@/modules/task-execution/public/queries'

type Row = {
  id: string
  nodeId: string
  status: NodeRunStatus
  containerRunId: string | null
  iteration: number
  wrapperProgressJson: string | null
}

/**
 * Wrappers as `name: [body]`, and the edges as `from>to`. One that is no `git…` and no `fan…` is a loop, with three rounds
 * at most. Any other name is an agent.
 */
function graph(wrappers: Record<string, string[]>, ...edges: string[]): WorkflowDefinition {
  const ends = edges.map((edge) => edge.split('>') as [string, string])
  const names = new Set([
    ...Object.keys(wrappers),
    ...Object.values(wrappers).flat(),
    ...ends.flat(),
  ])
  return {
    $schema_version: 3,
    inputs: [],
    nodes: [...names].map((id) =>
      wrappers[id] === undefined
        ? { id, kind: 'agent-single' }
        : {
            id,
            ...(id.startsWith('git')
              ? { kind: 'wrapper-git' }
              : id.startsWith('fan')
                ? { kind: 'wrapper-fanout' }
                : { kind: 'wrapper-loop', maxIterations: 3 }),
            nodeIds: wrappers[id],
          },
    ),
    edges: ends.map(([from, to]) => ({
      id: `${from}>${to}`,
      source: { nodeId: from, portName: 'out' },
      target: { nodeId: to, portName: 'doc' },
    })),
  } as unknown as WorkflowDefinition
}

/** What a loop keeps of the round it is in. */
const inRound = (iteration: number) =>
  JSON.stringify({ kind: 'loop', iteration, phase: 'awaiting' })

/**
 * Runs as `node:status` in the order they were made; `node:status@wrapper` is in the newest run of that wrapper, and
 * `node:status@loop#2` in its third round, which the loop has come to then. The runs in a wrapper that is no loop carry
 * the round that this one is in.
 */
function runs(...texts: string[]): Row[] {
  const rows: Row[] = []
  for (const [index, text] of texts.entries()) {
    const [run, place] = text.split('@')
    const [nodeId, status] = run!.split(':')
    const [wrapper, round] = place?.split('#') ?? []
    const around = rows.filter((row) => row.nodeId === wrapper).at(-1)
    if (wrapper !== undefined && around === undefined) {
      throw new Error(`no run of ${wrapper} before ${text}`)
    }
    const sameRound = wrapper?.startsWith('loop') ? undefined : around?.iteration
    const iteration = Number(round ?? sameRound ?? 0)
    if (round !== undefined) around!.wrapperProgressJson = inRound(iteration)
    rows.push({
      id: `r${index}`,
      nodeId: nodeId!,
      status: status as NodeRunStatus,
      containerRunId: around?.id ?? null,
      iteration,
      wrapperProgressJson: null,
    })
  }
  return rows
}

/** `*node`: a person gave it the question. `?node`: it is not in the batch, but somebody can still start it. */
function find(definition: WorkflowDefinition, rows: Row[], ...batch: string[]) {
  const marked = (mark: string) =>
    batch.filter((name) => name.startsWith(mark)).map((name) => name.slice(1))
  return createRerunReach(definition, rows).outOfReach({
    nodes: new Set(batch.filter((name) => !name.startsWith('?')).map((n) => n.replace('*', ''))),
    given: new Set(marked('*')),
    startable: new Set(marked('?')),
  })
}

describe('a node that will not run again', () => {
  const writerInside = graph({ box: ['writer'] }, 'box>asker')

  test.each(['done', 'exhausted', 'skipped'])('its wrapper is %s', (status) => {
    const rows = runs(`box:${status}`, 'writer:done@box', 'asker:done')
    expect(find(writerInside, rows, '*writer', 'asker')).toEqual({
      reason: 'will-not-rerun',
      nodeId: 'writer',
      wrapperNodeId: 'box',
    })
  })

  test('two wrappers have finished: the outer one is named', () => {
    const nested = graph({ loop: ['git'], git: ['writer'] }, 'loop>asker')
    const rows = runs('loop:done', 'git:done@loop', 'writer:done@git', 'asker:done')
    expect(find(nested, rows, '*writer', 'asker')).toMatchObject({ wrapperNodeId: 'loop' })
  })

  test('its wrapper has finished in another one that is open but not a loop', () => {
    const nested = graph({ gitOut: ['git', 'asker'], git: ['writer'] }, 'git>asker')
    const rows = runs(
      'gitOut:awaiting_human',
      'git:done@gitOut',
      'writer:done@git',
      'asker:done@gitOut',
    )
    expect(find(nested, rows, '*writer', 'asker')).toMatchObject({ wrapperNodeId: 'git' })
  })

  test('its branch was not taken', () => {
    const rows = runs('chooser:done', 'left:done', 'right:skipped')
    const definition = graph({}, 'chooser>left', 'chooser>right')
    expect(find(definition, rows, '*right')).toEqual({
      reason: 'will-not-rerun',
      nodeId: 'right',
      wrapperNodeId: null,
    })
    expect(find(definition, rows, '*left')).toBeNull()
  })

  test.each(['running', 'awaiting_human', 'awaiting_review', 'interrupted', 'canceled', 'failed'])(
    'not so while its wrapper is %s: it goes on, or starts anew when the task goes on',
    (status) => {
      expect(find(writerInside, runs(`box:${status}`, 'writer:done@box'), '*writer')).toBeNull()
      const inGit = graph({ git: ['writer'] }, 'git>asker')
      expect(find(inGit, runs(`git:${status}`, 'writer:done@git'), '*writer')).toBeNull()
    },
  )

  test('the newest run of its wrapper counts, not an earlier one', () => {
    const [first, second] = [
      ['box:failed', 'writer:done@box'],
      ['box:done', 'writer:done@box'],
    ]
    expect(find(writerInside, runs(...first, ...second), '*writer')).toMatchObject({
      wrapperNodeId: 'box',
    })
    expect(find(writerInside, runs(...second, ...first), '*writer')).toBeNull()
  })

  test('not so for the answers of the node that asked, nor for a node behind another of the batch', () => {
    const asker = graph({ box: ['asker'] }, 'writer>asker')
    const rows = runs('writer:done', 'box:done', 'asker:done@box')
    expect(find(asker, rows, 'asker')).toBeNull()
    expect(find(asker, rows, '*writer', '*asker')).toBeNull()
  })

  test('every node that was given a question is looked at', () => {
    const rows = runs('box:done', 'writer:done@box', 'asker:done')
    for (const batch of [
      ['*asker', '*writer'],
      ['*writer', '*asker'],
    ]) {
      expect(find(writerInside, rows, ...batch), batch.join()).toMatchObject({ nodeId: 'writer' })
    }
  })

  test('a node that never ran is none of these', () => {
    expect(find(writerInside, [], '*writer')).toBeNull()
  })
})

describe('a wrapper that has finished runs again, and the node in it with what it was asked', () => {
  const inALoop = graph({ loop: ['git', 'asker'], git: ['writer'] }, 'git>asker')

  // planner → loop { git { writer } → asker }: the usual “code, audit, fix” with one change per round.
  test.each(['running', 'awaiting_human', 'awaiting_review', 'interrupted', 'canceled', 'failed'])(
    'the loop around it is %s: in the next round',
    (status) => {
      const rows = runs(`loop:${status}`, 'git:done@loop', 'writer:done@git', 'asker:done@loop')
      expect(find(inALoop, rows, '*writer', 'asker')).toBeNull()
      expect(find(inALoop, rows, '*writer')).toBeNull()
    },
  )

  test('not in the last round that the loop is allowed, unless a loop around that one goes on', () => {
    const code = (round: number) => [
      `git:done@loop#${round}`,
      'writer:done@git',
      `asker:done@loop#${round}`,
    ]
    const REFUSED = { reason: 'will-not-rerun', nodeId: 'writer', wrapperNodeId: 'git' } as const
    const rounds = ['loop:awaiting_human', ...code(0), ...code(1)]
    expect(find(inALoop, runs(...rounds), '*writer', 'asker')).toBeNull()
    expect(find(inALoop, runs(...rounds, ...code(2)), '*writer', 'asker')).toEqual(REFUSED)

    const twice = { git: ['writer'], loop: ['git', 'asker'], loopOut: ['loop'] }
    const nested = graph(twice, 'git>asker')
    const inRoundOf = (outer: number) =>
      runs('loopOut:running', `loop:awaiting_human@loopOut#${outer}`, ...code(2))
    expect(find(nested, inRoundOf(1), '*writer', 'asker')).toBeNull()
    expect(find(nested, inRoundOf(2), '*writer', 'asker')).toEqual(REFUSED)
  })

  test('also in the last round, as long as that has not come to the node yet', () => {
    const planned = graph({ loop: ['planner', 'git'], git: ['writer'] }, 'planner>git')
    const before = ['loop:awaiting_human', 'planner:done@loop#1', 'git:done@loop#1']
    const rows = runs(...before, 'writer:done@git', 'planner:done@loop#2')
    expect(find(planned, rows, '*writer', 'planner')).toBeNull()
    // Not only because something before the node has run.
    const beside = graph({ loop: ['planner', 'git'], git: ['writer'] })
    expect(find(beside, rows, '*writer', 'planner')).toBeNull()
  })

  test('a node of the loop itself goes on in its round, be it the last', () => {
    const plain = graph({ loop: ['writer', 'asker'] }, 'writer>asker')
    const rows = runs('loop:awaiting_human', 'writer:done@loop#2', 'asker:done@loop#2')
    expect(find(plain, rows, '*writer', 'asker')).toBeNull()
  })

  test('a wrapper around it failed, and starts anew when the task goes on', () => {
    const nested = graph({ gitOut: ['git', 'asker'], git: ['writer'] }, 'git>asker')
    const rows = runs('gitOut:failed', 'git:done@gitOut', 'writer:done@git', 'asker:failed@gitOut')
    expect(find(nested, rows, '*writer')).toBeNull()
  })

  test('a wrapper around it has started anew after a failure, and has not come to it yet', () => {
    const nested = graph({ gitOut: ['git', 'asker'], git: ['writer'] }, 'git>asker')
    const failed = ['gitOut:failed', 'git:done@gitOut', 'writer:done@git', 'asker:failed@gitOut']
    expect(find(nested, runs(...failed, 'gitOut:running'), '*writer')).toBeNull()
    // The same for a branch that was not taken the last time.
    const branches = graph({ git: ['chooser', 'left', 'right'] }, 'chooser>left', 'chooser>right')
    const chosen = ['git:failed', 'chooser:done@git', 'left:failed@git', 'right:skipped@git']
    expect(find(branches, runs(...chosen, 'git:running'), '*right')).toBeNull()
  })

  describe('something before it runs again', () => {
    // planner → git { writer, helper } → asker; the planner writes for the helper, and for another node.
    const plain = graph(
      { git: ['writer', 'helper'] },
      'planner>helper',
      'planner>other',
      'git>asker',
    )
    const before = ['planner:done', 'git:done', 'writer:done@git', 'helper:done@git', 'asker:done']

    test.each(['pending', 'running', 'done', 'awaiting_human', 'failed'])(
      'it has a later run, which is %s',
      (status) => {
        expect(find(plain, runs(...before, `planner:${status}`), '*writer')).toBeNull()
      },
    )

    test('it is in the same batch', () => {
      expect(find(plain, runs(...before), '*writer', '*planner', 'asker')).toBeNull()
    })

    test('somebody can still start it, or the wrapper itself', () => {
      expect(find(plain, runs(...before), '*writer', '?planner')).toBeNull()
      expect(find(plain, runs(...before), '*writer', '?git')).toBeNull()
    })

    test('it comes before the wrapper that is around that wrapper', () => {
      const nested = graph(
        { gitOut: ['git', 'helper'], git: ['writer'] },
        'planner>helper',
        'gitOut>asker',
      )
      const rows = runs(
        'planner:done',
        'gitOut:awaiting_human',
        'git:done@gitOut',
        'writer:done@git',
      )
      expect(find(nested, rows, '*writer', '?planner')).toBeNull()
      expect(find(nested, rows, '*writer')).toMatchObject({ wrapperNodeId: 'git' })
    })

    test('not so when that is behind it, beside it, or the node itself', () => {
      const rows = runs(...before, 'other:done', 'asker:pending', 'other:pending')
      for (const name of ['asker', 'other', 'writer', 'helper']) {
        expect(find(plain, rows, '*writer', `?${name}`), name).toMatchObject({
          wrapperNodeId: 'git',
        })
      }
    })
  })

  describe('the branch of a node may be taken after all', () => {
    const branches = graph({}, 'chooser>left', 'chooser>right')
    const once = ['chooser:done', 'left:done', 'right:skipped']
    const rows = runs(...once)
    const NOT_TAKEN = { reason: 'will-not-rerun', nodeId: 'right', wrapperNodeId: null } as const

    test('what chooses runs again', () => {
      expect(find(branches, runs(...once, 'chooser:running'), '*right')).toBeNull()
      expect(find(branches, rows, '*right', '?chooser')).toBeNull()
    })

    test('in the next round of a loop, but not in its last one, nor in a wrapper that only goes on', () => {
      const wrapped = (name: string, place = name) =>
        [
          graph({ [name]: ['chooser', 'left', 'right'] }, 'chooser>left', 'chooser>right'),
          runs(
            `${name}:running`,
            `chooser:done@${place}`,
            `left:done@${place}`,
            `right:skipped@${place}`,
          ),
        ] as const
      expect(find(...wrapped('loop'), '*right')).toBeNull()
      expect(find(...wrapped('loop', 'loop#1'), '*right')).toBeNull()
      expect(find(...wrapped('loop', 'loop#2'), '*right')).toEqual(NOT_TAKEN)
      expect(find(...wrapped('git'), '*right')).toEqual(NOT_TAKEN)
    })

    test('not because the node itself is started', () => {
      expect(find(branches, rows, '*right', '?right', '?left')).toEqual(NOT_TAKEN)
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
    },
  )

  // Taken before 2026-12-27, it can still be sent.
  test('that is no reason where questions are sent', () => {
    const rows = runs('writer:done', 'loop:running', 'fan:done@loop', 'checker:done@fan')
    expect(find(parts, rows, 'checker', 'asker')).toBeNull()
  })
})

describe('a node before a wrapper that is still open, and one inside it', () => {
  const askerInside = graph({ box: ['asker', 'helper'] }, 'writer>asker', 'asker>helper')
  const open = (status = 'awaiting_human') =>
    runs('writer:done', `box:${status}`, 'asker:done@box', 'helper:done@box')
  const OUT_OF_DATE = {
    reason: 'open-wrapper',
    nodeId: 'asker',
    wrapperNodeId: 'box',
    beforeNodeId: 'writer',
  } as const

  test.each(['running', 'awaiting_human', 'awaiting_review', 'interrupted', 'canceled', 'pending'])(
    'the wrapper is %s',
    (status) => {
      expect(find(askerInside, open(status), '*writer', 'asker')).toEqual(OUT_OF_DATE)
    },
  )

  test('whoever of the two was given the question', () => {
    expect(find(askerInside, open(), 'writer', '*asker')).toEqual(OUT_OF_DATE)
  })

  test.each(['done', 'exhausted', 'skipped', 'failed'])(
    'not so when the wrapper is %s: it starts anew behind the node before it',
    (status) => {
      expect(find(askerInside, open(status), '*writer', 'asker')).toBeNull()
    },
  )

  test('there may be other nodes and whole wrappers between the two', () => {
    const chain = graph(
      { git: ['writer'], box: ['asker'] },
      'git>editor',
      'editor>translator',
      'translator>asker',
    )
    const rows = runs(
      'git:awaiting_human',
      'writer:done@git',
      'editor:done',
      'translator:done',
      'box:awaiting_human',
      'asker:done@box',
    )
    expect(find(chain, rows, '*editor', 'asker')).toMatchObject({ beforeNodeId: 'editor' })
    expect(find(chain, rows, '*writer', 'asker')).toMatchObject({ beforeNodeId: 'writer' })
  })

  describe('the one before is in a wrapper of its own', () => {
    // loop { git { writer } → box { asker } → judge }
    const each = graph(
      { loop: ['git', 'box', 'judge'], git: ['writer'], box: ['asker'] },
      'git>asker',
      'box>judge',
    )
    const first = (status: string) =>
      runs(
        'loop:running',
        `git:${status}@loop`,
        'writer:done@git',
        'box:awaiting_human@loop',
        'asker:done@box',
      )

    // It runs in the next round, or never: nothing before the open wrapper changes in this one.
    test.each(['done', 'exhausted', 'skipped'])(
      'not so when that one is %s: the node waits for it, and does not run in this round',
      (status) => {
        expect(find(each, first(status), '*writer', 'asker')).toBeNull()
        expect(find(each, first(status), 'writer', 'asker')).toBeNull()
      },
    )

    test.each(['awaiting_human', 'interrupted', 'failed'])(
      'when that one is %s, it goes on, or starts anew by itself, and the node runs in this round',
      (status) => {
        expect(find(each, first(status), '*writer', 'asker')).toMatchObject({
          reason: 'open-wrapper',
          wrapperNodeId: 'box',
          beforeNodeId: 'writer',
        })
      },
    )

    test('another node of the batch that does run before the open wrapper still counts', () => {
      const planned = graph(
        { loop: ['planner', 'git', 'box'], git: ['writer'], box: ['asker'] },
        'planner>git',
        'git>asker',
      )
      const rows = [...runs('planner:done').map((r) => ({ ...r, id: 'p' })), ...first('done')]
      expect(find(planned, rows, 'writer', 'planner', 'asker')).toMatchObject({
        beforeNodeId: 'planner',
      })
    })
  })

  test('the inner of two open wrappers', () => {
    const nested = graph({ loop: ['writer', 'git'], git: ['asker'] }, 'writer>asker')
    const rows = runs('loop:running', 'writer:done@loop', 'git:running@loop', 'asker:done@git')
    expect(find(nested, rows, '*writer', 'asker')).toMatchObject({ wrapperNodeId: 'git' })
  })

  test('the outer of two open wrappers, whose other node reads what the one before writes', () => {
    const nested = graph({ loop: ['helper', 'git'], git: ['asker'] }, 'writer>helper')
    const rows = runs(
      'writer:done',
      'loop:running',
      'helper:done@loop',
      'git:awaiting_human@loop',
      'asker:done@git',
    )
    expect(find(nested, rows, '*writer', 'asker')).toMatchObject({
      reason: 'open-wrapper',
      wrapperNodeId: 'loop',
    })
  })

  test('not so for two nodes of one wrapper, for a node behind it or beside it, and for either alone', () => {
    const definition = graph(
      { box: ['asker', 'helper'] },
      'writer>asker',
      'asker>helper',
      'box>reader',
      'writer>other',
    )
    const rows = [
      ...open(),
      ...runs('reader:done', 'other:done').map((r) => ({ ...r, id: `x${r.id}` })),
    ]
    for (const batch of [
      ['*helper', 'asker'],
      ['*reader', 'asker'],
      ['*other', 'asker'],
      ['*writer'],
      ['asker'],
    ]) {
      expect(find(definition, rows, ...batch), batch.join()).toBeNull()
    }
  })

  // The answers for the one inside go by themselves then, and it is the newest run of the wrapper that has to be over.
  test('also when the wrapper has started anew, and has not come to the one inside yet', () => {
    const rows = runs('writer:done', 'box:done', 'asker:done@box', 'box:awaiting_human')
    expect(find(askerInside, rows, 'writer', 'asker')).toEqual(OUT_OF_DATE)
    expect(
      find(
        askerInside,
        runs(...['box:awaiting_human', 'asker:done@box', 'box:done']),
        'writer',
        'asker',
      ),
    ).toBeNull()
  })
})

describe('where questions are sent', () => {
  const askerInside = graph({ box: ['asker'] }, 'writer>asker')
  const send = (rows: Row[], ...nodes: string[]) =>
    assertNoneIsLeftBehind(createRerunReach(askerInside, rows), new Set(nodes))

  test('no rerun may leave another one behind; each by itself goes on where it asked', () => {
    const rows = runs('writer:done', 'box:awaiting_human', 'asker:done@box')
    let refused: unknown
    try {
      send(rows, 'writer', 'asker')
    } catch (error) {
      refused = error
    }
    expect(refused).toMatchObject({
      code: 'task-question-open-wrapper-behind-target',
      details: { nodeId: 'asker', beforeNodeId: 'writer' },
    })
    send(rows, 'asker')
    send(rows, 'writer')
  })

  // The task may have gone on since the question was taken. Refused, it would hold the task for good.
  test('a node that will not run again is no reason any more', () => {
    send(runs('writer:done', 'box:done', 'asker:done@box'), 'asker')
  })
})

describe('the round that is open around a node now', () => {
  const definition = graph({ loop: ['git', 'asker'], git: ['writer'] }, 'git>asker')
  const around = (nodeId: string, ...texts: string[]) => {
    const rows = runs(...texts)
    const frame = createRerunReach(definition, rows).openFrameAround(nodeId)
    if (frame === null) return null
    // As the texts name it: which run of which wrapper, and the round.
    const index = rows.findIndex((row) => row.id === frame.containerRunId)
    const earlier = rows.slice(0, index).filter((row) => row.nodeId === rows[index]!.nodeId)
    return `${rows[index]!.nodeId}${earlier.length + 1}#${frame.iteration}`
  }
  const once = ['loop:running', 'git:done@loop', 'writer:done@git', 'asker:done@loop']

  test('a loop counts its own rounds, and the wrapper in it goes with the round', () => {
    expect(around('asker', ...once)).toBe('loop1#0')
    const again = [...once, 'git:awaiting_human@loop#1']
    expect(around('writer', ...again)).toBe('git2#1')
    expect(around('asker', ...again)).toBe('loop1#1')
  })

  // Between two rounds nothing has run in the new one yet. The task may stop there: for a question to its first node.
  test('it is what the loop says, not where its runs are', () => {
    const rows = runs(...once)
    rows[0]!.wrapperProgressJson = inRound(1)
    const reach = createRerunReach(definition, rows)
    expect(reach.openFrameAround('asker')).toEqual({ containerRunId: rows[0]!.id, iteration: 1 })
    expect(reach.openFrameAround('writer')).toBeNull()
  })

  test.each(['pending', 'running', 'awaiting_human', 'awaiting_review', 'interrupted', 'canceled'])(
    'a wrapper that has started anew: its new run, which is %s',
    (status) => {
      const failed = ['loop:failed', 'git:failed@loop', 'writer:done@git']
      const rows = [...failed, `loop:${status}`, `git:${status}@loop`]
      expect(around('writer', ...rows)).toBe('git2#0')
    },
  )

  test.each(['done', 'exhausted', 'skipped', 'failed'])(
    'none when a wrapper around it is %s, be it the inner one or the outer one',
    (status) => {
      const inner = ['loop:running', `git:${status}@loop`, 'writer:done@git']
      expect(around('writer', ...inner)).toBeNull()
      const outer = [`loop:${status}`, 'git:running@loop', 'writer:done@git']
      expect(around('writer', ...outer)).toBeNull()
    },
  )

  test('none when the wrapper has not started in this round, nor when there is none', () => {
    expect(around('writer', ...once, 'asker:running@loop#1')).toBeNull()
    expect(around('loop', ...once)).toBeNull()
    expect(
      createRerunReach(graph({}, 'writer>asker'), runs('writer:done')).openFrameAround('writer'),
    ).toBeNull()
  })

  test('none in a fan-out: each of its parts has a run of its own', () => {
    const parts = graph({ loop: ['fan'], fan: ['writer'] })
    const rows = runs('loop:running', 'fan:running@loop', 'writer:done@fan')
    expect(createRerunReach(parts, rows).openFrameAround('writer')).toBeNull()
  })
})

describe('a rerun that waits for the wrapper around it holds nobody back', () => {
  const definition = graph(
    { loop: ['box', 'asker'], box: ['writer'] },
    'planner>writer',
    'writer>box',
    'box>asker',
  )
  const waits = (nodeId: string, ...texts: string[]) =>
    createRerunReach(definition, runs(...texts)).waitsForItsWrapper(nodeId)
  const once = ['planner:done', 'loop:running', 'box:done@loop', 'writer:done@box']

  test.each(['done', 'exhausted', 'skipped'])(
    'the wrapper is %s in this round, be it the inner one or the outer one',
    (status) => {
      expect(waits('writer', 'loop:running', `box:${status}@loop`, 'writer:done@box')).toBe(true)
      expect(waits('writer', `loop:${status}`, 'box:running@loop', 'writer:done@box')).toBe(true)
    },
  )

  test.each(['pending', 'running', 'awaiting_human', 'interrupted', 'canceled', 'failed'])(
    'not so when the wrapper is %s: it goes on, or starts anew by itself',
    (status) => {
      expect(waits('writer', 'loop:running', `box:${status}@loop`, 'writer:done@box')).toBe(false)
    },
  )

  test('nor when the wrapper has not started in this round, or there is none', () => {
    expect(waits('writer', ...once, 'asker:running@loop#1')).toBe(false)
    expect(waits('asker', ...once)).toBe(false)
    expect(waits('planner', ...once)).toBe(false)
  })

  test('the node behind it starts with it then, but still waits for one that comes before both', () => {
    const first = (affected: string[], starting = affected) =>
      [...computeUpstreamFrontier(definition, new Set(affected), new Set(starting))].sort()
    expect(first(['writer', 'asker'])).toEqual(['writer'])
    expect(first(['writer', 'asker'], ['asker'])).toEqual(['asker', 'writer'])
    expect(first(['planner', 'writer', 'asker'], ['planner', 'asker'])).toEqual(['planner'])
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
    expect(computeUpstreamFrontier(read, new Set(['asker', 'writer']))).toEqual(new Set(['writer']))
  })
})
