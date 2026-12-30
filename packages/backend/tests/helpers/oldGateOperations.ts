// RFC-746 D — the record of a gate operation around a text that an agent wrote with a NUL in it.
//
// This version cleans such a text before it makes the record. A case therefore lets the program make the record around a
// stand-in; here another text is put in its place and the digests are made again. With the NUL that is the row an earlier
// version stored, with `�` it is the row this version stores.
import { sha256Hex } from '@/platform/contracts/hash'
import {
  canonicalHumanGateRequestHash,
  canonicalHumanGateValueJson,
  type CanonicalHumanGateRequest,
  type HumanGateRequestPayload,
} from '@/modules/collaboration/domain/canonicalGateRequest'
import type { ClarifyDecisionManifest } from '@/modules/collaboration/domain/clarifyDecision'
import {
  clarifyGateProjectionDigest,
  type ClarifyGateOpenManifest,
} from '@/modules/collaboration/domain/clarifyGateOpen'
import type {
  HumanGateKind,
  HumanGateOperationKind,
} from '@/modules/collaboration/domain/humanGateOperation'
import {
  manualQuestionProjectionDigest,
  type ManualQuestionOpenManifest,
} from '@/modules/collaboration/domain/manualQuestionOpen'
import type { ReviewDecisionManifest } from '@/modules/collaboration/domain/reviewDecision'
import {
  reviewGateProjectionDigest,
  type ReviewGateOpenManifest,
} from '@/modules/collaboration/domain/reviewGateOpen'

/** Stands where the text of the agent goes. No rule of the program looks at this character. */
export const STAND_IN = '\ue000'
/** What the agent wrote, and what is stored of it now. */
export const OLD_TEXT = 'a\0b'
export const STORED_TEXT = 'a\ufffdb'

type Recorded =
  | ClarifyGateOpenManifest
  | ReviewGateOpenManifest
  | ManualQuestionOpenManifest
  | ClarifyDecisionManifest
  | ReviewDecisionManifest
  // An operation that is not prepared yet keeps its request there, and nothing else.
  | (CanonicalHumanGateRequest & { readonly kind?: undefined })

/** The columns of the row that the text or a digest over it stands in. */
export interface StoredGateOperation {
  readonly taskId: string
  readonly gateKind: HumanGateKind
  readonly operationKind: HumanGateOperationKind
  readonly gateRef: string
  readonly actorUserId: string | null
  readonly expectedTaskRevision: number
  readonly expectedGateRevision: number
  readonly manifestJson: string
  readonly requestHash: string
}

/** A JSON text with the stand-ins in it, with this text in their place. */
export function withText(json: string, text: string): string {
  return json.replaceAll(STAND_IN, () => JSON.stringify(text).slice(1, -1))
}

function quoting(manifestJson: string, text: string): Recorded {
  // Questions and answers stand in a record as a JSON text of their own, where the text is escaped once more.
  return JSON.parse(manifestJson, (name, value: unknown) => {
    if (typeof value !== 'string') return value
    return name.endsWith('Json') ? withText(value, text) : value.replaceAll(STAND_IN, () => text)
  }) as Recorded
}

function digested(
  operation: StoredGateOperation,
  recorded: Recorded,
): Pick<StoredGateOperation, 'manifestJson' | 'requestHash'> {
  const opened = (
    manifest: Recorded,
    payload: (manifestDigest: string) => HumanGateRequestPayload,
  ) => {
    const manifestJson = canonicalHumanGateValueJson(manifest)
    return {
      manifestJson,
      requestHash: canonicalHumanGateRequestHash({
        schemaVersion: 1,
        taskId: operation.taskId,
        gateKind: operation.gateKind,
        operationKind: operation.operationKind,
        gateRef: operation.gateRef,
        actorUserId: operation.actorUserId,
        expectedTaskRevision: operation.expectedTaskRevision,
        expectedGateRevision: operation.expectedGateRevision,
        payload: payload(sha256Hex(manifestJson)),
      }),
    }
  }
  const { sourceSnapshotDigest } = recorded as { readonly sourceSnapshotDigest: string }
  switch (recorded.kind) {
    case 'clarify-open': {
      const { node, round, questions } = recorded
      const nodeProjectionDigest = clarifyGateProjectionDigest({
        sourceSnapshotDigest,
        node,
        round,
        questions,
      })
      return opened({ ...recorded, nodeProjectionDigest }, (manifestDigest) => ({
        kind: 'open',
        manifestDigest,
      }))
    }
    case 'review-open':
      return opened(
        { ...recorded, nodeProjectionDigest: reviewGateProjectionDigest(recorded) },
        (manifestDigest) => ({ kind: 'open', manifestDigest }),
      )
    case 'manual-question-open': {
      const { question } = recorded
      const nodeProjectionDigest = manualQuestionProjectionDigest({
        sourceSnapshotDigest,
        question,
      })
      return opened({ ...recorded, nodeProjectionDigest }, () => ({
        kind: 'manual-question-open',
        questionId: question.id,
        targetNodeId: question.overrideTargetNodeId,
      }))
    }
    default:
      return {
        manifestJson: canonicalHumanGateValueJson(recorded),
        requestHash: canonicalHumanGateRequestHash(
          recorded.kind === undefined ? recorded : recorded.request,
        ),
      }
  }
}

/** The operation as it is stored when the agent wrote `text` where the stand-in is. */
export function operationWith<T extends StoredGateOperation>(operation: T, text: string): T {
  // The digests above are the test's own: around the stand-in they have to be the ones the program made.
  const again = digested(operation, quoting(operation.manifestJson, STAND_IN))
  if (again.manifestJson !== operation.manifestJson || again.requestHash !== operation.requestHash)
    throw new Error('this helper does not make the digests of a gate operation as the program does')
  return { ...operation, ...digested(operation, quoting(operation.manifestJson, text)) }
}
