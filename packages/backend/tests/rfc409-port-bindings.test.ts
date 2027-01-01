// RFC-409: the DAG scope interpreter (engine/scope/runScope.ts) runs on ports the composition binds over
// one execution state — the root's or a wrapper's nested state. These cases lock the binding: every fact
// is read from the current state, node execution and auto commit&push stay the composition's
// implementations, and `driveDagScope` (the former runScope entry) drives a scope through those ports.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  createDagScopePorts,
  driveDagScope,
} from '@/modules/task-execution/composition/taskDagScope'
import type { TaskMechanicsState } from '@/modules/task-execution/composition/taskMechanicsState'
import { runScope } from '@/modules/task-execution/engine/scope/runScope'

type Calls = Record<string, unknown[]>

function recorder(calls: Calls, name: string, result: unknown = undefined) {
  return (...args: unknown[]) => {
    ;(calls[name] ??= []).push(args.length === 1 ? args[0] : args)
    return Promise.resolve(result)
  }
}

const log = { info() {}, warn() {}, error() {}, debug() {}, child: () => log } as never

function fixture() {
  const calls: Calls = {}
  const persistence = (label: string) => ({
    selection: {
      label: label + ':selection',
      currentInFrame: recorder(calls, label + ':currentInFrame', new Map()),
      familyHistory: recorder(calls, label + ':familyHistory', []),
    },
    nodeExecution: { label: label + ':nodeExecution', list: recorder(calls, label + ':list', []) },
    nodeRuns: { label: label + ':nodeRuns' },
    intents: { label: label + ':intents', hasPendingGateSuccessor: recorder(calls, 'gate', false) },
  })
  const raw = {
    taskId: 'task-1',
    task: { id: 'task-row-1', autoCommitPush: false },
    definition: { $schema_version: 6, name: 'wf', nodes: [], edges: [] } as unknown,
    topLevelIds: new Set<string>(['a']),
    containerOf: new Map<string, string>(),
    nodesAtWork: new Set<string>(),
    opts: {
      executionContext: undefined as unknown,
      signal: undefined as AbortSignal | undefined,
      persistence: persistence('p-1') as unknown,
      taskDagCollaboration: {
        autoDispatchDeferredQuestions: recorder(calls, 'deferred'),
        handBackDeferredQuestions: recorder(calls, 'handedBack'),
        dispatchQuestionsLeftBehind: recorder(calls, 'leftBehind', false),
        loadOpenClarifyEvidence: recorder(calls, 'openClarify', {
          clarifyNodeIds: new Set(),
          askingRunIds: new Set(),
        }),
        loadQuestionTargets: recorder(calls, 'questionTargets', {
          parked: new Set(),
          queued: new Set(),
          owed: new Set(),
          untold: new Set(),
        }),
      } as unknown,
    },
  }
  const state = raw as unknown as TaskMechanicsState
  return { raw, state, calls, persistence }
}

test('facts, persistence and the collaboration projection are read from the current state on use', () => {
  const { raw, state, persistence } = fixture()
  const ports = createDagScopePorts(state, () => ({}) as never)
  expect(ports.task.taskId).toBe('task-1')
  expect(ports.task.rowId).toBe('task-row-1')
  expect(ports.task.autoCommitPush).toBe(false)
  raw.task.autoCommitPush = true
  expect(ports.task.autoCommitPush).toBe(true)
  expect(ports.task.topLevelIds).toBe(raw.topLevelIds)
  const nested = new Set(['b'])
  raw.topLevelIds = nested
  expect(ports.task.topLevelIds).toBe(nested)
  expect(ports.task.containerOf).toBe(raw.containerOf)
  expect(ports.task.atWork).toBe(raw.nodesAtWork)
  expect(ports.task.definition).toBe(raw.definition as never)
  expect(ports.execution).toBeUndefined()
  const context = { sentinel: 'context-1' }
  raw.opts.executionContext = context
  expect(ports.execution).toBe(context as never)
  const controller = new AbortController()
  raw.opts.signal = controller.signal
  expect(ports.signal).toBe(controller.signal)
  raw.opts.persistence = persistence('p-2')
  expect((ports.persistence.selection as unknown as { label: string }).label).toBe('p-2:selection')
  expect((ports.persistence.nodeExecution as unknown as { label: string }).label).toBe(
    'p-2:nodeExecution',
  )
  expect((ports.persistence.nodeRuns as unknown as { label: string }).label).toBe('p-2:nodeRuns')
  expect((ports.persistence.intents as unknown as { label: string }).label).toBe('p-2:intents')
  expect(ports.collaboration).toBe(raw.opts.taskDagCollaboration as never)
})

test('driveDagScope runs one quiescent scope through the bound ports', async () => {
  const { raw, state, calls } = fixture()
  const outcome = await driveDagScope(
    state,
    { scopeId: null, scopeIds: new Set(), containerRunId: null, iteration: 0, log },
    () => ({}) as never,
  )
  expect(outcome.kind).toBe('ok')
  // One frontier tick: deferred questions, the node_run list, open clarify, who was sent something or still waits for that,
  // then the frame read inside deriveFrontier — every read went through the state's current members.
  expect(calls.deferred).toEqual([['task-1', raw.nodesAtWork]])
  expect(calls['p-1:list']).toEqual([{ taskId: 'task-1' }])
  expect(calls.openClarify).toEqual(['task-1'])
  expect(calls.questionTargets).toEqual(['task-1'])
  // Nobody was sent anything: there is nobody to be left behind.
  expect(calls.leftBehind).toBeUndefined()
  expect(calls.handedBack).toBeUndefined()
  expect(calls['p-1:currentInFrame']).toEqual([['task-1', { containerRunId: null, iteration: 0 }]])
  // Ownerless fixture: no gate-successor read; no auto commit&push resume at a non-commit-push task.
  expect(calls.gate).toBeUndefined()
  expect(calls['p-1:familyHistory']).toBeUndefined()
})

test('node execution and auto commit&push stay the composition implementations', () => {
  const binding = readFileSync(
    resolve(import.meta.dir, '../src/modules/task-execution/composition/taskDagScope.ts'),
    'utf8',
  )
  expect(binding).toContain(
    'executeNode: (input) => executeNode(state, input, wrapperRuntimeFactory),',
  )
  expect(binding).toContain(
    'runAutoCommitPush(createAutoCommitPushPorts(state), node, iteration, log, earlier),',
  )
  // RFC-412: the commit&push tail is an engine body on its own ports.
  expect(binding).toContain(
    "import { runAutoCommitPush } from '../engine/node/commit-push/runCommitPush'",
  )
  expect(binding).toContain("import { executeNode } from './nodeExecution'")
})

/** Node `a` is held back by questions that are not sent, `queued` tells which of them go by themselves. Beside it there may be
 *  `b`, which breaks off or is a review with a document that waits. */
async function comesToRest(
  given: { readonly queued: readonly string[]; readonly beside?: 'breaks off' | 'waits' },
  containerRunId: string | null = null,
  handBack?: () => Promise<void>,
) {
  const { raw, state, calls } = fixture()
  const { queued, beside } = given
  const definition = {
    $schema_version: 6,
    name: 'wf',
    nodes: ['a', 'b'].map((id) => ({
      id,
      kind: id === 'b' && beside === 'waits' ? 'review' : 'agent-single',
      agentId: id,
    })),
    edges: [],
  }
  raw.definition = definition
  Object.assign(raw.opts.taskDagCollaboration as object, {
    loadQuestionTargets: () =>
      Promise.resolve({
        parked: new Set(['a']),
        queued: new Set(queued),
        owed: new Set(),
        untold: new Set(),
      }),
    ...(handBack === undefined ? {} : { handBackDeferredQuestions: handBack }),
  })
  if (beside === 'waits') {
    const document = {
      id: 'run-b',
      nodeId: 'b',
      status: 'awaiting_review',
      iteration: 0,
      containerRunId: null,
      parentNodeRunId: null,
      mergeState: null,
      rerunCause: null,
      supersededByReview: null,
    }
    const { selection, nodeExecution } = raw.opts.persistence as Record<
      'selection' | 'nodeExecution',
      object
    >
    Object.assign(selection, { currentInFrame: () => Promise.resolve(new Map([['b', document]])) })
    Object.assign(nodeExecution, { list: () => Promise.resolve([document]) })
  }
  const ports = createDagScopePorts(state, () => ({}) as never)
  const outcome = await runScope(
    {
      ...ports,
      task: { ...ports.task, definition: definition as never },
      executeNode: async () => ({ kind: 'failed', summary: 'b', message: 'it broke off' }),
    },
    {
      scopeId: containerRunId === null ? null : 'box',
      scopeIds: new Set(['a', ...(beside === undefined ? [] : ['b'])]),
      containerRunId,
      iteration: 0,
      log,
    },
  )
  return { kind: outcome.kind, handedBack: calls.handedBack }
}

// The page has no button for a question that goes by itself (RFC-120 §18.5). Whatever keeps one waiting for good, a person
// must get it back when the task stops (2026-12-31).
test.each([
  ['the task stops with nothing but these', ['task-1'], 'awaiting_human', { queued: ['a'] }, null],
  [
    'another question of the node waits for the person',
    undefined,
    'awaiting_human',
    { queued: [] },
    null,
  ],
  [
    'a wrapper stops, and the task may go on beside it',
    undefined,
    'awaiting_human',
    { queued: ['a'] },
    'run-1',
  ],
  [
    'the task has failed beside them',
    undefined,
    'failed',
    { queued: ['a'], beside: 'breaks off' },
    null,
  ],
  [
    'a document waits beside them',
    undefined,
    'awaiting_review',
    { queued: ['a'], beside: 'waits' },
    null,
  ],
] as const)(
  'questions that go by themselves are left to a person: %s',
  async (_, handedBack, kind, given, containerRunId) => {
    expect(await comesToRest(given, containerRunId)).toEqual({
      kind,
      handedBack: handedBack === undefined ? undefined : [...handedBack],
    })
  },
)

test('the task has stopped when the person has them back, and not before', async () => {
  const begun = Promise.withResolvers<void>()
  const goesOn = Promise.withResolvers<void>()
  let hasStopped = false
  const stops = comesToRest({ queued: ['a'] }, null, async () => {
    begun.resolve()
    await goesOn.promise
  }).then(({ kind }) => {
    hasStopped = true
    return kind
  })
  await begun.promise
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(hasStopped).toBe(false)
  goesOn.resolve()
  expect(await stops).toBe('awaiting_human')
})
