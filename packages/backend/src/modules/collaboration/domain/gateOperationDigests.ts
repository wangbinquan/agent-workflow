// RFC-746 — the digests of a gate operation whose text was replaced.
//
// A database that moves to PostgreSQL gets `�` where a text holds what PostgreSQL cannot store. The record of an operation
// that opens a gate carries a digest over its own content, which every read checks, and its row carries a hash of the
// request, which a continuation compares. Whoever moves the rows is handed this function and knows neither of them.
import { cleanJsonText } from '@agent-workflow/shared'
import {
  canonicalHumanGateRequestHash,
  type CanonicalHumanGateRequest,
  type HumanGateRequestPayload,
} from './canonicalGateRequest'
import type { ClarifyDecisionManifest } from './clarifyDecision'
import {
  clarifyGateProjectionDigest,
  encodeClarifyGateOpenManifest,
  type ClarifyGateOpenManifest,
} from './clarifyGateOpen'
import {
  humanGateSha256Hex,
  type HumanGateKind,
  type HumanGateOperationKind,
} from './humanGateOperation'
import {
  encodeManualQuestionOpenManifest,
  manualQuestionProjectionDigest,
  type ManualQuestionOpenManifest,
} from './manualQuestionOpen'
import type { QuestionDispatchManifest } from './questionDispatchDecision'
import type { ReviewDecisionManifest } from './reviewDecision'
import {
  encodeReviewGateOpenManifest,
  reviewGateProjectionDigest,
  type ReviewGateOpenManifest,
} from './reviewGateOpen'

/** The columns of the row that a digest is made of. */
interface GateOperationRow {
  readonly task_id: string
  readonly gate_kind: HumanGateKind
  readonly operation_kind: HumanGateOperationKind
  readonly gate_ref: string
  readonly actor_user_id: string | null
  readonly expected_task_revision: number
  readonly expected_gate_revision: number
  readonly manifest_json: string
}

type RecordedOperation =
  | ClarifyGateOpenManifest
  | ReviewGateOpenManifest
  | ManualQuestionOpenManifest
  // A decision keeps its request.
  | ClarifyDecisionManifest
  | ReviewDecisionManifest
  | QuestionDispatchManifest
  // The record of an operation that is not prepared yet, and of a gate from before the journal, is the request itself.
  | (CanonicalHumanGateRequest & { readonly kind?: undefined })

/** The request of an opening is not kept: its hash is made again from the row. */
function opening(
  row: GateOperationRow,
  manifestJson: string,
  payload: HumanGateRequestPayload,
): Readonly<Record<string, string>> {
  return {
    manifest_json: manifestJson,
    request_hash: canonicalHumanGateRequestHash({
      schemaVersion: 1,
      taskId: row.task_id,
      gateKind: row.gate_kind,
      operationKind: row.operation_kind,
      gateRef: row.gate_ref,
      actorUserId: row.actor_user_id,
      expectedTaskRevision: row.expected_task_revision,
      expectedGateRevision: row.expected_gate_revision,
      payload,
    }),
  }
}

/** What a replaced text changes elsewhere in a row of `collaboration_gate_operations`; both sides go by column name. */
export function gateOperationDigests(
  columns: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const row = columns as unknown as GateOperationRow
  const recorded = JSON.parse(row.manifest_json) as RecordedOperation
  switch (recorded.kind) {
    case 'clarify-open': {
      // The questions stand here twice, once as a JSON text of their own. Reading the record compares the two.
      const round = {
        ...recorded.round,
        questionsJson: cleanJsonText(recorded.round.questionsJson),
      }
      const { sourceSnapshotDigest, node, questions } = recorded
      const manifestJson = encodeClarifyGateOpenManifest({
        ...recorded,
        round,
        nodeProjectionDigest: clarifyGateProjectionDigest({
          sourceSnapshotDigest,
          node,
          round,
          questions,
        }),
      })
      return opening(row, manifestJson, {
        kind: 'open',
        manifestDigest: humanGateSha256Hex(manifestJson),
      })
    }
    case 'review-open': {
      const manifestJson = encodeReviewGateOpenManifest({
        ...recorded,
        nodeProjectionDigest: reviewGateProjectionDigest(recorded),
      })
      return opening(row, manifestJson, {
        kind: 'open',
        manifestDigest: humanGateSha256Hex(manifestJson),
      })
    }
    case 'manual-question-open': {
      const { sourceSnapshotDigest, question } = recorded
      const manifestJson = encodeManualQuestionOpenManifest({
        ...recorded,
        nodeProjectionDigest: manualQuestionProjectionDigest({ sourceSnapshotDigest, question }),
      })
      return opening(row, manifestJson, {
        kind: 'manual-question-open',
        questionId: question.id,
        targetNodeId: question.overrideTargetNodeId,
      })
    }
    default:
      return {
        request_hash: canonicalHumanGateRequestHash(
          recorded.kind === undefined ? recorded : recorded.request,
        ),
      }
  }
}
