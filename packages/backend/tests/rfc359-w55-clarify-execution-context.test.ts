import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { testReviewMutationQueue } from './helpers/reviewMutationQueue'
import { testExecutionPermits } from './helpers/executionPermits'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import { expect, test } from 'bun:test'
import {
  composeHumanGateTaskLockPort,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

type RecordValue = Record<string, unknown>
type Open = (input: RecordValue) => Promise<RecordValue>

// These entry cases only open a gate; unrelated write participants must stay unused.
function unusedParticipant(): never {
  throw new Error('unexpected task participant construction while opening clarify')
}
const taskExecutionParticipants: TaskExecutionParticipantBindings = {
  executionPermits: testExecutionPermits,
  reviewMutationQueue: testReviewMutationQueue,
  // RFC-526: the human-gate parks take the session's workspace presence (the local one in these tests).
  workspacePresence: createFileWorkspacePresenceQueries(),
  // RFC-534: and its terminal workspace prune policy (a park never reaches done / canceled).
  terminalWorkspacePrune: neverPruneTerminalWorkspaces,
  createTaskNodeStatusEventsParticipantInTx: unusedParticipant,
  createHumanGateNodeRunStateParticipantInTx: unusedParticipant,
  createTaskDecisionParticipantInTx: unusedParticipant,
  createHumanGateNodeRunMintParticipantInTx: unusedParticipant,
  createHumanGateTaskTransitionParticipantInTx: unusedParticipant,
  createHumanGateNodeRunMintOperations: unusedParticipant,
  createWorkgroupAssignmentRequeueParticipantInTx: unusedParticipant,
  createNodeRunWorkspaceRollback: unusedParticipant,
  rollbackWorkspaceToSnapshot: unusedParticipant,
  createHumanGatePersistenceParticipantInTx: unusedParticipant,
  createConsumedInputsParticipantInTx: unusedParticipant,
  createTaskClarifyDirectivePersistence: unusedParticipant,
  createTaskSubjectQueries: unusedParticipant,
  createRunSelectionReader: unusedParticipant,
  createNodeRunQueries: unusedParticipant,
  createTaskGateQueries: unusedParticipant,
  createNodeOutputQueries: unusedParticipant,
  nodeRunStatusCondition: unusedParticipant,
  taskGateOpenCondition: unusedParticipant,
  taskGateVisibleCondition: unusedParticipant,
}

// Execute the complete production entry functions with explicit fake ports.
// Loading their modules would initialize real application/DB dependencies.
// RFC-684: the round open is collaboration's application use case (`application/clarify/openRound.ts`, taking its reads,
// the human-gate park port and the command context factory as dependencies); the mechanics adapter keeps HEAD's one
// deferred import per site (now the use case) and takes the round store's dependency factories statically.
const LAZY: Readonly<Record<string, string>> = {
  "await import('../application/clarify/openRound')": 'await loadOpenRound()',
  "await import('../application/clarify/crossClarifyShortCircuit')": 'await loadShortCircuit()',
}
function extract<T>(path: string, name: string, ports: RecordValue): T {
  const source = readFileSync(resolve(import.meta.dir, '../src', path), 'utf8')
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const declaration = ast.statements.find(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  )
  if (declaration === undefined) throw new Error(`Missing production function ${name}`)
  let text = declaration.getText(ast).replace(/^export /, '')
  if (name === 'createCollaborationRuntimeMechanics') {
    const counts = Object.keys(LAZY).map((lazyImport) => text.split(lazyImport).length - 1)
    expect(counts).toEqual([1, 1])
    for (const [lazyImport, replacement] of Object.entries(LAZY))
      text = text.replaceAll(lazyImport, replacement)
  }
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(text)
  const bind = new Function(...Object.keys(ports), `${js}\nreturn ${name}`) as (
    ...values: unknown[]
  ) => T
  return bind(...Object.values(ports))
}

function fixture(ambient: object | undefined, parkFailure?: Error) {
  const stored = { id: 'round', intermediaryNodeRunId: 'gate-run' }
  const parks: RecordValue[] = []
  const prepared: RecordValue[] = []
  const received: RecordValue[] = []
  const opened: RecordValue[] = []
  const ambientReads: unknown[] = []
  const queried: string[] = []
  const commandContexts: unknown[] = []
  const db = {}
  // The use case's reads (RFC-684: the read port), recorded by member; the round projection only after the park.
  const reads = {
    async selfGateRounds() {
      queried.push('selfGateRounds')
      return []
    },
    async latestCrossIterations() {
      queried.push('latestCrossIterations')
      return []
    },
    async taskDefinitionContexts(taskId: string) {
      expect(taskId).toBe('task')
      queried.push('taskDefinitionContexts')
      return [{ name: 'task', workflowSnapshot: '{"nodes":[]}', lifecycleEventRevision: 7 }]
    },
    async roundById(roundId: string) {
      expect(roundId).toBe('round')
      queried.push('roundById')
      return stored
    },
  }
  const createRound = extract<
    (dependencies: RecordValue, input: RecordValue) => Promise<RecordValue>
  >('modules/collaboration/application/clarify/openRound.ts', 'createClarifyRound', {
    ClarifyEnvelopeBodySchema: { parse: (value: unknown) => value },
    ClarifyQuestionSchema: { parse: (value: unknown) => value },
    findSelfGateRunForShard: async () => undefined,
    sha256Hex: (value: string) => value,
    currentTaskExecutionContext: (taskId: unknown) => {
      ambientReads.push(taskId)
      return ambient
    },
    prepareClarifyGateOpen: async (context: unknown, input: RecordValue) => {
      expect(context).toBe(commandContexts.at(-1))
      prepared.push(input)
      return {
        kind: 'prepared',
        prepared: { taskId: input.taskId },
        roundId: 'round',
        nodeRunId: 'gate-run',
      }
    },
    log: { warn() {} },
  })
  const compose = extract<
    (
      database: object,
      dependencies: {
        taskLock: typeof composeHumanGateTaskLockPort
        taskExecutionParticipants: TaskExecutionParticipantBindings
      },
    ) => {
      openAgentClarify: Open
    }
  >(
    'modules/collaboration/infrastructure/collaborationRuntimeMechanics.ts',
    'createCollaborationRuntimeMechanics',
    {
      isTaskClarifySuppressed: () => false,
      dismissOpenClarifyParksForAutonomous: () => undefined,
      createClarifyRoundReads: () => reads,
      createWorkgroupClarifyDependencies: () => ({}),
      createCrossClarifyShortCircuitDependencies: () => ({}),
      // RFC-399 A8 / RFC-526: the round store builds the park port with collaboration's gate-open scope, the root
      // handle and the deployment's policies; here the port records what the use case hands it.
      createClarifyRoundOpenDependencies: (input: RecordValue) => {
        opened.push(input)
        return {
          reads,
          park: {
            async park(request: RecordValue) {
              parks.push(request)
              if (parkFailure !== undefined) throw parkFailure
            },
          },
          commandContext: () => {
            const context = {}
            commandContexts.push(context)
            return context
          },
        }
      },
      loadShortCircuit: async () => ({}),
      loadOpenRound: async () => ({
        createClarifyRound: (dependencies: RecordValue, input: RecordValue) => {
          received.push(input)
          return createRound(dependencies, input)
        },
      }),
    },
  )
  return {
    // RFC-395 O2: use the same required-port factory as crossContextClosure.ts.
    open: compose(db, {
      taskLock: composeHumanGateTaskLockPort,
      taskExecutionParticipants,
    }).openAgentClarify,
    parks,
    prepared,
    received,
    opened,
    ambientReads,
    queried,
    commandContexts,
    db,
  }
}

function input(kind: 'self' | 'cross', context?: object): RecordValue {
  return {
    kind,
    taskId: 'task',
    askingNodeId: 'agent',
    askingNodeRunId: 'agent-run',
    intermediaryNodeId: 'gate',
    frame: { containerRunId: 'wrapper', iteration: 3 },
    questions: [{ id: 'q', title: 'Question' }],
    ...(kind === 'self'
      ? { askingShardKey: null, iteration: 2 }
      : { targetConsumerNodeId: 'consumer', loopIter: 3 }),
    ...(context === undefined ? {} : { executionContext: context }),
  }
}

for (const kind of ['self', 'cross'] as const) {
  test(`clarify ${kind} preserves the explicit execution context through round parking`, async () => {
    for (const ambient of [undefined, { task: 'another-context' }]) {
      const context = Object.freeze({ task: 'current-execution' })
      const h = fixture(ambient)
      const result = await h.open(input(kind, context))
      // RFC-684: the infrastructure inputs (handle, task lock) go to the round store's dependency factory.
      expect(h.opened[0]?.taskLock).toBe(composeHumanGateTaskLockPort)
      expect(h.opened[0]?.db).toBe(h.db)
      expect(h.opened[0]?.taskExecutionParticipants).toBe(taskExecutionParticipants)
      expect(Object.hasOwn(h.received[0]!, 'taskLock')).toBe(false)
      expect(h.received[0]?.executionContext).toBe(context)
      expect(h.parks[0]?.executionContext).toBe(context)
      expect(h.commandContexts).toHaveLength(1)
      expect(h.ambientReads).toEqual([])
      expect(h.prepared[0]?.containerRunId).toBe('wrapper')
      expect(h.prepared[0]?.iteration).toBe(kind === 'self' ? 2 : 0)
      expect(result).toEqual({ intermediaryNodeRunId: 'gate-run' })
    }
  })

  test(`clarify ${kind} retains ambient and ownerless fallback for legacy callers`, async () => {
    for (const ambient of [{ task: 'ambient-execution' }, undefined]) {
      const h = fixture(ambient)
      await h.open(input(kind))
      expect(Object.hasOwn(h.received[0]!, 'executionContext')).toBe(false)
      expect(h.ambientReads).toEqual(['task'])
      expect(h.parks[0]?.executionContext).toBe(ambient)
      expect(Object.hasOwn(h.parks[0]!, 'executionContext')).toBe(ambient !== undefined)
    }
  })

  test(`clarify ${kind} propagates a parking failure before reading a round projection`, async () => {
    const error = new Error('park failed')
    const h = fixture(undefined, error)
    await expect(h.open(input(kind, {}))).rejects.toBe(error)
    expect(h.parks).toHaveLength(1)
    // RFC-684: the reads go through the read port; the round projection (`roundById`) is never reached.
    expect(h.queried).toEqual(
      kind === 'self'
        ? ['taskDefinitionContexts']
        : ['latestCrossIterations', 'taskDefinitionContexts'],
    )
  })
}
