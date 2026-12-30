import { z } from 'zod'
import type {
  GraphDecisionWatch,
  GraphElement,
  GraphEvidenceBinding,
  GraphObligation,
  GraphSource,
  GraphTraceLink,
} from './graphDesign'
import { utf16MaxLength } from './utf16Length'

const id = z.string().min(1).check(utf16MaxLength(200))
const revision = z.number().int().positive()
const note = z.string().trim().min(1).check(utf16MaxLength(20000))
const command = { requestId: id, expectedRevision: revision }
export const GraphWatchActionSchema = z.discriminatedUnion('action', [
  z
    .object({
      ...command,
      action: z.literal('link'),
      sourceId: id,
      sourceRevision: revision,
      anchor: id,
      requirementId: id,
      premise: note,
      revisitWhen: note,
      alternatives: note,
      dependencyIds: z.array(id),
      paths: z.array(id),
    })
    .strict(),
  z.object({ ...command, action: z.literal('unlink'), watchId: id }).strict(),
  z
    .object({
      ...command,
      action: z.literal('judge'),
      watchId: id,
      dependencyDigest: id,
      result: z.enum(['maintain', 'reconsider', 'needs-evidence']),
      reason: note,
    })
    .strict(),
])
export type GraphWatchAction = z.infer<typeof GraphWatchActionSchema>
export const GraphObservationRequestSchema = z
  .object({
    ...command,
    basisId: id,
    basisDigest: id,
    obligationId: id,
    mergeRequestRef: z.string().min(1).check(utf16MaxLength(1000)),
    binding: id,
    result: z.enum(['passed', 'failed', 'inconclusive']),
    summary: note,
    material: z
      .string()
      .trim()
      .min(1)
      .check(utf16MaxLength(2 * 1024 * 1024)),
  })
  .strict()
export type GraphObservationRequest = z.infer<typeof GraphObservationRequestSchema>
export interface GraphObservationReceipt extends Omit<GraphObservationRequest, 'material'> {
  observed: string[]
  actor: string
  recordedAt: number
  artifactRef: string
  digest: string
  readable: boolean
}
export interface GraphWatchChange {
  watch: GraphDecisionWatch
  dependencies?: Array<{ id: string; before: string | null; after: string | null }>
  paths?: Array<{ path: string; before: string; current: GraphTraceLink | null }>
  /** A prior unresolved judgment must be reviewed on the new dependencies. */
  needsFollowUp?: boolean
  state: 'changed' | 'unknown' | 'unchanged'
  reasons: string[]
  dependencyDigest: string
  judgments: Array<
    Extract<GraphWatchAction, { action: 'judge' }> & {
      actor: string
      proposalIds?: string[]
      followOnCaseIds?: string[]
      at: number
      tree: string | null
    }
  >
}
export interface GraphReviewItem {
  obligation: GraphObligation
  state: 'passed' | 'failed' | 'pending' | 'unknown' | 'stale' | 'waiting' | 'conflict'
  reasons: string[]
  currentEvidenceId?: string
  binding: string | null
  observed: string[]
  receipts: GraphObservationReceipt[]
  evidence: Array<{
    evidence: GraphEvidenceBinding
    freshness: 'current' | 'stale' | 'unknown'
    reasons: readonly string[]
  }>
}
export interface GraphReviewRow {
  requirement: Extract<GraphElement, { kind: 'requirement' }>
  sources: GraphSource[]
  items: GraphReviewItem[]
  traces: GraphTraceLink[]
  blockers: string[]
  changes?: Array<{
    kind:
      | 'added'
      | 'removed'
      | 'requirement'
      | 'method'
      | 'expectation'
      | 'expired'
      | 'decision'
      | 'source'
    before?: string
    after?: string
  }>
  evidenceUnavailable?: boolean
  changed: boolean
  requiresAttention: boolean
}
export const GraphVerificationBindingSchema = z
  .object({
    basisId: id,
    basisDigest: id,
    implementationRoundRef: id,
  })
  .strict()
export type GraphVerificationBinding = z.infer<typeof GraphVerificationBindingSchema>
export interface GraphVerificationPlan {
  state: 'missing' | 'unreadable' | 'stale' | 'ready'
  binding: GraphVerificationBinding | null
  checks: Array<{ id: string; statement: string; requirements: string[] }>
  outcome: 'not-run' | 'blocked' | 'passed'
}
/** What a verification of the whole candidate can lack and the implementing tool can repair. */
export type GraphToolFailureKind =
  | 'candidate-invalid'
  | 'step-failed'
  | 'step-timeout'
  | 'program-missing'
  | 'program-not-started'
  | 'behavior-failed'
  | 'trace-invalid'
  | 'requirement-untraced'
  | 'test-reference-missing'
  | 'acceptance-failed'
/** What only a person can settle. */
export type GraphPersonFailureKind =
  | 'acceptance-pending'
  | 'expectation-unconfirmed'
  | 'behavior-inconclusive'
  | 'check-names-no-test'
  | 'limitation-reported'
  | 'environment-unknown'
  | 'environment-changed'
  | 'profile-unavailable'
  | 'structure-invalid'
  | 'evidence-unreadable'
  | 'other'
export type GraphVerificationFailureKind = GraphToolFailureKind | GraphPersonFailureKind
export interface GraphVerificationFailure {
  /** The same for the same cause: the kind with the profile and the step, or with the requirement. */
  key: string
  kind: GraphVerificationFailureKind
  summary: string
  profile?: string
  step?: string
  exitCode?: number
  /** Only in the material of a repair round: the files of this item in its folder. */
  evidenceFiles?: string[]
}
export interface GraphRepairOmission {
  path: string
  bytes: number
  reason: 'too-large' | 'too-many'
}
/** Whether the failures of the latest completed verification can go to the implementing tool now. */
export interface GraphVerificationRepair {
  state:
    | 'available'
    | 'expired'
    | 'requested'
    | 'busy'
    | 'superseded'
    | 'unverified'
    | 'unreadable'
    | 'conflict'
    | 'nothing-to-repair'
    | 'unapproved'
  verificationId: string
  basisId: string
  reviewReceiptId: string
  failures: GraphVerificationFailure[]
  forPeople: GraphVerificationFailure[]
  /** Steps behind the first failure of a profile that stops there. */
  notRun: Array<{ profile: string; step: string }>
  omitted: GraphRepairOmission[]
  /** Repair rounds on this basis since a verification of it last passed, and whether the last one changed any file. */
  repairs: { rounds: number; lastChangedNothing: boolean }
  /** The round after this verification did not finish; its changes will be dropped. */
  unfinishedRound: boolean
  published: boolean
  limits: boolean
}
export interface GraphAcceptanceReview {
  verification?: GraphVerificationPlan
  materials?: { id: string; body: string | null }[]
  target: {
    revision: number
    basisId: string | null
    basisDigest: string | null
    candidateTreeOid: string | null
    commitSha: string | null
    mergeRequestRef: string | null
    status: string | null
    targetSha: string | null
    webUrl: string | null
    compareId: string | null
  }
  requirements: GraphReviewRow[]
  excluded: Array<{ id: string; label: string; reason: 'excluded' | 'removed' }>
  decisionChanges: GraphWatchChange[]
  verificationGaps: string[]
  comparisonUnavailable: boolean
  delivery: { mergeRequest: boolean; pipeline: boolean }
  attention: number
  blockers: number
  waiting: number
}
export interface GraphDecisionSource {
  id: string
  revision: number
  title: string
  revisions: number[]
  decisions: Array<Extract<GraphElement, { kind: 'decision' }>>
  paths: string[]
}

// Only an explicit incompatible manual timing blocks the candidate. Other
// mentions (for example a fixture named "merge request") are review hints.
export function graphTimingConflict(item: GraphObligation) {
  return (
    item.stage === 'candidate' &&
    item.verification.kind === 'manual' &&
    /(?:MR|合并请求|流水线).{0,12}(?:后|完成时|创建时|合入时|关闭时)|(?:after|on)\s+(?:the\s+)?(?:mr\b|merge request|pipeline)|^(?:MR|合并请求|流水线)$/i.test(
      item.verification.when?.trim() ?? '',
    )
  )
}
export function graphTimingHint(item: GraphObligation) {
  return (
    item.stage === 'candidate' &&
    (graphTimingConflict(item) ||
      /\bMR\b|合并请求|流水线|合入|merge request|pipeline/i.test(
        [
          item.statement,
          item.verification.kind === 'manual' ? item.verification.instructions : '',
        ].join(' '),
      ))
  )
}
