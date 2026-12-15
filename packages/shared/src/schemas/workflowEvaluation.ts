import { z } from 'zod'
import {
  experimentId as id,
  experimentText as text,
  experimentNote as note,
  experimentDigest as digest,
  experimentRevision as rev,
  experimentRequest,
  experimentChange,
  ReviewBudgetSchema,
  ReviewMethodRefSchema,
  ReviewTargetRefSchema,
  type ReviewMethod,
  type ReviewSample,
  type ReviewRunReceipt,
  type ReviewTarget,
  type ReviewObservation,
} from './reviewExperiment'
import type { ReviewJudgment } from './reviewCheck'
import type { WorkflowDefinition } from './workflow'
import {
  ObservationScopesQuerySchema,
  type ObservationUnitType,
  type ObservationCoverage,
} from './observability'

export const EvaluationVariantKeySchema = z.enum(['A', 'B', 'C', 'D'])
export type EvaluationVariantKey = z.infer<typeof EvaluationVariantKeySchema>
export const EvaluationDimensionSchema = z.enum([
  'model',
  'steps',
  'prompt',
  'memory',
  'tools',
  'environment',
])
export type EvaluationDimension = z.infer<typeof EvaluationDimensionSchema>
export const EvaluationPartitionSchema = z.enum(['development', 'holdout', 'exploratory'])
export type EvaluationPartition = z.infer<typeof EvaluationPartitionSchema>
const checkRevision = z.object({ id, revision: rev }).strict()
export const EvaluationCheckRefSchema = checkRevision.extend({
  trial: z.object({ id, digest, sequence: rev }).strict().optional(),
})
export type EvaluationCheckRef = z.infer<typeof EvaluationCheckRefSchema>
export const EvaluationOracleSchema = z
  .object({
    version: rev,
    owner: id,
    applies: note,
    basis: note,
    normal: z.boolean(),
    issues: z
      .array(
        z
          .object({ id, severity: z.enum(['critical', 'required', 'advisory']), description: note })
          .strict(),
      )
      .max(40),
    requiredChecks: z.array(id).max(40),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.normal !== !value.issues.length)
      ctx.addIssue({ code: 'custom', message: 'oracle-expects-issues-or-normal' })
    if (
      new Set(value.issues.map((i) => i.id)).size !== value.issues.length ||
      new Set(value.requiredChecks).size !== value.requiredChecks.length
    )
      ctx.addIssue({ code: 'custom', message: 'duplicate-oracle-identity' })
  })
export type EvaluationOracle = z.infer<typeof EvaluationOracleSchema>
export const EvaluationCaseSchema = z
  .object({
    key: id,
    title: id,
    target: ReviewTargetRefSchema,
    input: note,
    scenario: id,
    partition: EvaluationPartitionSchema,
    family: text(200),
    usedForTuning: z.boolean().default(false),
    relation: z.enum(['original', 'related', 'new', 'unknown']),
    preFixVerified: z.boolean(),
    oracle: EvaluationOracleSchema,
    checkRef: EvaluationCheckRefSchema.optional(),
  })
  .strict()
export type EvaluationCase = z.infer<typeof EvaluationCaseSchema>
export const EvaluationVariantSchema = z
  .object({
    key: EvaluationVariantKeySchema,
    method: ReviewMethodRefSchema,
    // Explicit edits are applied to the frozen workflow prompt, not to a live agent.
    add: text(),
    remove: text(),
    experience: checkRevision.optional(),
  })
  .strict()
export type EvaluationVariant = z.infer<typeof EvaluationVariantSchema>
const count = z.number().int().nonnegative()
export const EvaluationPolicySchema = z
  .object({
    repeats: rev.max(10),
    retries: count.max(3),
    retryOn: z.array(z.enum(['timeout', 'environment-missing', 'failed', 'canceled'])).max(4),
    budget: ReviewBudgetSchema,
    totalTokens: rev.max(1000000000),
    totalDurationMs: rev.max(2147483647),
    stopAfterFailures: count.max(1000),
    minHoldout: count,
    minPairs: rev,
    maxAdditionalCriticalMisses: count,
    maxAdditionalFalsePositives: count,
    requiredSteps: z.array(id).max(40),
    sampling: z.literal('all-completed'),
    priceBasis: z.literal('recorded-cny'),
  })
  .strict()
export type EvaluationPolicy = z.infer<typeof EvaluationPolicySchema>
export const defaultEvaluationPolicy = (): EvaluationPolicy => ({
  repeats: 1,
  retries: 0,
  retryOn: ['timeout'],
  budget: { maxDurationMs: 300000, maxTotalTokens: 30000 },
  totalTokens: 300000,
  totalDurationMs: 3000000,
  stopAfterFailures: 0,
  minHoldout: 1,
  minPairs: 1,
  maxAdditionalCriticalMisses: 0,
  maxAdditionalFalsePositives: 0,
  requiredSteps: [],
  sampling: 'all-completed',
  priceBasis: 'recorded-cny',
})
export const EvaluationOriginSchema = z
  .object({
    groupId: id.optional(),
    groupRevision: rev.optional(),
    templateOnly: z.boolean().optional(),
    type: id,
    subjectId: id.nullable(),
    theme: text(),
    from: count,
    to: count,
    unitIds: z.array(id).max(100),
  })
  .strict()
export type EvaluationOrigin = z.infer<typeof EvaluationOriginSchema>
export const EvaluationSpecSchema = z
  .object({
    name: id,
    datasetId: id,
    datasetRevision: rev,
    reviewerId: id,
    origin: EvaluationOriginSchema.optional(),
    template: z.enum(['change', 'upgrade', 'combined']),
    declared: z.array(EvaluationDimensionSchema).min(1).max(6),
    variants: z.array(EvaluationVariantSchema).min(2).max(4),
    cases: z.array(EvaluationCaseSchema).min(1).max(60),
    policy: EvaluationPolicySchema,
  })
  .strict()
export type EvaluationSpec = z.infer<typeof EvaluationSpecSchema>
export const EvaluationFreezeSchema = z
  .object({
    spec: EvaluationSpecSchema,
    previewDigest: digest,
    budgetConfirmed: z.literal(true),
    ...experimentRequest,
  })
  .strict()
export type EvaluationFreeze = z.infer<typeof EvaluationFreezeSchema>
export const EvaluationListSchema = z
  .object({
    originId: id.optional(),
    originType: id.optional(),
    groupId: id.optional(),
    checkId: id.optional(),
    workflowId: id.optional(),
    revision: z.coerce.number().int().positive().optional(),
    status: z.enum(['queued', 'running', 'stopping', 'stopped', 'completed', 'failed']).optional(),
    from: z.coerce.number().int().nonnegative().optional(),
    to: z.coerce.number().int().positive().optional(),
    page: z.coerce.number().int().positive().default(1),
    size: z.coerce.number().int().positive().max(50).default(15),
  })
  .strict()
export type EvaluationList = z.infer<typeof EvaluationListSchema>
export const EvaluationChangeSchema = z.object(experimentChange).strict()
export type EvaluationChange = z.infer<typeof EvaluationChangeSchema>
export const EvaluationRetrySchema = EvaluationChangeSchema.extend({ expectedAttempt: rev })
export type EvaluationRetry = z.infer<typeof EvaluationRetrySchema>
export const EvaluationVerdictSchema = z
  .object({
    ...experimentRequest,
    reviewId: id,
    expectedSequence: count,
    oracleVersion: rev,
    matches: z.array(z.object({ findingId: id, issueId: id }).strict()).max(100),
    falsePositives: z.array(id).max(100),
    unresolved: z.array(id).max(100),
    abstain: z.boolean(),
    basis: note,
    reason: text(),
    humanMs: rev.nullable(),
  })
  .strict()
export type EvaluationVerdictInput = z.infer<typeof EvaluationVerdictSchema>
export type EvaluationVerdict = EvaluationVerdictInput & {
  actor: string
  at: number
  blind: boolean
  sequence: number
}
export const EvaluationCorrectionSchema = EvaluationChangeSchema.extend({
  caseKey: id,
  oracle: EvaluationOracleSchema,
  reason: note,
})
export type EvaluationCorrection = z.infer<typeof EvaluationCorrectionSchema>
export const EvaluationCandidateSchema = EvaluationChangeSchema.extend({
  variant: EvaluationVariantKeySchema,
  report: rev,
  baselineDigest: digest,
})
export type EvaluationCandidateRequest = z.infer<typeof EvaluationCandidateSchema>
export interface EvaluationCandidate {
  id: string
  report: number
  variant: EvaluationVariantKey
  source: string
  definition: WorkflowDefinition
  agents: string[]
  differences: EvaluationDimension[]
}
export interface EvaluationBlocker {
  code: string
  field: string
  detail?: string
}
export interface EvaluationPrice {
  runtime: string
  model: string
  priceId: string | null
  maxRate: number | null
}
export interface EvaluationFrozenVariant {
  experience?: { id: string; revision: number }
  key: EvaluationVariantKey
  method: ReviewMethod
  changes: EvaluationDimension[]
  steps: { id: string; agent: string; prompt: string; model: string }[]
  prices: EvaluationPrice[]
  maxCost: number | null
}
export interface EvaluationTrialEvidence {
  classification: ReviewJudgment['effective']
  id: string
  digest: string
  sequence: number
  independentExpectation: string
  observedFailure: string
  explanation: string
  evidenceRefs: string[]
}
export interface EvaluationSample extends EvaluationCase {
  trialEvidence?: EvaluationTrialEvidence
  snapshot: ReviewTarget
  familyKey: string
  materialsDigest: string
  inputDigest: string
  oracleDigest: string
  checkDigest?: string
}
export interface EvaluationPreview {
  materials?: Array<{ key: string; files: ReviewSample['files'] }>
  digest: string
  datasetDigest: string
  oracleDigest: string
  variants: EvaluationFrozenVariant[]
  samples: EvaluationSample[]
  blockers: EvaluationBlocker[]
  warnings: EvaluationBlocker[]
  seedControl: 'unsupported'
  cells: number
  maxAttempts: number
  maxCost: number | null
  reservationTokens: number
  reservationMs: number
  holdoutFamilies: number
}
export type EvaluationStatus = NonNullable<EvaluationList['status']>
export interface EvaluationAttempt {
  number: number
  reviewId: string
  requestedAt: number
  receipt: ReviewRunReceipt
  verdicts: EvaluationVerdict[]
}
export interface EvaluationCell {
  id: string
  caseKey: string
  repeat: number
  variant: EvaluationVariantKey
  attempts: EvaluationAttempt[]
}
export interface EvaluationReportRef {
  revision: number
  createdAt: number
  oracleDigest: string
  reason: string
  provisional: boolean
}
export interface EvaluationSummary {
  origin?: EvaluationOrigin
  id: string
  name: string
  workflowId: string
  workflowRevision: number
  owner: string
  reviewer: string
  version: number
  status: EvaluationStatus
  createdAt: number
  updatedAt: number
  planned: number
  settled: number
  inFlight: number
  unstarted: number
  pendingReviews: number
  retryable: number
  remainingTokens: number
  remainingMs: number
  stopReason: string | null
  reviewOnly: boolean
  revealed: boolean
  reports: EvaluationReportRef[]
}
export type EvaluationAnswerConflict = {
  caseKey: string
  field: string
  code: 'answer-in-input' | 'answer-in-path' | 'answer-in-method' | 'material-unavailable'
}
export interface EvaluationDetail extends EvaluationSummary {
  answerConflicts?: EvaluationAnswerConflict[]
  spec: EvaluationSpec
  preview: EvaluationPreview
  cells: EvaluationCell[]
  retryableIds: string[]
  changes: { revision?: number; at: number; actor: string; action: string; reason: string }[]
}
export interface EvaluationBlindItem {
  reviewId: string
  sequence: number
  oracle: EvaluationOracle
  input: string
  scenario: string
  actual: string
  findings: ReviewObservation['findings']
  checks: ReviewObservation['checks']
  blind: boolean
  previous: EvaluationVerdict | null
  files: ReviewTarget['files']
}
export interface EvaluationBlindQueue {
  id: string
  version: number
  status: EvaluationStatus
  items: EvaluationBlindItem[]
  required: number
  remaining: number
  revealed: boolean
  ready: boolean
}
export type EvaluationDecision = 'consider' | 'do-not-adopt' | 'insufficient'
export type EvaluationQuality = 'qualified' | 'failed' | 'unknown'
export type EvaluationPair = 'AB' | 'BC' | 'AD' | 'DC' | 'AC'
export const EvaluationReportQuerySchema = z
  .object({
    revision: z.coerce.number().int().positive().optional(),
    pair: z.enum(['AB', 'BC', 'AC', 'AD', 'DC']).optional(),
    scope: z.enum(['all', 'paired']).default('all'),
    sample: z
      .enum([
        'all',
        'development',
        'holdout',
        'exploratory',
        'original',
        'related',
        'new',
        'unknown',
      ])
      .default('all'),
    attempt: z.enum(['first', 'final']).default('first'),
  })
  .strict()
export type EvaluationReportQuery = z.infer<typeof EvaluationReportQuerySchema>
export type EvaluationAttemptScore = Pick<
  EvaluationScore,
  | 'quality'
  | 'reason'
  | 'verdict'
  | 'detected'
  | 'missed'
  | 'falsePositives'
  | 'failedChecks'
  | 'missingChecks'
  | 'execution'
  | 'taskId'
  | 'pendingFindings'
  | 'confirmed'
> & { number: number }
export interface EvaluationScore {
  byAttempt?: Record<'first' | 'final', EvaluationAttemptScore>
  cellId: string
  caseKey: string
  variant: EvaluationVariantKey
  repeat: number
  family: string
  scenario: string
  partition: EvaluationPartition
  relation: EvaluationCase['relation']
  first: EvaluationQuality
  final: EvaluationQuality
  quality: EvaluationQuality
  execution: string
  reason: string | null
  failedChecks: string[]
  missingChecks: string[]
  critical: string[]
  detected: string[]
  missed: string[]
  falsePositives: string[]
  normal: boolean
  confirmed: boolean
  pendingFindings: boolean
  paired: boolean
  taskId: string | null
  attempts: number
  priceIds: string[]
  verdict: number | null
  evidence: {
    number: number
    state: string
    taskId: string | null
    modelCost: number | null
    toolCost: number | null
    priceRevision: string | null
    digest: string | null
    models: string[]
    verdicts: number
  }[]
}
export interface EvaluationMetrics {
  key: EvaluationVariantKey
  planned: number
  inScope: number
  allFirstQualified: number
  allFinalQualified: number
  ran: number
  judged: number
  unjudged: number
  notStarted: number
  failed: number
  timeouts: number
  canceled: number
  criticalFound: number
  criticalTotal: number
  criticalMisses: number
  falsePositives: number
  normalFalsePositives: number
  normalTotal: number
  firstQualified: number
  firstUnknown: number
  finalQualified: number
  finalUnknown: number
  modelCost: number
  toolCost: number
  costGaps: number
  totalCost: number | null
  firstUnitCost: number | null
  finalUnitCost: number | null
  pairedCost: number | null
  humanMs: number | null
  waitMs: number | null
  runtimeMs: number | null
  tokens: number | null
  byCase: { caseKey: string; planned: number; passed: number; quality: EvaluationQuality }[]
}
export interface EvaluationEffect {
  improved: number
  regressed: number
  outcome: 'gain' | 'no-gain' | 'regression' | 'insufficient'
  planned: number
  complete: number
  families: number
  reasons: string[]
}
export interface EvaluationReport {
  answerConflicts?: EvaluationAnswerConflict[]
  id: string
  report: EvaluationReportRef
  query: EvaluationReportQuery
  pairs: EvaluationPair[]
  pair: EvaluationPair
  rows: EvaluationScore[]
  metrics: EvaluationMetrics[]
  complete: number
  planned: number
  reasons: string[]
  decision: EvaluationDecision
  /** Fixed first attempts for the selected pair, independent of drill-down filters. */
  basis: {
    timePairs: number
    reviewMs: (number | null)[]
    extraMs: (number | null)[]
    unitCost: (number | null)[]
    complete: number
    planned: number
    improved: number
    regressed: number
    criticalDelta: number
    fpDelta: number
  }
  effects: Record<'development' | 'holdout', EvaluationEffect>
  differences: {
    criticalMisses: number | null
    falsePositives: number | null
    firstQualified: number | null
    knownCost: number | null
    additionalCriticalMisses: number | null
    additionalFalsePositives: number | null
  }
  interaction: { caseKey: string; repeat: number; delta: number | null }[]
}
/** Point-in-time facts for the observation owner, without execution packages, user prompts or arm-to-reviewer keys. */
export interface EvaluationFactsSnapshot {
  answerConflicts?: EvaluationAnswerConflict[]
  id: string
  report: EvaluationReportRef
  policy: EvaluationPolicy
  template: EvaluationSpec['template']
  declared: EvaluationSpec['declared']
  samples: Pick<
    EvaluationSample,
    'key' | 'familyKey' | 'scenario' | 'partition' | 'relation' | 'oracle'
  >[]
  variants: Pick<EvaluationFrozenVariant, 'key' | 'method' | 'changes' | 'prices'>[]
  cells: EvaluationCell[]
  warnings: string[]
}

export const CapabilityMemberSchema = z
  .object({
    type: z.enum(['workflow', 'workgroup', 'agent', 'digital-employee']),
    id,
    source: text(400),
    proposal: text(400).optional(),
  })
  .strict()
export type CapabilityMember = z.infer<typeof CapabilityMemberSchema>
export const CapabilityDraftSchema = z
  .object({
    id: id.optional(),
    expectedVersion: count,
    name: id,
    window: ObservationScopesQuerySchema,
    members: z.array(CapabilityMemberSchema).min(1).max(60),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (
      !!v.id !== v.expectedVersion > 0 ||
      new Set(v.members.map((m) => m.type + '/' + m.id)).size !== v.members.length ||
      v.members.some((m) => m.id === '-')
    )
      ctx.addIssue({ code: 'custom', message: 'invalid-group-members-or-revision' })
  })
export type CapabilityDraft = z.infer<typeof CapabilityDraftSchema>
export const CapabilitySaveSchema = z
  .object({ draft: CapabilityDraftSchema, previewDigest: digest, ...experimentRequest })
  .strict()
export type CapabilitySave = z.infer<typeof CapabilitySaveSchema>
export const CapabilityRevisionQuerySchema = z
  .object({ revision: z.coerce.number().int().positive().optional() })
  .strict()
export interface CapabilityUnit {
  type: ObservationUnitType
  unitId: string
  taskId: string | null
  name: string
  revision: number | null
  interventions: number
  startedAt: number
  archived: boolean
  status: string
}
export interface CapabilityEvidence {
  id: string
  report: number
  workflowRevision: number
  scenarios: string[]
  decision: EvaluationDecision
  misses: { caseKey: string; issue: string }[]
  at: number
}
export interface CapabilityResource extends CapabilityMember {
  name: string | null
  units: CapabilityUnit[]
  revisions: (number | null)[]
  interventions: number
  latest: CapabilityEvidence | null
  historical: CapabilityEvidence | null
  status:
    | 'unavailable'
    | 'no-evaluation'
    | 'outdated'
    | 'unknown-version'
    | 'unconfirmed'
    | 'comparable'
    | 'unsupported'
}
export interface CapabilityProjection {
  name: string
  members: CapabilityResource[]
  units: number
  interventions: number
  window: CapabilityDraft['window']
  overlaps: CapabilityUnit[]
  teamTotal: number
  scope: 'all' | 'own'
  coverage: ObservationCoverage
  digest: string
}
export interface CapabilityGroupRevision extends CapabilityProjection {
  id: string
  version: number
  savedAt: number
  author: string
}
export interface CapabilityGroupSummary {
  id: string
  version: number
  name: string
  updatedAt: number
  members: CapabilityMember[]
}
export interface CapabilityGroups {
  items: CapabilityGroupSummary[]
  scope: 'all' | 'own'
  window: CapabilityDraft['window']
  groups: CapabilityProjection[]
  teamTotal: number
  interventions: number
  overlaps: CapabilityUnit[]
}
