// RFC-712 (I-13, I-18) — the task-execution side of a provider switch's drain.
//
// I-13: a daemon-level interruption (shutdown, provider-session pause or close) makes the DAG scope wait for every
// in-flight node to settle before it returns, so the node's own abort path (terminal row, process-effect settlement)
// writes before the driver settles and the session pause completes. A user cancel keeps its hard short-circuit.
// Before RFC-712 the scope returned at once on any abort and the nodes wrote the frozen source afterwards.
// I-18: the collaboration consumer of the event center awaits `observe` (its delivery class promises the row exists).
import { describe, expect, test } from 'bun:test'
import {
  DAEMON_SHUTDOWN_ABORT_REASON,
  PROVIDER_SESSION_CLOSE_ABORT_REASON,
  PROVIDER_SESSION_PAUSE_ABORT_REASON,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { runScope } from '@/modules/task-execution/engine/scope/runScope'
import type {
  DagNodeOutcome,
  DagScopePorts,
} from '@/modules/task-execution/application/ports/dagScope'
import { createCollaborationDurableConsumerDefinitions } from '@/modules/collaboration/application/collaborationCommittedEventConsumers'
import { createLogger } from '@/platform/logging/logger'

const log = createLogger('rfc712-test')

function scope(signal: AbortSignal) {
  const definition = {
    $schema_version: 6,
    inputs: [],
    nodes: [
      { id: 'fast', kind: 'agent-single', agentId: 'a' },
      { id: 'slow', kind: 'script' },
    ],
    edges: [],
  } as unknown as WorkflowDefinition
  const events: string[] = []
  const slowSettle = Promise.withResolvers<DagNodeOutcome>()
  const fastSettle = Promise.withResolvers<DagNodeOutcome>()
  const ports: DagScopePorts = {
    task: {
      taskId: 't1',
      rowId: 't1',
      definition,
      autoCommitPush: false,
      topLevelIds: new Set(['fast', 'slow']),
      containerOf: new Map(),
      atWork: new Set(),
    },
    execution: undefined,
    signal,
    persistence: {
      selection: {
        familyHistory: async () => [],
        currentInFrame: async () => new Map(),
      },
      nodeExecution: { list: async () => [] },
      nodeRuns: { transition: async () => undefined },
      intents: { hasPendingGateSuccessor: async () => false },
    } as unknown as DagScopePorts['persistence'],
    collaboration: {
      autoDispatchDeferredQuestions: async () => {},
      handBackDeferredQuestions: async () => {},
      dispatchQuestionsLeftBehind: async () => false,
      loadOpenClarifyEvidence: async () => ({
        clarifyNodeIds: new Set(),
        askingRunIds: new Set(),
      }),
      loadQuestionTargets: async () => ({
        parked: new Set(),
        queued: new Set(),
        untold: new Set(),
      }),
    },
    executeNode: async ({ node }) => {
      events.push(`start:${node.id}`)
      const outcome = await (node.id === 'slow' ? slowSettle.promise : fastSettle.promise)
      events.push(`settled:${node.id}`)
      return outcome
    },
    commitPush: async () => ({}),
  }
  return { ports, events, slowSettle, fastSettle }
}

const CANCELED: DagNodeOutcome = { kind: 'canceled', summary: 'aborted', message: 'signal aborted' }

async function runInterrupted(reason: unknown) {
  const controller = new AbortController()
  const fx = scope(controller.signal)
  let returned = false
  const running = runScope(fx.ports, {
    scopeId: null,
    scopeIds: new Set(['fast', 'slow']),
    containerRunId: null,
    iteration: 0,
    log,
  }).then((outcome) => {
    returned = true
    fx.events.push('scope-returned')
    return outcome
  })
  await Bun.sleep(5)
  expect(fx.events).toEqual(['start:fast', 'start:slow'])
  if (reason === undefined) controller.abort()
  else controller.abort(reason)
  // The fast node's abort path settles at once; the slow one (its child still exiting) later.
  fx.fastSettle.resolve(CANCELED)
  await Bun.sleep(5)
  const returnedBeforeSlowSettled = returned
  fx.slowSettle.resolve(CANCELED)
  const outcome = await running
  return { outcome, events: fx.events, returnedBeforeSlowSettled }
}

describe('RFC-712 runScope drains in-flight nodes on a daemon-level interruption (I-13)', () => {
  for (const reason of [
    PROVIDER_SESSION_PAUSE_ABORT_REASON,
    PROVIDER_SESSION_CLOSE_ABORT_REASON,
    DAEMON_SHUTDOWN_ABORT_REASON,
  ]) {
    test(`${reason}: the scope returns only after every node has settled`, async () => {
      const { outcome, events, returnedBeforeSlowSettled } = await runInterrupted(reason)
      expect(returnedBeforeSlowSettled).toBe(false)
      expect(outcome.kind).toBe('canceled')
      expect(events.indexOf('settled:slow')).toBeLessThan(events.indexOf('scope-returned'))
    })
  }

  test('a user cancel keeps the hard short-circuit', async () => {
    const { outcome, events, returnedBeforeSlowSettled } = await runInterrupted(undefined)
    expect(returnedBeforeSlowSettled).toBe(true)
    expect(outcome.kind).toBe('canceled')
    expect(events.indexOf('scope-returned')).toBeLessThan(events.indexOf('settled:slow'))
  })

  test('a node rejecting during the interruption still lets its siblings settle first', async () => {
    const controller = new AbortController()
    const fx = scope(controller.signal)
    const running = runScope(fx.ports, {
      scopeId: null,
      scopeIds: new Set(['fast', 'slow']),
      containerRunId: null,
      iteration: 0,
      log,
    }).then(
      () => 'resolved',
      (error: unknown) => {
        fx.events.push('scope-rejected')
        return error
      },
    )
    await Bun.sleep(5)
    controller.abort(PROVIDER_SESSION_PAUSE_ABORT_REASON)
    fx.fastSettle.reject(new Error('node bookkeeping failed'))
    await Bun.sleep(5)
    expect(fx.events).not.toContain('scope-rejected')
    fx.slowSettle.resolve(CANCELED)
    expect(await running).toBeInstanceOf(Error)
    expect(fx.events.indexOf('settled:slow')).toBeLessThan(fx.events.indexOf('scope-rejected'))
  })
})

describe('RFC-712 the collaboration consumer awaits the event center observation (I-18)', () => {
  test('the delivery is accepted only after observe has written', async () => {
    const observed = Promise.withResolvers<void>()
    const events: string[] = []
    const [consumer] = createCollaborationDurableConsumerDefinitions({
      markStatistics: async () => undefined,
      events: {
        async observe() {
          events.push('observe-started')
          await observed.promise
          events.push('observe-written')
        },
      },
      nudgeContinuation() {},
      enqueueReviewDistill() {},
    })
    expect(consumer!.id).toBe('event-center.collaboration')
    const handled = Promise.resolve(
      consumer!.handle({
        eventId: 'clarify-opened-t1',
        eventGroupId: 'group',
        eventGroupOrdinal: 0,
        schemaVersion: 1,
        producer: 'collaboration',
        family: 'clarify',
        aggregate: { kind: 'clarify-round', id: 'round-1', seq: 1 },
        operationRef: 'operation',
        correlationRef: null,
        causationRef: null,
        occurredAt: '2026-12-16T00:00:00.000Z',
        type: 'collaboration.human-gate-opened.v1',
        payload: {
          gate: {
            taskId: 't1',
            nodeRunId: 'run-1',
            gateKind: 'clarify',
            gateId: 'gate-1',
            roundId: 'round-1',
          },
          gateStatus: 'open',
          projectionFrames: [],
        },
      } as never),
    ).then(() => events.push('handled'))
    await Bun.sleep(5)
    expect(events).toEqual(['observe-started'])
    observed.resolve()
    await handled
    expect(events).toEqual(['observe-started', 'observe-written', 'handled'])
  })
})
