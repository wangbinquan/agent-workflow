// RFC-333 / RFC-349 / RFC-359 — the quick clarify decision's replay and preparation. RFC-693 (RFC-294 S15 batch 11):
// moved from HEAD fccd590's `infrastructure/clarifyDecision.ts`. The replay and the gate revision capture read through
// the root read port; the prepared participant (`ClarifySealDecisionParticipantInTx`) is accepted by the answer seal on
// its transaction (`application/clarify/sealRound.ts` → the seal session's `acceptDecision`) and opens its session on
// that transaction through the dependency member `session` — the callback below is HEAD's `acceptTx` body: the staleness
// check, the legacy seed revision, the decision journal's begin / mark prepared / commit / complete, task-execution's
// gate decision participant and the committed decision event, every refusal thrown inside it (a throw rolls the seal
// back). The journal stays in infrastructure, reached through the session's members (RFC-685).
import type { CanonicalHumanGateRequest } from '../../domain/canonicalGateRequest'
import {
  canonicalHumanGateRequestHash,
  canonicalHumanGateValueJson,
  deriveHumanGateCompatibilityKey,
} from '../../domain/canonicalGateRequest'
import {
  clarifyDecisionPayload,
  decodeClarifyDecisionManifest,
  decodeClarifyDecisionReceipt,
  encodeClarifyDecisionManifest,
  encodeClarifyDecisionReceipt,
  type ClarifyDecisionManifest,
  type ClarifyDecisionReceiptEnvelope,
} from '../../domain/clarifyDecision'
import { gateDecisionReceipt } from '../../domain/gateReceipt'
import type { HumanGateTaskLockPort } from '../../composition/required-ports'
import type {
  ClarifyDecisionDependencies,
  ClarifyDecisionJournalPorts,
  ClarifyDecisionRequest,
  ClarifyDecisionSession,
  PreparedClarifyDecision,
} from '../ports/clarifyDecision'
import type { ClarifySealDecisionParticipantInTx } from '../ports/clarifySealDecisionParticipant'
import { humanGateNodeProjectionFence } from '@/modules/task-execution/public/participants'
import type { HistoryRestrictionPort } from '@/platform/contracts/historyRestriction'
import { sha256Hex } from '@/platform/contracts/hash'
import { ConflictError } from '@/platform/errors/domainErrors'
import { ulid } from 'ulid'

async function ensureLegacyClarifyGateRevision(input: {
  session: ClarifyDecisionSession
  journal: ClarifyDecisionJournalPorts
  taskId: string
  originNodeRunId: string
  expectedTaskRevision: number
  now: number
}): Promise<number> {
  const gateRef = `clarify:${input.originNodeRunId}`
  const current = await input.session.latestGateRevision(input.journal, gateRef)
  if (current !== 0) return current
  const request: CanonicalHumanGateRequest = {
    schemaVersion: 1,
    taskId: input.taskId,
    gateKind: 'clarify',
    operationKind: 'legacy-seed',
    gateRef,
    actorUserId: null,
    expectedTaskRevision: input.expectedTaskRevision,
    expectedGateRevision: 0,
    payload: {
      kind: 'legacy-seed',
      factDigest: sha256Hex(
        canonicalHumanGateValueJson({
          taskId: input.taskId,
          originNodeRunId: input.originNodeRunId,
        }),
      ),
    },
  }
  const begun = await input.session.beginOperation(input.journal, {
    operationId: ulid(input.now),
    request,
    idempotencyKey: `legacy:clarify:${input.originNodeRunId}:1`,
    now: input.now,
  })
  await input.session.commitOperation(input.journal, {
    operationId: begun.operation.id,
    expectedClaimEpoch: begun.operation.claimEpoch,
    receiptJson: canonicalHumanGateValueJson({
      schemaVersion: 1,
      kind: 'legacy-seed',
      gateRef,
      gateRevision: 1,
    }),
    now: input.now,
  })
  await input.session.completeOperation(input.journal, {
    operationId: begun.operation.id,
    expectedClaimEpoch: begun.operation.claimEpoch,
    now: input.now,
  })
  return 1
}

export async function replayCommittedClarifyDecision(
  dependencies: ClarifyDecisionDependencies,
  input: ClarifyDecisionRequest,
): Promise<ClarifyDecisionReceiptEnvelope | null> {
  const gateRef = `clarify:${input.originNodeRunId}`
  const payload = clarifyDecisionPayload(input)
  const rows = await dependencies.reads.decisionOperations(input.taskId, gateRef)
  const explicit = input.decision.idempotencyKey
  const candidate = rows.find((row) => {
    if (explicit !== undefined && row.idempotencyKey !== explicit) return false
    if (row.receiptJson === null || row.actorUserId !== input.actorUserId) return false
    let manifest: ClarifyDecisionManifest
    try {
      manifest = decodeClarifyDecisionManifest(row.manifestJson)
    } catch {
      return false
    }
    const request: CanonicalHumanGateRequest = {
      schemaVersion: 1,
      taskId: input.taskId,
      gateKind: 'clarify',
      operationKind: 'decide',
      gateRef,
      actorUserId: input.actorUserId,
      expectedTaskRevision: input.decision.expectedTaskRevision ?? row.expectedTaskRevision,
      expectedGateRevision: input.decision.expectedGateRevision ?? row.expectedGateRevision,
      payload,
    }
    const legacyRequest: CanonicalHumanGateRequest | null =
      manifest.request.payload.kind === 'clarify-decision' &&
      manifest.request.payload.actorRole === undefined
        ? {
            ...request,
            payload: {
              kind: 'clarify-decision',
              roundId: payload.roundId,
              directive: payload.directive,
              answersJson: payload.answersJson,
              releaseGate: payload.releaseGate,
            },
          }
        : null
    return (
      (canonicalHumanGateRequestHash(request) === row.requestHash ||
        (legacyRequest !== null &&
          canonicalHumanGateRequestHash(legacyRequest) === row.requestHash)) &&
      canonicalHumanGateRequestHash(manifest.request) === row.requestHash
    )
  })
  if (candidate === undefined) {
    if (explicit !== undefined && rows.some((row) => row.idempotencyKey === explicit)) {
      throw new ConflictError(
        'human-gate-idempotency-conflict',
        'clarify decision idempotency key is already bound to another request',
      )
    }
    return null
  }
  return decodeClarifyDecisionReceipt(candidate.receiptJson!)
}

export async function prepareClarifyDecision(
  dependencies: ClarifyDecisionDependencies,
  input: ClarifyDecisionRequest &
    Readonly<{
      taskLock: HumanGateTaskLockPort
      historyRestrictions: HistoryRestrictionPort
      taskRevision: number
    }>,
): Promise<PreparedClarifyDecision> {
  const gateRef = `clarify:${input.originNodeRunId}`
  const latestGateRevision =
    (await dependencies.reads.latestGateRevisions(gateRef))[0]?.revision ?? 0
  const capturedGateRevision =
    input.decision.expectedGateRevision ?? (latestGateRevision === 0 ? 1 : latestGateRevision)
  const request: CanonicalHumanGateRequest = {
    schemaVersion: 1,
    taskId: input.taskId,
    gateKind: 'clarify',
    operationKind: 'decide',
    gateRef,
    actorUserId: input.actorUserId,
    expectedTaskRevision: input.decision.expectedTaskRevision ?? input.taskRevision,
    expectedGateRevision: capturedGateRevision,
    payload: clarifyDecisionPayload(input),
  }
  const manifest: ClarifyDecisionManifest = {
    schemaVersion: 1,
    kind: 'clarify-decision',
    request,
    sourceNodeRunIds: [input.originNodeRunId],
    workspaceRollbackPlan: null,
  }
  const manifestJson = encodeClarifyDecisionManifest(manifest)
  const operationId = ulid()
  const idempotencyKey = input.decision.idempotencyKey ?? deriveHumanGateCompatibilityKey(request)
  const capture: PreparedClarifyDecision['capture'] = {}
  const participant: ClarifySealDecisionParticipantInTx = {
    async acceptTx(sealed) {
      if (
        sealed.taskId !== input.taskId ||
        sealed.roundId !== input.roundId ||
        sealed.originNodeRunId !== input.originNodeRunId ||
        !sealed.roundFullySealed
      ) {
        throw new ConflictError(
          'clarify-decision-stale',
          `clarify round ${input.originNodeRunId} changed before decision commit`,
        )
      }
      const session = dependencies.session(sealed.tx)
      const journal: ClarifyDecisionJournalPorts = {
        taskLock: input.taskLock,
        historyRestrictions: input.historyRestrictions,
      }
      const currentGateRevision = await ensureLegacyClarifyGateRevision({
        session,
        journal,
        taskId: input.taskId,
        originNodeRunId: input.originNodeRunId,
        expectedTaskRevision: request.expectedTaskRevision,
        now: sealed.now,
      })
      if (currentGateRevision !== capturedGateRevision) {
        throw new ConflictError(
          'human-gate-operation-stale',
          `clarify gate revision changed (expected ${capturedGateRevision}, current ${currentGateRevision})`,
        )
      }
      const begun = await session.beginOperation(journal, {
        operationId,
        request,
        idempotencyKey,
        now: sealed.now,
      })
      if (begun.replayed) {
        if (begun.operation.receiptJson === null) {
          throw new ConflictError(
            'human-gate-operation-conflict',
            `clarify decision operation '${begun.operation.id}' has not committed`,
          )
        }
        capture.envelope = decodeClarifyDecisionReceipt(begun.operation.receiptJson)
        return
      }
      await session.markOperationPrepared(journal, {
        operationId: begun.operation.id,
        expectedClaimEpoch: begun.operation.claimEpoch,
        manifestJson,
        now: sealed.now,
      })
      const sourceRows = await session.humanGateProjection([input.originNodeRunId])
      const accepted = await session.acceptGateDecision({
        taskId: input.taskId,
        gate: { kind: 'clarify', ref: gateRef },
        expectedTaskRevision: request.expectedTaskRevision,
        expectedNodeProjection: humanGateNodeProjectionFence(sourceRows),
        continuationLineage: {
          sourceNodeRunIds: [input.originNodeRunId],
          rerunNodeRunIds: [],
        },
        operationId: begun.operation.id,
        now: sealed.now,
        nodeChanges: sourceRows.map((row) => ({
          nodeRunId: row.id,
          nodeId: row.nodeId,
          status: 'done' as const,
          cause: 'clarify-answered',
        })),
      })
      const envelope: ClarifyDecisionReceiptEnvelope = {
        schemaVersion: 1,
        kind: 'clarify-decision',
        decision: gateDecisionReceipt({
          operationId: begun.operation.id,
          gate: { kind: 'clarify', ref: gateRef },
          gateRevision: capturedGateRevision + 1,
          taskRevision: accepted.taskRevision,
          acceptedAt: sealed.now,
          replayed: false,
        }),
        result: {
          taskId: input.taskId,
          roundId: input.roundId,
          continuationRef: accepted.continuationRef,
          sealedQuestionIds: sealed.sealedQuestionIds,
          roundFullySealed: sealed.roundFullySealed,
        },
      }
      await session.commitOperation(journal, {
        operationId: begun.operation.id,
        expectedClaimEpoch: begun.operation.claimEpoch,
        receiptJson: encodeClarifyDecisionReceipt(envelope),
        now: sealed.now,
      })
      await session.completeOperation(journal, {
        operationId: begun.operation.id,
        expectedClaimEpoch: begun.operation.claimEpoch,
        now: sealed.now,
      })
      const collaborationEventRef = await session.appendDecisionEvent({
        family: 'clarify',
        gate: {
          taskId: input.taskId,
          nodeRunId: input.originNodeRunId,
          gateKind: 'clarify',
          gateId: gateRef,
          roundId: input.roundId,
        },
        decision: { gateKind: 'clarify', kind: input.directive },
        gateStatus: 'committed',
        continuationRef: accepted.continuationRef,
        occurredAt: sealed.now,
        identity: {
          operationRef: begun.operation.id,
          eventGroupOrdinal: 1,
          correlationRef: `human-gate-node-run:${input.originNodeRunId}`,
        },
      })
      capture.envelope = envelope
      capture.eventRefs =
        collaborationEventRef === null
          ? accepted.eventRefs
          : [...accepted.eventRefs, collaborationEventRef]
    },
  }
  return { operationId, participant, capture }
}
