import { z } from 'zod'
import type { ReviewComment } from './review'
import {
  experimentId as id,
  experimentRevision as revision,
  experimentNote as note,
  experimentText as text,
  experimentDigest as digest,
  experimentRequest,
  experimentChange,
  ReviewBudgetSchema,
  ReviewMethodRefSchema,
  ReviewTargetRefSchema,
  type ReviewMethod,
  type ReviewSample,
  type ReviewTarget,
  type ReviewRunReceipt,
} from './reviewExperiment'

export const ReviewCheckSourceRefSchema = z
  .object({ repoId: id, taskId: id, docVersionId: id, commentId: id })
  .strict()
export type ReviewCheckSourceRef = z.infer<typeof ReviewCheckSourceRefSchema>
export const ReviewCheckCreateSchema = ReviewCheckSourceRefSchema.extend(experimentRequest)
export interface ReviewCheckSource extends ReviewCheckSourceRef {
  sourceCaseId?: string
  nodeRunId?: string
  decision: string
  versionIndex: number
  nodeId: string
  comment: ReviewComment
  excerpt: string
  bodyDigest: string
  target: ReviewTarget
}
export const ReviewCheckContentSchema = z
  .object({
    name: text(250),
    constraint: text(),
    counterexample: text(),
    expected: text(),
    expectationSource: text(),
    observed: text(),
    repair: text(),
    applies: text(),
    exceptions: text(),
    references: z.array(text(1000)).max(24),
    method: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('manual'), steps: text(), requiredEvidence: text() }).strict(),
      z.object({ kind: z.literal('workflow'), workflow: ReviewMethodRefSchema }).strict(),
      z.object({ kind: z.literal('unassigned') }).strict(),
    ]),
  })
  .strict()
export type ReviewCheckContent = z.infer<typeof ReviewCheckContentSchema>
export const ReviewCheckRevisionRequestSchema = z
  .object({ ...experimentChange, expectedRevision: revision, content: ReviewCheckContentSchema })
  .strict()
const watchRef = z.object({ designId: id, revision, watchId: id }).strict()
export interface ReviewWatchDestination extends z.infer<typeof watchRef> {
  caseId: string
  requirementId: string
  anchor: string
  sourceRevision: number
}
export const reviewHandoffRef = (checkId: string, version: number, handoffId: string) =>
  '[review-check/' + checkId + '/' + version + '/' + handoffId + ']'
export const ReviewCheckActionSchema = z.discriminatedUnion('action', [
  z
    .object({
      ...experimentChange,
      action: z.literal('correct-relation'),
      trialId: id,
      related: z.boolean(),
      reason: note,
    })
    .strict(),
  z
    .object({
      ...experimentChange,
      action: z.literal('confirm'),
      expectedRevision: revision,
      activeRevision: revision.nullable(),
    })
    .strict(),
  z
    .object({
      ...experimentChange,
      action: z.enum(['needs-evidence', 'file', 'reject', 'disable']),
      expectedRevision: revision,
      reason: note,
    })
    .strict(),
  z
    .object({ ...experimentChange, action: z.literal('merge'), destination: id, reason: note })
    .strict(),
  z
    .object({ ...experimentChange, action: z.literal('suggest'), expectedRevision: revision })
    .strict(),
  z
    .object({
      ...experimentChange,
      action: z.literal('handoff'),
      revision,
      kind: z.enum(['memory', 'regression', 'rule', 'environment', 'reconsider']),
      body: note,
      reference: text(1000),
    })
    .strict(),
  z
    .object({
      ...experimentRequest,
      action: z.literal('resume-handoff'),
      watch: watchRef.optional(),
      decline: note.optional(),
      handoffId: id,
      reference: text(1000).optional(),
    })
    .strict(),
  z
    .object({
      ...experimentChange,
      action: z.literal('link-source'),
      source: ReviewCheckSourceRefSchema,
    })
    .strict(),
  z
    .object({
      ...experimentRequest,
      action: z.enum(['shown', 'selected']),
      revision,
      targetTaskId: id,
    })
    .strict(),
])
export const ReviewTrialPreviewSchema = z
  .object({ revision, target: ReviewTargetRefSchema, budget: ReviewBudgetSchema })
  .strict()
export const ReviewTrialRequestSchema = ReviewTrialPreviewSchema.extend({
  expectedRelation: z.enum(['original', 'regression', 'unknown', 'independent']).optional(),
  ...experimentChange,
  targetDigest: digest,
  methodDigest: digest,
  declareRelated: z.boolean().optional(),
})
export const ReviewTrialObservationSchema = z
  .object({
    ...experimentRequest,
    expectedSequence: z.number().int().nonnegative(),
    actual: note,
    result: z.enum(['passed', 'failed', 'inconclusive']),
    evidence: z
      .array(z.object({ name: id, content: text(250000).min(1) }).strict())
      .min(1)
      .max(10),
  })
  .strict()
export const ReviewJudgmentSchema = z
  .object({
    ...experimentRequest,
    expectedSequence: z.number().int().nonnegative(),
    classification: z.enum([
      'new-finding',
      'already-covered',
      'no-issue',
      'false-positive',
      'not-applicable',
      'unverified',
      'design-change',
    ]),
    explanation: note,
    observedFailure: text(),
    independentExpectation: text(),
    originalCheckEvidence: text(),
    originalCandidate: text(256),
    evidenceRefs: z.array(text(1000)).max(24),
    replacementReason: text(),
    confirmed: z.boolean(),
  })
  .strict()
export type ReviewJudgment = z.infer<typeof ReviewJudgmentSchema> & {
  actor: string
  at: number
  effective: z.infer<typeof ReviewJudgmentSchema>['classification']
  missing: string[]
}
export interface ReviewRelationChange {
  actor: string
  at: number
  related: boolean
  reason: string
}
export interface ReviewTrial {
  id: string
  revision: number
  target: ReviewTarget
  cancelRequested: boolean
  methodDigest: string
  budget: z.infer<typeof ReviewBudgetSchema>
  /** Relationship declared when this trial started, retained for audit. */
  relation: 'original' | 'regression' | 'independent' | 'unknown'
  /** Populated on read using all known sources, including later links and merges. */
  currentRelation?: ReviewTrial['relation']
  automaticRelation?: ReviewTrial['relation']
  relationHistory?: ReviewRelationChange[]
  requestedBy: string
  requestedAt: number
  receipt: ReviewRunReceipt
  observation: (z.infer<typeof ReviewTrialObservationSchema> & { at: number; actor: string }) | null
  judgments: ReviewJudgment[]
  stale: boolean
}
export type ReviewRevisionState =
  | 'draft'
  | 'needs-evidence'
  | 'trial-ready'
  | 'filed'
  | 'rejected'
  | 'superseded'
  | 'disabled'
  | 'merged'
export interface ReviewCheckRevision {
  revision: number
  parent: number | null
  content: ReviewCheckContent
  digest: string
  createdAt: number
  author: string
  events: Array<{ state: ReviewRevisionState; reason: string; actor: string; at: number }>
}
export interface ReviewCheckStats {
  shown: number
  selected: number
  attempts: number
  automatic: number
  manual: number
  independent: number
  verified: number
  unjudged: number
  unavailable: number
  newFindings: number
  falsePositives: number
  originals: number
  regressions: number
  unknownOrigins: number
  groups: Array<{
    id: string
    relation: ReviewTrial['relation']
    trialIds: string[]
    first: string | null
    latest: string | null
    classification: string
  }>
}
export interface ReviewCheckSummary {
  id: string
  repoId: string
  version: number
  status: 'open' | 'disabled' | 'merged'
  destination: string | null
  name: string
  source: ReviewCheckSourceRef
  editHead: number
  activeRevision: number | null
  state: ReviewRevisionState
  updatedAt: number
}
export interface OriginalCheckReceipt {
  ref: string
  name: string
  candidate: string
  revision: number
  at: number
  actual: string
}
export interface ReviewCheckDetail extends ReviewCheckSummary {
  originalReceipts?: OriginalCheckReceipt[]
  sources: ReviewCheckSource[]
  sourceAvailable: boolean
  revisions: ReviewCheckRevision[]
  trials: ReviewTrial[]
  stats: ReviewCheckStats
  canManage: boolean
  canTrial: boolean
  encounters: Array<{
    type: 'shown' | 'selected'
    revision: number
    targetTaskId: string
    at: number
  }>
  suggestions: Array<{
    revision: number
    fields: Partial<ReviewCheckContent>
    error: string | null
    at: number
  }>
  handoffs: Array<{
    id: string
    kind: string
    body: string
    revision: number
    candidateStatus?: string
    reference: string | null
    state: 'draft' | 'linked' | 'failed' | 'declined'
    design?: ReviewWatchDestination
    declinedReason?: string
    at: number
    error: string | null
  }>
}

export const ReviewCheckListSchema = z
  .object({
    repoId: id,
    filter: z.enum(['active', 'draft', 'disabled', 'merged', 'pending', 'all']).default('active'),
    q: text(200).optional(),
    sourceTaskId: id.optional(),
    page: z.coerce.number().int().positive().default(1),
    size: z.coerce.number().int().min(1).max(50).default(15),
  })
  .strict()
export type ReviewCheckList = z.infer<typeof ReviewCheckListSchema>
export type ReviewCheckAction = z.infer<typeof ReviewCheckActionSchema>
export type ReviewCheckRevisionRequest = z.infer<typeof ReviewCheckRevisionRequestSchema>
export type ReviewTrialPreviewRequest = z.infer<typeof ReviewTrialPreviewSchema>
export type ReviewTrialRequest = z.infer<typeof ReviewTrialRequestSchema>
export type ReviewTrialObservation = z.infer<typeof ReviewTrialObservationSchema>
export type ReviewJudgmentInput = z.infer<typeof ReviewJudgmentSchema>
export function reviewJudgmentGaps(
  relation: ReviewTrial['relation'],
  trial: ReviewTrial,
  input: Omit<ReviewJudgmentInput, 'requestId'>,
) {
  const missing: string[] = []
  const { classification } = input
  const usable =
    trial.receipt.state === 'completed' &&
    (trial.observation
      ? trial.observation.result !== 'inconclusive'
      : trial.receipt.output?.status === 'completed')
  if (!usable && !['unverified', 'not-applicable', 'design-change'].includes(classification))
    missing.push('observation')
  if (!input.confirmed && classification !== 'unverified') missing.push('confirmation')
  if (classification === 'new-finding') {
    if (relation !== 'independent') missing.push('independent-target')
    const failure = trial.observation
      ? trial.observation.result === 'failed'
      : trial.receipt.output?.checks.some((c) => !c.passed)
    if (!failure || !input.observedFailure.trim()) missing.push('observed-failure')
    if (!input.independentExpectation.trim()) missing.push('independent-expectation')
    if (!input.originalCheckEvidence.trim() || !input.evidenceRefs.some((s) => s.trim()))
      missing.push('original-evidence')
    if (!trial.target.candidate || input.originalCandidate !== trial.target.candidate)
      missing.push('same-candidate')
  }
  return missing
}
export interface ReviewTrialPreview {
  priorTrials: number
  files?: ReviewSample['files']
  executionMethod?: ReviewMethod
  priorTrialId?: string
  target: ReviewTarget
  methodDigest: string
  relation: ReviewTrial['relation']
  reasons: string[]
  limitations: string[]
  revision: number
  input: string
  budget: z.infer<typeof ReviewBudgetSchema>
  method: ReviewCheckContent['method']
}
export const ReviewCheckCancelSchema = z.object({ ...experimentRequest, checkId: id }).strict()
export const ReviewCheckSuggestSchema = z
  .object({ ...experimentChange, expectedRevision: revision })
  .strict()
export const ReviewCheckDraftFieldsSchema = ReviewCheckContentSchema.omit({
  method: true,
  references: true,
}).partial()

export const emptyReviewCheck = (): ReviewCheckContent => ({
  name: '',
  constraint: '',
  counterexample: '',
  expected: '',
  expectationSource: '',
  observed: '',
  repair: '',
  applies: '',
  exceptions: '',
  references: [],
  method: { kind: 'unassigned' },
})
export function checkEvidenceNames(required: string) {
  return [
    ...new Set(
      required
        .split(/\r?\n/u)
        .map((row) => row.trim())
        .filter(Boolean),
    ),
  ]
}
export function missingReviewFields(content: ReviewCheckContent): string[] {
  const missing: string[] = []
  for (const key of [
    'name',
    'constraint',
    'counterexample',
    'expected',
    'expectationSource',
    'observed',
    'applies',
    'exceptions',
  ] as const)
    if (!content[key].trim()) missing.push(key)
  if (content.method.kind === 'unassigned') missing.push('method')
  if (content.method.kind === 'manual') {
    if (!content.method.steps.trim()) missing.push('steps')
    const names = checkEvidenceNames(content.method.requiredEvidence)
    if (!names.length || names.length > 10 || names.some((n) => n.length > 200))
      missing.push('requiredEvidence')
  }
  return missing
}
