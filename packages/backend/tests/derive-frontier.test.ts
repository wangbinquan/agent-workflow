import type { projectNodeRunReadFacts } from '@/modules/task-execution/infrastructure/nodeRunSnapshot'
// RFC-076 PR-B — deriveFrontier orchestrator (the dispatch brain).
//
// End-to-end pure-function locks for the frontier derivation that runScope's
// race loop consumes every dispatch tick (LIVE since PR-B; the stale
// "currently UNWIRED" note removed by RFC-094, audit S-26). Composes fix A's
// transitive-closure readiness + PR-A's isDispatchable /
// wrapperHasFreshInnerWork + settles-without-row (C1) + N6 open-session
// evidence + N3 per-invocation dedup (+ RFC-092 pending-anchor row-id release,
// locked separately in scheduler-audit-s01 / rfc092-answer-race-window).

import { describe, expect, test } from 'bun:test'
import type { NodeKind, WorkflowDefinition } from '@agent-workflow/shared'
import { WRAPPER_GOES_ON } from '@/modules/task-execution/domain/wrapperBody'
import { deriveFrontier } from './helpers/frontierSelection'

type Row = ReturnType<typeof projectNodeRunReadFacts>
const NONE: ReadonlySet<string> = new Set()

let seq = 0
function row(nodeId: string, status: string, over: Partial<Row> = {}): Row {
  // Monotonic id so isFresherNodeRun (pure id-order) picks the last-inserted row.
  seq += 1
  return {
    shardKey: null,
    supersededByReview: null,
    mergeState: null,

    seq: null,
    containerRunId: null,
    id: `01R${String(seq).padStart(4, '0')}`,
    nodeId,
    iteration: 0,
    status,
    parentNodeRunId: null,
    consumedUpstreamRunsJson: null,
    wrapperProgressJson: null,
    ...over,
  } as unknown as Row
}

function def(nodes: Array<{ id: string; kind: NodeKind; nodeIds?: string[] }>): {
  definition: WorkflowDefinition
  scopeNodes: WorkflowNode[]
  scopeIds: Set<string>
} {
  const definition = { nodes, edges: [] } as unknown as WorkflowDefinition
  return {
    definition,
    scopeNodes: nodes as unknown as WorkflowNode[],
    scopeIds: new Set(nodes.map((n) => n.id)),
  }
}
type WorkflowNode = WorkflowDefinition['nodes'][number]

const ups = (m: Record<string, string[]>): Map<string, string[]> => new Map(Object.entries(m))

describe('RFC-076 PR-B — deriveFrontier', () => {
  test('F1 — chain all done∧fresh → completed all, ready empty, allSettled', async () => {
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'in', kind: 'input' },
      { id: 'a', kind: 'agent-single' },
      { id: 'out', kind: 'output' },
    ])
    const rows = [row('in', 'done'), row('a', 'done'), row('out', 'done')]
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ a: ['in'], out: ['a'] }),
      NONE,
      NONE,
      NONE,
    )
    expect([...f.completed].sort()).toEqual(['a', 'in', 'out'])
    expect(f.ready).toEqual([])
    expect(f.allSettled).toBe(true)
  })

  test('F2 — out-of-band fresh pending → ready', async () => {
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'in', kind: 'input' },
      { id: 'a', kind: 'agent-single' },
    ])
    const rows = [row('in', 'done'), row('a', 'pending')]
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ a: ['in'] }),
      NONE,
      NONE,
      NONE,
    )
    expect(f.ready).toEqual(['a'])
    expect(f.allSettled).toBe(false)
  })

  test('C1 — clarify gate with NO row + asker done → READY like any node (RFC-354 D7), never completed without a row', async () => {
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'in', kind: 'input' },
      { id: 'a', kind: 'agent-single' },
      { id: 'c', kind: 'clarify' },
    ])
    // RFC-354 D7: the gate is row-backed and `a.__clarify__ → c` is a real
    // dependency (port table `dataflow: 'always'`), so the asker is its
    // structural upstream. Before, 'c' "settled without a row" here.
    const rows = [row('in', 'done'), row('a', 'done')]
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ a: ['in'], c: ['a'] }),
      NONE,
      NONE,
      NONE,
    )
    expect(f.completed.has('c')).toBe(false)
    expect(f.ready).toEqual(['c'])
    expect(f.allSettled).toBe(false)
  })

  test('N6 — clarify gate with an OPEN session and no row yet → neither completed nor ready (window parked)', async () => {
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'in', kind: 'input' },
      { id: 'a', kind: 'agent-single' },
      { id: 'c', kind: 'clarify' },
    ])
    // The asker's done row is a clarify park (askingRunIds) once the session
    // exists; openClarifyNodeIds is the positive evidence that closes the
    // "asker settled, park row not yet minted" window on the gate itself.
    const rows = [row('in', 'done'), row('a', 'done')]
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ a: ['in'], c: ['a'] }),
      NONE,
      NONE,
      new Set(['c']), // openClarifyNodeIds — a session is open/imminent
    )
    expect(f.completed.has('c')).toBe(false)
    expect(f.ready).not.toContain('c')
    expect(f.blocked.map((b) => `${b.nodeId}:${b.reason}`)).toContain('c:open-clarify-window')
    expect(f.allSettled).toBe(false)
  })

  test('C2 — parked clarify (awaiting_human row) → awaitingHuman bucket, not ready', async () => {
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'a', kind: 'agent-single' },
      { id: 'c', kind: 'clarify' },
    ])
    const rows = [row('a', 'done'), row('c', 'awaiting_human')]
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({}),
      NONE,
      NONE,
      NONE,
    )
    expect(f.awaitingHuman).toEqual(['c'])
    expect(f.ready).toEqual([])
    expect(f.allSettled).toBe(false)
  })

  test('asking-run park (S12): a done agent run in askingRunIds is NOT completed, parks awaitingHuman', async () => {
    // designer → builder. designer emitted <workflow-clarify>: the runner marked
    // designer's OWN run `done`, but it is mid-conversation (open clarify
    // session). It must NOT complete (else builder runs prematurely on a
    // clarify-only / empty output — the S12 diamond double-run). askingRunIds
    // carries the designer run id from the open session.
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'in', kind: 'input' },
      { id: 'designer', kind: 'agent-single' },
      { id: 'builder', kind: 'agent-single' },
    ])
    const designer = row('designer', 'done')
    const rows = [row('in', 'done'), designer, row('builder', 'pending')]
    const askingRunIds = new Set([designer.id])
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ designer: ['in'], builder: ['designer'] }),
      NONE,
      NONE,
      NONE,
      askingRunIds,
    )
    expect(f.completed.has('designer')).toBe(false)
    expect(f.awaitingHuman).toEqual(['designer'])
    // builder is held: its upstream designer is not completed.
    expect(f.ready).not.toContain('builder')
    expect(f.allSettled).toBe(false)
  })

  test('N1 — failed agent with upstream done → READY (resume re-mint), not in failed bucket', async () => {
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'in', kind: 'input' },
      { id: 'a', kind: 'agent-single' },
    ])
    const rows = [row('in', 'done'), row('a', 'failed')]
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ a: ['in'] }),
      NONE,
      NONE,
      NONE,
    )
    expect(f.ready).toEqual(['a'])
    expect(f.failed).toEqual([])
  })

  test('failed agent with upstream NOT done → failed bucket, not ready', async () => {
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'up', kind: 'agent-single' },
      { id: 'a', kind: 'agent-single' },
    ])
    const rows = [row('up', 'pending'), row('a', 'failed')]
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ a: ['up'] }),
      NONE,
      NONE,
      NONE,
    )
    // `up` (pending, no upstream) is itself ready; `a` (failed) is held because
    // its upstream `up` is not completed → `a` goes to the failed bucket, not ready.
    expect(f.ready).toEqual(['up'])
    expect(f.ready).not.toContain('a')
    expect(f.failed).toEqual(['a'])
  })

  test('N3 — dispatchedThisInvocation excludes an otherwise-ready node', async () => {
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'in', kind: 'input' },
      { id: 'a', kind: 'agent-single' },
    ])
    const rows = [row('in', 'done'), row('a', 'failed')]
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ a: ['in'] }),
      NONE,
      new Set(['a']), // already dispatched this invocation
      NONE,
    )
    expect(f.ready).toEqual([])
  })

  test('fix-A window — designer re-running (pending) → designer ready, rev1 stale, questioner held', async () => {
    // in → designer → rev1 → questioner. designer has a fresh pending rerun;
    // rev1 done but consumed the OLD designer run → stale; questioner held.
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'in', kind: 'input' },
      { id: 'designer', kind: 'agent-single' },
      { id: 'rev1', kind: 'review' },
      { id: 'questioner', kind: 'agent-single' },
    ])
    const designerOld = row('designer', 'done') // 01R…(early)
    const designerNew = row('designer', 'pending') // rerun, later id
    const rev1 = row('rev1', 'done', {
      consumedUpstreamRunsJson: JSON.stringify({ designer: designerOld.id }),
    })
    const questioner = row('questioner', 'done', {
      consumedUpstreamRunsJson: JSON.stringify({ rev1: rev1.id }),
    })
    const rows = [row('in', 'done'), designerOld, designerNew, rev1, questioner]
    const f = await deriveFrontier(
      rows,
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ designer: ['in'], rev1: ['designer'], questioner: ['rev1'] }),
      NONE,
      NONE,
      NONE,
    )
    // designer's latest is the pending rerun → dispatchable.
    expect(f.ready).toEqual(['designer'])
    // rev1 consumed the OLD designer done but freshestSettled[designer] is still that
    // old done (the rerun isn't done yet) → rev1 is one-hop fresh ⇒ completed; but
    // it is NOT dispatched because designer (its upstream) is not completed.
    // questioner is held (upstream rev1's upstream designer not settled).
    expect(f.ready).not.toContain('questioner')
    expect(f.allSettled).toBe(false)
  })

  test('wrapper-loop parked with fresh inner pending at i≥1 → ready (N2/HIGH-1)', async () => {
    // This test builds defWithInner inline (the wrapper needs a nodeIds inner set),
    // so the generic def() helper isn't used here.
    // The wrapper's own row at iteration 0; mark progress iteration 2.
    const wrapperRow = row('lw', 'awaiting_human', {
      iteration: 0,
      wrapperProgressJson: JSON.stringify({ kind: 'loop', iteration: 2, phase: 'awaiting' }),
    })
    // Inner pending lives at the loop counter 2 INSIDE the wrapper generation
    // (RFC-354: its frame is the wrapper row; the definition carries the node via
    // the wrapper's nodeIds so wrapperInnerDescendants finds it).
    const defWithInner = {
      nodes: [
        { id: 'lw', kind: 'wrapper-loop', nodeIds: ['inner'] },
        { id: 'inner', kind: 'agent-single' },
      ],
      edges: [],
    } as unknown as WorkflowDefinition
    const innerPending = row('inner', 'pending', { iteration: 2, containerRunId: wrapperRow.id })
    const rows = [wrapperRow, innerPending]
    const f = await deriveFrontier(
      rows,
      defWithInner,
      [{ id: 'lw', kind: 'wrapper-loop' }] as unknown as WorkflowNode[],
      new Set(['lw']),
      { containerRunId: null, iteration: 0 },
      ups({}),
      NONE,
      NONE,
      NONE,
    )
    expect(f.ready).toEqual(['lw'])
  })
})

// A sync has cut `code → test`, and `test` has read `code`: it runs again behind it all the same. `report` stands behind `test`.
describe('a node is held back by questions that are not sent (RFC-120 §18.5)', () => {
  const at = async (
    node: Partial<Row>,
    {
      isAsking = false,
      isBoxed = false,
      held = ['n'],
      queued = held,
    }: { isAsking?: boolean; isBoxed?: boolean; held?: string[]; queued?: string[] },
  ) => {
    const box = row('box', 'done')
    const run = row('n', 'done', { ...node, ...(isBoxed ? { containerRunId: box.id } : {}) })
    const nodes = [
      ...(isBoxed ? [{ id: 'box', kind: 'wrapper-git', nodeIds: ['n', 'o'] }] : []),
      { id: 'n', kind: 'agent-single' },
      { id: 'o', kind: 'agent-single' },
    ] as unknown as WorkflowNode[]
    const scopeNodes = nodes.filter(({ id }) => id === (isBoxed ? 'box' : 'n'))
    const f = await deriveFrontier(
      isBoxed ? [box, run] : [run],
      { nodes, edges: [] } as unknown as WorkflowDefinition,
      scopeNodes,
      new Set(scopeNodes.map(({ id }) => id)),
      { containerRunId: null, iteration: 0 },
      ups({}),
      NONE,
      NONE,
      NONE,
      isAsking ? new Set([run.id]) : NONE,
      NONE,
      new Set(held),
      NONE,
      new Set(queued),
    )
    expect([...f.completed, ...f.ready]).toEqual([])
    return { queued: f.queued, awaitingHuman: f.awaitingHuman, failed: f.failed }
  }
  const NOBODY = { queued: [], awaitingHuman: [], failed: [] }

  // Until 2026-12-31 every one of them counted as waiting for a person. When the node that the question waited for had failed,
  // the task did not say so.
  test('they go by themselves: nobody has anything to do for it', async () => {
    expect(await at({}, {})).toEqual({ ...NOBODY, queued: ['n'] })
    expect(await at({ mergeState: 'merged' }, {})).toEqual({ ...NOBODY, queued: ['n'] })
    expect(await at({}, { isBoxed: true })).toEqual({ ...NOBODY, queued: ['box'] })
  })

  test('a person has to act: on one of the questions, on what it has asked itself, or on the conflict of its change', async () => {
    const waits = { ...NOBODY, awaitingHuman: ['n'] }
    expect(await at({}, { queued: [] })).toEqual(waits)
    expect(await at({}, { isAsking: true })).toEqual(waits)
    expect(await at({ mergeState: 'conflict-human' }, {})).toEqual(waits)
    expect(await at({}, { isBoxed: true, held: ['n', 'o'], queued: ['n'] })).toEqual({
      ...NOBODY,
      awaitingHuman: ['box'],
    })
  })

  // The wrapper had been taken up, and has stopped for the question itself.
  test('the same for a wrapper that is open: what its nodes wait for decides', async () => {
    const open = (
      body: Partial<Row>,
      {
        held = ['n'],
        queued = held,
        asks,
        // It has been taken up once in this drive, and nobody does so again for what has not changed.
        before = ['box'],
      }: { held?: string[]; queued?: string[]; asks?: string; before?: string[] } = {},
    ) => {
      const box = row('box', 'awaiting_human')
      const inBox = { containerRunId: box.id }
      const rows = [box, row('n', 'done', inBox), row('o', 'done', { ...inBox, ...body })]
      const { definition, scopeNodes } = def([
        { id: 'box', kind: 'wrapper-git', nodeIds: ['n', 'o', 'gate', 'doc'] },
        { id: 'n', kind: 'agent-single' },
        { id: 'o', kind: 'agent-single' },
        { id: 'gate', kind: 'clarify' },
        { id: 'doc', kind: 'review' },
      ])
      return deriveFrontier(
        rows,
        definition,
        scopeNodes.filter(({ id }) => id === 'box'),
        new Set(['box']),
        { containerRunId: null, iteration: 0 },
        ups({}),
        NONE,
        new Set(before),
        NONE,
        new Set(asks === undefined ? [] : [rows.find(({ nodeId }) => nodeId === asks)!.id]),
        NONE,
        new Set(held),
        NONE,
        new Set(queued),
      ).then(({ ready, queued: waits, awaitingHuman }) => ({ ready, queued: waits, awaitingHuman }))
    }
    const IN_THE_QUEUE = { ready: [], queued: ['box'], awaitingHuman: [] }
    const FOR_A_PERSON = { ready: [], queued: [], awaitingHuman: ['box'] }
    expect(await open({})).toEqual(IN_THE_QUEUE)
    expect(await open({}, { held: ['n', 'o'] })).toEqual(IN_THE_QUEUE)
    expect(await open({}, { held: ['n', 'o'], queued: ['n'] })).toEqual(FOR_A_PERSON)
    expect(await open({}, { asks: 'o' })).toEqual(FOR_A_PERSON)
    expect(await open({ nodeId: 'gate', status: 'awaiting_human' })).toEqual(FOR_A_PERSON)
    expect(await open({ nodeId: 'doc', status: 'awaiting_review' })).toEqual(FOR_A_PERSON)
    expect(await open({ mergeState: 'conflict-human' })).toEqual(FOR_A_PERSON)
    // Nothing of it is in the queue: as it has always been.
    expect(await open({}, { held: [] })).toEqual(FOR_A_PERSON)
    // Each drive takes it up once, unless a person has still something to do in it. Else what has become of its other nodes
    // since it stopped was not seen: one of them has failed, or a document waits.
    const TAKEN_UP = { ready: ['box'], queued: [], awaitingHuman: [] }
    expect(await open({ status: 'failed' }, { before: [] })).toEqual(TAKEN_UP)
    expect(await open({ nodeId: 'doc', status: 'awaiting_review' }, { before: [] })).toEqual(
      TAKEN_UP,
    )
    expect(await open({}, { before: [], held: ['n', 'o'], queued: ['n'] })).toEqual(FOR_A_PERSON)
    expect(await open({}, { before: [], asks: 'o' })).toEqual(FOR_A_PERSON)
  })

  // Not only what stands right in a wrapper: here there is another one between the two.
  test.each(['done', 'awaiting_human'] as const)(
    'the same for a node two wrappers deep, when those are %s',
    async (status) => {
      const box = row('box', status)
      const inner = row('inner', status, { containerRunId: box.id })
      const { definition, scopeNodes } = def([
        { id: 'box', kind: 'wrapper-git', nodeIds: ['inner'] },
        { id: 'inner', kind: 'wrapper-loop', nodeIds: ['n'] },
        { id: 'n', kind: 'agent-single' },
      ])
      const waits = async (queued: string[]) => {
        const f = await deriveFrontier(
          [box, inner, row('n', 'done', { containerRunId: inner.id })],
          definition,
          scopeNodes.slice(0, 1),
          new Set(['box']),
          { containerRunId: null, iteration: 0 },
          ups({}),
          NONE,
          new Set(['box']),
          NONE,
          NONE,
          NONE,
          new Set(['n']),
          NONE,
          new Set(queued),
        )
        return { queued: f.queued, awaitingHuman: f.awaitingHuman, failed: f.failed }
      }
      expect(await waits(['n'])).toEqual({ ...NOBODY, queued: ['box'] })
      expect(await waits([])).toEqual({ ...NOBODY, awaitingHuman: ['box'] })
    },
  )

  test('its merge has failed: that is what is said', async () => {
    expect(await at({ mergeState: 'merge-failed' }, {})).toMatchObject({
      queued: [],
      awaitingHuman: [],
    })
  })
})

describe('a node waits for one before it that is about to run again (waitForFollowers)', () => {
  const read = (nodeId: string, from: Row) =>
    row(nodeId, 'done', { consumedUpstreamRunsJson: JSON.stringify({ [from.nodeId]: from.id }) })
  const frontier = async (
    more: { code?: 'running'; desk?: Partial<Row>; stayedInTheWay?: ReadonlySet<string> } = {},
  ) => {
    const [start, before] = [row('in', 'done'), row('code', 'done')]
    const rows = [
      ...[start, before, read('test', before)],
      ...[row('code', more.code ?? 'pending'), row('report', 'pending')],
      ...(more.desk === undefined ? [] : [row('desk', 'awaiting_human', more.desk)]),
    ]
    const edges = ['in>code', 'in>test', 'test>report', 'code>desk'].map((edge) => {
      const [source, target] = edge.split('>')
      return { id: edge, source: { nodeId: source }, target: { nodeId: target } }
    })
    const nodes = ['in', 'code', 'test', 'report'].map((id) => ({ id, kind: 'agent-single' }))
    const definition = {
      nodes: [...nodes, { id: 'desk', kind: 'wrapper-git', nodeIds: [] }],
      edges,
    } as unknown as WorkflowDefinition
    const f = await deriveFrontier(
      rows,
      definition,
      definition.nodes,
      new Set(definition.nodes.map(({ id }) => id)),
      { containerRunId: null, iteration: 0 },
      ups({ in: [], code: ['in'], test: ['in'], report: ['test'], desk: ['code'] }),
      more.code === undefined ? NONE : new Set(['code']),
      ...([NONE, NONE, NONE, NONE, NONE] as const),
      more.stayedInTheWay,
    )
    return {
      ready: f.ready,
      anchors: [...f.pendingAnchors.keys()],
      aside: [...f.stepsAside.keys()],
    }
  }

  test('only the first one starts, and its run is the only one that counts as released', async () => {
    expect(await frontier()).toEqual({ ready: ['code'], anchors: ['code'], aside: [] })
  })

  test('and nobody else as long as that one is at work', async () => {
    expect(await frontier({ code: 'running' })).toEqual({ ready: [], anchors: [], aside: [] })
  })

  test('also when an open wrapper has to step aside for the first one', async () => {
    expect(await frontier({ desk: {} })).toEqual({ ready: [], anchors: [], aside: ['desk'] })
  })

  test('not when a person has to act before the first one can run', async () => {
    const goesOn = { ready: ['report'], anchors: ['report'], aside: [] }
    expect(await frontier({ desk: { mergeState: 'conflict-human' } })).toEqual(goesOn)
    expect(await frontier({ desk: {}, stayedInTheWay: new Set(['desk']) })).toEqual(goesOn)
  })

  test.each<[string, NodeKind, string[]]>([
    ['an open wrapper that has read it goes on after it', 'wrapper-git', ['code']],
    ['a plain node that has read it runs anew, beside it', 'agent-single', ['code', 'desk']],
  ])('%s, when the edge between the two is cut', async (_, kind, starts) => {
    const { definition, scopeNodes, scopeIds } = def([
      { id: 'code', kind: 'agent-single' },
      { id: 'desk', kind },
    ])
    const before = row('code', 'done')
    const left = { consumedUpstreamRunsJson: JSON.stringify({ code: before.id }) }
    const f = await deriveFrontier(
      [before, row('desk', 'interrupted', left), row('code', 'pending')],
      definition,
      scopeNodes,
      scopeIds,
      { containerRunId: null, iteration: 0 },
      ups({ code: [], desk: [] }),
      ...([NONE, NONE, NONE] as const),
    )
    expect(f.ready).toEqual(starts)
  })

  // A wrapper may have gone on since the cut. Its newest run has read nothing outside then, but the one of the node in it has.
  test.each<[string, 'pending' | 'done', 'draft' | 'desk', string[]]>([
    ['one that goes on waits for what a run that it keeps has read', 'pending', 'draft', ['code']],
    ['one that goes on waits for what it has read itself', 'pending', 'desk', ['code']],
    ['one with nothing to do keeps nobody waiting', 'done', 'draft', ['code', 'report']],
  ])('of the finished wrappers, %s', async (_, asked, reader, starts) => {
    const agents = (...ids: string[]) => ids.map((id) => ({ id, kind: 'agent-single' }))
    const definition = {
      nodes: [
        ...agents('code', 'report'),
        { id: 'desk', kind: 'wrapper-git', nodeIds: ['box'] },
        { id: 'box', kind: 'wrapper-git', nodeIds: ['draft', 'asked'] },
        ...agents('draft', 'asked'),
      ],
      edges: [],
    } as unknown as WorkflowDefinition
    const before = row('code', 'done')
    const hasRead = (nodeId: string) => ({
      consumedUpstreamRunsJson: JSON.stringify(nodeId === reader ? { code: before.id } : {}),
    })
    const desk = row('desk', 'done')
    const box = row('box', 'done', { containerRunId: desk.id })
    const f = await deriveFrontier(
      [
        ...[before, desk, box],
        row('draft', 'done', { containerRunId: box.id, ...hasRead('draft') }),
        row('desk', 'done', { rerunCause: WRAPPER_GOES_ON, ...hasRead('desk') }),
        ...[row('asked', asked, { containerRunId: box.id }), row('code', 'pending')],
        row('report', 'pending'),
      ],
      definition,
      definition.nodes.slice(0, 3),
      new Set(['code', 'report', 'desk']),
      { containerRunId: null, iteration: 0 },
      ups({ code: [], desk: [], report: ['desk'] }),
      ...([NONE, NONE, NONE] as const),
    )
    expect(f.ready).toEqual(starts)
  })
})
