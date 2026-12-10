// RFC-633 §2.3 / D7 (design/RFC-633-observability-complete-live-statistics/design.md) — the
// digital-employee, development-automation and workgroup-room write sites that carry no committed
// event tell the "facts changed" sink.
//
// Why this test exists: these writes changed a statistics unit's facts without any signal, so the
// projection kept the old numbers until the next sweep:
//   - a case's lifecycle transition reaches the event center only through its outbox — the case
//     is announced once the outbox entry was published (`runOneOutbox`), and once an exhausted
//     entry settled its round or blocked / ended the case;
//   - a case's rounds, metering receipts, members and owner (`runtimeStore.ts`) and its approval
//     sagas (`employeePlatformWorkItemRows.ts`; RFC-664 moved them to digital employee, the table's owner);
//   - the workgroup room's messages, assignments, gates and configuration (`application/workgroup/taskRoomCommands.ts`).
// The outbox path is driven for real against fakes; the stores and the room, whose fixtures need
// whole cases and rooms, are locked at the source: each write method announces its unit.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

import {
  DigitalEmployeeRuntimeService,
  type DigitalEmployeeRuntimeServiceDependencies,
} from '../src/modules/digital-employee/application/runtimeService'
import type { ProcessFactChange } from '../src/platform/contracts/processFactChanges'

const SRC = resolve(import.meta.dir, '../src')

function outboxService(input: {
  readonly outbox: {
    id: string
    caseId: string | null
    kind: string
    payloadJson: string
    attemptCount: number
  }
  readonly observe: () => Promise<unknown>
}) {
  const told: ProcessFactChange[] = []
  const log: string[] = []
  const store = {
    async claimOutbox() {
      return input.outbox
    },
    async getCase() {
      return { state: 'active', executionPolicyRevision: 1 }
    },
    async completeOutbox() {
      log.push('completed')
    },
    async retryOutbox() {
      log.push('retried')
    },
    async listRounds() {
      return []
    },
    async blockCase() {
      log.push('blocked')
    },
    async terminateCase() {
      log.push('terminated')
    },
  }
  const service = new DigitalEmployeeRuntimeService({
    store,
    authoringStore: {
      async getCurrentExecutionPolicy() {
        return null
      },
      async getExecutionPolicyRevision() {
        return null
      },
    },
    eventCenter: { observe: input.observe },
    platformWorkItems: {},
    inputUploads: {},
    inputArtifacts: {},
    runtimeCodecs: [],
    currentTypeRefs: [],
    executionContracts: {},
    reactionExecution: { port: {}, artifacts: {} },
    workerId: 'rfc633-worker',
    processFactChanges: { changed: (change: ProcessFactChange) => void told.push(change) },
  } as unknown as DigitalEmployeeRuntimeServiceDependencies)
  return { service, told, log }
}

describe('RFC-633 digital-employee outbox publication', () => {
  test('a published lifecycle entry announces its case as a transition', async () => {
    const { service, told, log } = outboxService({
      outbox: {
        id: 'outbox-1',
        caseId: 'case-1',
        kind: 'event-publish',
        payloadJson: JSON.stringify({ dedupeKey: 'case-lifecycle:case-1:2' }),
        attemptCount: 1,
      },
      observe: async () => ({}),
    })
    expect(await service.runOneOutbox()).toBe('completed')
    expect(log).toEqual(['completed'])
    expect(told).toEqual([{ caseIds: ['case-1'], urgency: 'transition' }])
  })

  test('an exhausted entry that blocked its case announces it; a retried one does not', async () => {
    const exhausted = outboxService({
      outbox: {
        id: 'outbox-2',
        caseId: 'case-2',
        kind: 'event-publish',
        payloadJson: JSON.stringify({ dedupeKey: 'x' }),
        attemptCount: 9,
      },
      observe: async () => {
        throw new Error('event center down')
      },
    })
    expect(await exhausted.service.runOneOutbox()).toBe('retried')
    expect(exhausted.log).toEqual(['retried', 'blocked'])
    expect(exhausted.told).toEqual([{ caseIds: ['case-2'], urgency: 'transition' }])

    const retried = outboxService({
      outbox: {
        id: 'outbox-3',
        caseId: 'case-3',
        kind: 'event-publish',
        payloadJson: JSON.stringify({ dedupeKey: 'y' }),
        attemptCount: 0,
      },
      observe: async () => {
        throw new Error('event center down')
      },
    })
    expect(await retried.service.runOneOutbox()).toBe('retried')
    expect(retried.log).toEqual(['retried'])
    expect(retried.told).toEqual([])
  })

  test('a case-less entry tells nobody', async () => {
    const { service, told } = outboxService({
      outbox: {
        id: 'outbox-4',
        caseId: null,
        kind: 'event-publish',
        payloadJson: JSON.stringify({ dedupeKey: 'z' }),
        attemptCount: 1,
      },
      observe: async () => ({}),
    })
    expect(await service.runOneOutbox()).toBe('completed')
    expect(told).toEqual([])
  })
})

/** The method (object-literal method or class member) bodies of one source file, by name. */
function methodBodies(path: string): ReadonlyMap<string, string> {
  const text = readFileSync(resolve(SRC, path), 'utf8')
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const bodies = new Map<string, string>()
  const visit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.body !== undefined)
      bodies.set(node.name.text, node.body.getText(source))
    ts.forEachChild(node, visit)
  }
  visit(source)
  return bodies
}

describe('RFC-633 event-less write methods announce their unit (source)', () => {
  test('the case runtime store: rounds, metering, members and owner', () => {
    const bodies = methodBodies('modules/digital-employee/infrastructure/runtimeStore.ts')
    for (const method of [
      'recordMetering',
      'replaceCaseMembers',
      'createRound',
      'markRoundRunning',
      'retryRound',
      'settleRound',
    ]) {
      expect(bodies.get(method), `${method} is missing`).toBeDefined()
      expect(bodies.get(method)!, `${method} must announce its case`).toContain('caseFactsChanged(')
    }
  })

  test('the approval sagas: submission and observation', () => {
    // RFC-664: the approval saga statements moved to digital employee (the owner of `employee_approval_sagas`).
    const bodies = methodBodies(
      'modules/digital-employee/infrastructure/employeePlatformWorkItemRows.ts',
    )
    for (const method of ['recordApprovalSubmission', 'recordApprovalObservation'])
      expect(bodies.get(method)!, `${method} must announce its case`).toContain('approvalsChanged(')
  })

  test('the outbox runner announces after the entry completed', () => {
    const body = methodBodies('modules/digital-employee/application/runtimeService.ts').get(
      'runOneOutbox',
    )!
    const completed = body.lastIndexOf(
      'await this.#store.completeOutbox(outbox.id, this.#workerId, this.#now())',
    )
    expect(completed).toBeGreaterThan(-1)
    expect(body.indexOf('this.#caseFactsChanged(', completed)).toBeGreaterThan(completed)
  })

  test('every committed room command announces its task after its transaction; save-as-workflow (it only reads the room) does not', () => {
    // RFC-678: the room moved into task-execution with its tables (the commands file unchanged). RFC-679: the commands are
    // the room's application use cases now (same bodies).
    const bodies = methodBodies('modules/task-execution/application/workgroup/taskRoomCommands.ts')
    for (const command of [
      'postMessage',
      'deliverAssignment',
      'confirmGate',
      'confirmDynamicWorkflow',
      'updateConfig',
      'cancelAssignment',
    ]) {
      const body = bodies.get(command)
      expect(body, `${command} is missing`).toBeDefined()
      const transaction = body!.indexOf('await withTransaction(')
      expect(transaction, `${command} has no transaction`).toBeGreaterThan(-1)
      expect(
        body!.indexOf('factsChanged(input.taskId)', transaction),
        `${command} must announce its task after the transaction`,
      ).toBeGreaterThan(transaction)
    }
    expect(bodies.get('saveDynamicWorkflow')).not.toContain('factsChanged(')
  })

  test('the task-execution write sites announce through the per-database sink', () => {
    const read = (path: string) => readFileSync(resolve(SRC, path), 'utf8')
    for (const path of [
      'modules/task-execution/infrastructure/nodeRunMintParticipant.ts',
      'modules/task-execution/infrastructure/nodeRunWriteProtocol.ts',
      'modules/task-execution/infrastructure/humanGatePersistenceParticipant.ts',
      'modules/task-execution/infrastructure/workgroupTaskRoomTaskParticipant.ts',
      'modules/task-execution/infrastructure/workgroupTurnsPersistence.ts',
      'modules/task-execution/infrastructure/taskRecoveryOperations.ts',
      'modules/task-execution/infrastructure/taskRepairStore.ts',
    ])
      expect(read(path), path).toContain('taskFactsChangedAfterCommit(')
    for (const path of [
      // RFC-674: the member replacement's transaction moved verbatim into the membership store.
      'modules/collaboration/infrastructure/taskMembershipStore.ts',
      'modules/collaboration/infrastructure/reviewRepairParticipant.ts',
    ])
      expect(read(path), path).toContain('collaborationFactsChangedAfterCommit(')
  })
})
