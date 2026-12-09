import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { and, eq, inArray } from 'drizzle-orm'
import type {
  HumanGateNodeRunMintOperations,
  HumanGateNodeRunMintParticipantInTx,
  HumanGateNodeRunStateParticipantInTx,
  HumanGateTaskTransitionParticipantInTx,
  TaskDecisionParticipantInTx,
  TaskNodeStatusEventsParticipantInTx,
  WorkgroupAssignmentRequeueParticipantInTx,
} from '../public/participants'
import type {
  HumanGateNodeRunMintRequest,
  HumanGateNodeRunSetRequest,
  HumanGateNodeRunTransitionRequest,
  HumanGateTaskNodeStatusesRequest,
  HumanGateTaskTransitionRequest,
  WorkgroupAssignmentRequeueRequest,
} from '../application/ports/humanGateTaskParticipants'
import type { AcceptHumanGateDecisionInput } from '../application/acceptHumanGateDecision'
import { appendTaskNodeStatusesCommittedEvent } from './taskLifecycleCommittedEvents'
import { setNodeRunStatusTx, transitionNodeRunStatusTx } from './nodeRunLifecycleTransition'
import { acceptHumanGateDecisionTx } from './taskDecisionParticipant'
import {
  createNodeRunMintParticipantInTx,
  type NodeRunMintParticipantInTx,
} from './nodeRunMintParticipant'
import { transitionHumanGateTask } from './humanGateTaskTransition'
import { DrizzleNodeRunLifecyclePersistence } from './nodeRunLifecyclePersistence'

// Private capability bindings, never a shared transaction or a cached participant instance.
const transactions = new WeakMap<object, PersistenceTx>()
const mintParticipants = new WeakMap<object, NodeRunMintParticipantInTx>()

export function createTaskNodeStatusEventsParticipantInTx(
  tx: PersistenceTx,
): TaskNodeStatusEventsParticipantInTx {
  const participant = Object.freeze({
    append: (input: HumanGateTaskNodeStatusesRequest) =>
      appendTaskNodeStatusesCommittedEvent(transactions.get(participant)!, input),
  }) as TaskNodeStatusEventsParticipantInTx
  transactions.set(participant, tx)
  return participant
}

export function createHumanGateNodeRunStateParticipantInTx(
  tx: PersistenceTx,
): HumanGateNodeRunStateParticipantInTx {
  const participant = Object.freeze({
    setNodeRunStatus: (input: HumanGateNodeRunSetRequest) =>
      setNodeRunStatusTx({ ...input, tx: transactions.get(participant)! }),
    transitionNodeRunStatus: (input: HumanGateNodeRunTransitionRequest) =>
      transitionNodeRunStatusTx({ ...input, tx: transactions.get(participant)! }),
  }) as HumanGateNodeRunStateParticipantInTx
  transactions.set(participant, tx)
  return participant
}

export function createTaskDecisionParticipantInTx(tx: PersistenceTx): TaskDecisionParticipantInTx {
  const participant = Object.freeze({
    acceptGateDecisionTx: (input: AcceptHumanGateDecisionInput) =>
      acceptHumanGateDecisionTx(transactions.get(participant)!, input),
  }) as TaskDecisionParticipantInTx
  transactions.set(participant, tx)
  return participant
}

export function createHumanGateNodeRunMintParticipantInTx(
  tx: PersistenceTx,
): HumanGateNodeRunMintParticipantInTx {
  const mint = createNodeRunMintParticipantInTx(tx)
  const participant = Object.freeze({
    mint: (input: HumanGateNodeRunMintRequest) => mintParticipants.get(participant)!.mint(input),
  }) as HumanGateNodeRunMintParticipantInTx
  mintParticipants.set(participant, mint)
  return participant
}

export function createHumanGateTaskTransitionParticipantInTx(
  tx: PersistenceTx,
): HumanGateTaskTransitionParticipantInTx {
  const participant = Object.freeze({
    transition: (input: HumanGateTaskTransitionRequest) =>
      transitionHumanGateTask(transactions.get(participant)!, input),
  }) as HumanGateTaskTransitionParticipantInTx
  transactions.set(participant, tx)
  return participant
}

// RFC-677 (RFC-294 S17 batch 12, entry F): the statement moved verbatim from collaboration's autonomous clarify dismissal
// (`collaborationWorkgroupClarify.ts`); the caller keeps the mode, the transition check and the clock. The participant
// closes over the caller's transaction (no registry entry: it records no module state).
async function requeueAwaitingHumanAssignments(
  tx: PersistenceTx,
  input: WorkgroupAssignmentRequeueRequest,
): Promise<readonly string[]> {
  const { workgroupAssignments } = tablesOf(tx)
  const requeued = await tx
    .update(workgroupAssignments)
    .set({
      status: input.to,
      nodeRunId: null,
      ...(input.clearAssignee ? { assigneeMemberId: null } : {}),
      updatedAt: input.updatedAt,
    })
    .where(
      and(
        inArray(workgroupAssignments.id, [...input.assignmentIds]),
        eq(workgroupAssignments.taskId, input.taskId),
        eq(workgroupAssignments.status, 'awaiting_human'),
      ),
    )
    .returning({ id: workgroupAssignments.id })
  return requeued.map((assignment) => assignment.id)
}

export function createWorkgroupAssignmentRequeueParticipantInTx(
  tx: PersistenceTx,
): WorkgroupAssignmentRequeueParticipantInTx {
  return Object.freeze({
    requeueAwaitingHuman: (input: WorkgroupAssignmentRequeueRequest) =>
      requeueAwaitingHumanAssignments(tx, input),
  }) as WorkgroupAssignmentRequeueParticipantInTx
}

export function createHumanGateNodeRunMintOperations(
  db: PersistenceDb,
): HumanGateNodeRunMintOperations {
  const persistence = new DrizzleNodeRunLifecyclePersistence(db)
  return Object.freeze({ mint: (input: HumanGateNodeRunMintRequest) => persistence.mint(input) })
}
