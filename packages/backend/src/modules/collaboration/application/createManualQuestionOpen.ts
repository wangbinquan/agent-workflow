// RFC-333 T7 — application command for one manual question plus its durable
// task-park obligation. Persistence details stay behind the exact store port.
// RFC-688 (RFC-294 S15 batch 7a): the open itself moved here from HEAD a7c921f7f's
// `infrastructure/manualQuestionOpenWriter.ts` — the time and three ids before the transaction, the serializable
// callback inline (task read, the two refusals, the projection and request, the journal's begin, the replay's bare
// `Error`, the insert, the journal's mark, the gate-opened event; PostgreSQL replays it on 40001, drawing the question
// id inside it again), the publication after the runner returns.

import { ulid } from 'ulid'
import { cleanText } from '@agent-workflow/shared'
import { sha256Hex } from '@/platform/contracts/hash'
import { ConflictError } from '@/platform/errors/domainErrors'
import {
  canonicalHumanGateValueJson,
  type CanonicalHumanGateRequest,
} from '../domain/canonicalGateRequest'
import {
  encodeManualQuestionOpenManifest,
  manualQuestionProjectionDigest,
  type ManualQuestionOpenManifest,
  type ManualQuestionProjection,
} from '../domain/manualQuestionOpen'
import type {
  CreateManualQuestionOpenInput,
  CreatedManualQuestionOpen,
  ManualQuestionOpenStore,
} from './ports/manualQuestionOpenWriter'

export type { CreateManualQuestionOpenInput }

export class ManualQuestionOpenCreation {
  constructor(private readonly store: ManualQuestionOpenStore) {}

  async create(input: CreateManualQuestionOpenInput): Promise<CreatedManualQuestionOpen> {
    const at = input.now ?? Date.now()
    // RFC-746 D: the operation keeps digests over both, so they are fit to store before those are made.
    const title = cleanText(input.title)
    const body = cleanText(input.body)
    const operationId = ulid(at)
    const questionId = ulid(at)
    const originNodeRunId = ulid(at)
    const created = await this.store.serializable(async (session) => {
      const task = (await session.taskContexts(input.taskId))[0]
      if (task === undefined) {
        throw new ConflictError('task-not-found', `task ${input.taskId} not found`)
      }
      if (task.status === 'done' || task.status === 'canceled') {
        throw new ConflictError(
          'task-terminal',
          `task ${input.taskId} became ${task.status} before the manual question was inserted; nothing inserted`,
        )
      }
      const question: ManualQuestionProjection = {
        id: questionId,
        taskId: input.taskId,
        originNodeRunId,
        questionId: ulid(at),
        questionTitle: title,
        sourceKind: 'manual',
        roleKind: 'designer',
        iteration: 0,
        loopIter: 0,
        defaultTargetNodeId: null,
        overrideTargetNodeId: input.targetNodeId,
        dispatchedAt: null,
        dispatchedBy: null,
        triggerRunId: null,
        stagedAt: at,
        stagedBy: input.actorUserId,
        autoDispatchDeferredAt: null,
        sealedAt: null,
        sealedBy: null,
        confirmation: 'open',
        confirmedBy: null,
        confirmedByRole: null,
        confirmedAt: null,
        lastReassignedBy: null,
        lastReassignedAt: null,
        manualBody: body,
        manualCreatedBy: input.actorUserId,
        createdAt: at,
        updatedAt: at,
      }
      const sourceSnapshotDigest = sha256Hex(
        canonicalHumanGateValueJson({
          taskId: input.taskId,
          title,
          body,
          targetNodeId: input.targetNodeId,
          actorUserId: input.actorUserId,
        }),
      )
      const gateRef = `questions:${input.taskId}:manual:${question.id}`
      const manifest: ManualQuestionOpenManifest = {
        schemaVersion: 1,
        kind: 'manual-question-open',
        gateRef,
        sourceSnapshotDigest,
        nodeProjectionDigest: manualQuestionProjectionDigest({ sourceSnapshotDigest, question }),
        committedEventRef: `manual-question-open:${operationId}`,
        question,
      }
      const manifestJson = encodeManualQuestionOpenManifest(manifest)
      const request: CanonicalHumanGateRequest = {
        schemaVersion: 1,
        taskId: input.taskId,
        gateKind: 'questions',
        operationKind: 'manual-question-open',
        gateRef,
        actorUserId: input.actorUserId,
        expectedTaskRevision: task.lifecycleEventRevision,
        expectedGateRevision: 0,
        payload: {
          kind: 'manual-question-open',
          questionId: question.id,
          targetNodeId: input.targetNodeId,
        },
      }
      const begun = await session.beginOperation({
        operationId,
        request,
        idempotencyKey: `manual-question-open:${question.id}`,
        now: at,
      })
      if (begun.replayed) throw new Error('fresh manual-question identity unexpectedly replayed')
      await session.insertQuestion(question)
      const operation = await session.markOperationPrepared({
        operationId,
        expectedClaimEpoch: begun.operation.claimEpoch,
        manifestJson,
        now: at,
      })
      const eventRef = await session.appendOpenedEvent({
        family: 'questions',
        gate: {
          taskId: input.taskId,
          nodeRunId: question.originNodeRunId,
          gateKind: 'questions',
          gateId: gateRef,
          roundId: null,
        },
        occurredAt: at,
        identity: { operationRef: operationId },
      })
      return {
        id: question.id,
        operation,
        manifest,
        eventRefs: eventRef === null ? [] : [eventRef],
      }
    })
    await this.store.publishAfterCommit(created.eventRefs)
    return created
  }
}
