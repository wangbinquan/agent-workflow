import { z } from 'zod'
import { utf16MaxLength } from './utf16Length'

export const experimentText = (max = 20000) => z.string().check(utf16MaxLength(max))
export const experimentId = experimentText(200).trim().min(1)
export const experimentNote = experimentText().trim().min(1)
export const experimentRevision = z.number().int().positive()
export const experimentDigest = z.string().regex(/^[a-f0-9]{64}$/)
export const experimentRequest = { requestId: experimentId }
export const experimentChange = { ...experimentRequest, expectedVersion: experimentRevision }
export const ExecutionPurposeSchema = z.enum(['production', 'check-trial', 'evaluation'])
export type ExecutionPurpose = z.infer<typeof ExecutionPurposeSchema>
export const ReviewMethodRefSchema = z
  .object({ id: experimentId, revision: experimentRevision, digest: experimentDigest })
  .strict()
export type ReviewMethodRef = z.infer<typeof ReviewMethodRefSchema>
export const ReviewBudgetSchema = z
  .object({
    maxDurationMs: z.number().int().positive().max(86400000),
    maxTotalTokens: z.number().int().positive().max(10000000),
  })
  .strict()
export type ReviewBudget = z.infer<typeof ReviewBudgetSchema>
/** The new-template picker and the frozen run must agree on floating model aliases. */
export function isPinnedReviewModel(model: string | null | undefined): model is string {
  return !!model?.trim() && !/(^|[/:_-])(default|latest|auto|preview)$/iu.test(model.trim())
}
export interface ReviewMethod extends ReviewMethodRef {
  name: string
  limitations: string[]
  agents: Array<{
    id: string
    name: string
    revision: number
    runtime: string
    runtimeId: string
    runtimeRevision: number
    parameters: {
      variant: string | null
      temperature: number | null
      steps: number | null
      maxSteps: number | null
      isSandbox: boolean
    }
    model: string
    promptDigest: string
    parametersDigest: string
    skills: string[]
  }>
  dimensions: {
    steps: string
    prompt: string
    model: string
    tools: string
    environment: string
    memory: string
  }
}
export const ReviewTargetRefSchema = z
  .object({
    taskId: experimentId,
    repoId: experimentId,
    paths: z.array(experimentText(1000).trim().min(1)).max(40),
  })
  .strict()
export type ReviewTargetRef = z.infer<typeof ReviewTargetRefSchema>
export interface ReviewTarget extends ReviewTargetRef {
  name: string
  baseline: string
  candidate: string
  digest: string
  inputDigest: string
  family: string | null
  ancestry: string[]
  files: { path: string; digest: string; bytes: number }[]
  sourceRef: string | null
  limitations: string[]
}
/** This is the complete input contract of an isolated review task.
 * Expected issues, reviewer comments and later fixes never enter this shape. */
export interface ReviewSample {
  schemaVersion: 1
  sampleId: string
  input: string
  baseline: string
  candidate: string
  files: Array<{ path: string; digest: string; content: string }>
  environment: { methodDigest: string; materialsDigest: string; memory: 'empty' }
}
export const ReviewObservationSchema = z
  .object({
    schemaVersion: z.literal(1),
    sampleId: experimentId,
    status: z.enum(['completed', 'unavailable', 'inconclusive']),
    actual: experimentNote,
    findings: z.array(z.object({ id: experimentId, text: experimentNote }).strict()).max(100),
    checks: z
      .array(
        z.object({ id: experimentId, passed: z.boolean(), observation: experimentNote }).strict(),
      )
      .max(100),
    artifacts: z.array(z.object({ ref: experimentId, digest: experimentDigest }).strict()).max(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const rows of [value.findings, value.checks])
      if (new Set(rows.map((r) => r.id)).size !== rows.length)
        ctx.addIssue({ code: 'custom', message: 'duplicate-result-id' })
  })
export type ReviewObservation = z.infer<typeof ReviewObservationSchema>
export const ReviewRunStateSchema = z.enum([
  'queued',
  'running',
  'canceling',
  'completed',
  'timeout',
  'environment-missing',
  'failed',
  'canceled',
  'unverified',
  'awaiting-observation',
])
export type ReviewRunState = z.infer<typeof ReviewRunStateSchema>
export interface ReviewRunReceipt {
  taskId: string | null
  generation: number | null
  state: ReviewRunState
  error: string | null
  output: ReviewObservation | null
  raw: string | null
  digest: string | null
  startedAt: number | null
  finishedAt: number | null
  inputTokens: number | null
  outputTokens: number | null
  knownModelCost?: number
  observedPriceIds?: string[]
  modelCost: number | null
  toolCost: number | null
  priceRevision: string | null
  models: string[]
  environmentDigest: string | null
}
export const reviewReceiptSettled = (state: ReviewRunState) =>
  ['completed', 'timeout', 'environment-missing', 'failed', 'canceled'].includes(state)
export interface ReviewRunPlan {
  taskId: string
  purpose: Exclude<ExecutionPurpose, 'production'>
  sampleId: string
  method: ReviewMethod
  target: ReviewTarget
  budget: ReviewBudget
  // The immutable package contains the workflow/agent definitions and
  // candidate bytes. It is persisted by the owner and omitted from HTTP views.
  packageJson: string
}
export interface ReviewRunIntent {
  plan: ReviewRunPlan
  receipt: ReviewRunReceipt
  requestedAt: number
  requestedBy: string
  cancelRequested: boolean
}
export function pendingReviewReceipt(taskId: string | null): ReviewRunReceipt {
  return {
    taskId,
    generation: null,
    state: taskId ? 'queued' : 'awaiting-observation',
    error: null,
    output: null,
    raw: null,
    digest: null,
    startedAt: null,
    finishedAt: null,
    inputTokens: null,
    outputTokens: null,
    modelCost: null,
    toolCost: null,
    priceRevision: null,
    models: [],
    environmentDigest: null,
  }
}

export interface ReviewTaskOption {
  /** Archive provenance only. Never a runnable snapshot. */
  sourceCaseId?: string
  id: string
  name: string
  repos: Array<{ id: string; name: string }>
  startedAt: number
}
export const ReviewTargetSearchSchema = z
  .object({
    source: z.literal('comment').optional(),
    taskId: experimentId.optional(),
    repoId: experimentId.optional(),
    q: experimentText(200).optional(),
    before: z.coerce.number().int().positive().optional(),
    taskIds: z
      .string()
      .transform((s) => s.split(','))
      .pipe(z.array(experimentId).min(1).max(50))
      .optional(),
  })
  .strict()
export type ReviewTargetSearch = z.infer<typeof ReviewTargetSearchSchema>

/** A reproducible starting point, saved through the normal resource editor. */
export function reviewWorkflowTemplate(agent: { id: string; name: string }, instructions = '') {
  const incoming = { nodeId: 'material', portName: 'reviewSample' }
  const result = { nodeId: 'inspect', portName: 'reviewResult' }
  return {
    $schema_version: 7 as const,
    inputs: [
      {
        kind: 'text' as const,
        key: 'reviewSample',
        label: 'Review sample (JSON)',
        required: true,
        multiline: true,
      },
    ],
    nodes: [
      {
        kind: 'input' as const,
        id: 'material',
        inputKey: 'reviewSample',
        position: { x: 0, y: 0 },
      },
      {
        kind: 'agent-single' as const,
        id: 'inspect',
        agentId: agent.id,
        agentName: agent.name,
        position: { x: 320, y: 0 },
        promptTemplate: [
          instructions,
          'Review only the supplied reviewSample JSON. Do not run tools or modify files. Put a JSON string in the reviewResult port. Use the exact sampleId and this schema. Each finding needs a unique id and text. Each check needs id, passed and observation. Each artifact needs a ref and sha256 digest. Use inconclusive if evidence is missing.',
          '{"schemaVersion":1,"sampleId":"...","status":"completed","actual":"...","findings":[],"checks":[],"artifacts":[]}',
          '{{reviewSample}}',
        ].join('\n'),
      },
      {
        kind: 'output' as const,
        id: 'observation',
        position: { x: 640, y: 0 },
      },
    ],
    edges: [
      { id: 'sample', source: incoming, target: { nodeId: 'inspect', portName: 'reviewSample' } },
      { id: 'result', source: result, target: { nodeId: 'observation', portName: 'reviewResult' } },
    ],
  }
}
