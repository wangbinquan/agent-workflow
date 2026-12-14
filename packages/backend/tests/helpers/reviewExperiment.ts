import {
  pendingReviewReceipt,
  reviewWorkflowTemplate,
  type ReviewRunPlan,
  type ReviewRunReceipt,
  type ReviewTarget,
  type ReviewSample,
  type ReviewCheckContent,
  type ReviewCheckSource,
} from '@agent-workflow/shared'
import {
  freezeReviewMethod,
  reviewDigest,
  reviewRuntimeFacts,
  sealReceipt,
} from '@/modules/task-execution/domain/reviewExperiment'
import { buildActor } from './auth/actor'

export const author = buildActor({
  source: 'session',
  user: {
    id: 'author',
    role: 'admin',
    status: 'active',
    displayName: 'Author',
    username: 'author',
  },
})
export const reviewer = buildActor({
  source: 'session',
  user: { ...author.user, id: 'reviewer', username: 'reviewer', role: 'user' },
})
export const budget = { maxDurationMs: 10000, maxTotalTokens: 2000 }
export function taskTarget(taskId: string, paths: string[] = [], stamp = 'before'): ReviewTarget {
  return {
    taskId,
    repoId: 'repo',
    paths,
    name: taskId,
    baseline: 'base',
    candidate: reviewDigest([stamp, taskId]),
    digest: reviewDigest([stamp, taskId, paths]),
    inputDigest: reviewDigest(['input', taskId]),
    family: reviewDigest(['family', taskId]),
    ancestry: [taskId],
    files: paths.map((path) => ({ path, digest: reviewDigest(path), bytes: 50 })),
    sourceRef: null,
    limitations: [],
  }
}
export const source: ReviewCheckSource = {
  taskId: 'origin',
  repoId: 'repo',
  docVersionId: 'v1',
  commentId: 'c1',
  decision: 'approved',
  versionIndex: 1,
  nodeId: 'review',
  comment: {
    id: 'c1',
    docVersionId: 'v1',
    author: 'author',
    createdAt: 1,
    commentText: 'Notify both subscribers',
    anchor: {
      sectionPath: 'Event',
      paragraphIdx: 0,
      offsetStart: 0,
      offsetEnd: 9,
      selectedText: 'two users',
      contextBefore: '',
      contextAfter: '',
      occurrenceIndex: 1,
    },
  },
  excerpt: 'two users',
  bodyDigest: reviewDigest('two users'),
  target: taskTarget('origin'),
}
export const manual: ReviewCheckContent = {
  name: 'Separate subscriptions',
  constraint: 'Notify both',
  counterexample: '("a","b:c"), ("a:b","c")',
  expected: '2 deliveries',
  expectationSource: 'Contract 5',
  observed: 'actual 1',
  repair: 'tuple encoding',
  applies: 'colon permitted',
  exceptions: 'disallowed in all channels',
  references: ['contract-5'],
  method: {
    kind: 'manual',
    steps: 'send notifications',
    requiredEvidence: 'delivery log\noriginal checks',
  },
}
export function method(
  id = 'A',
  model = 'model-20261201',
  instructions = '',
  revision = 1,
  configurationRevision = revision,
  toolFreeReview = true,
) {
  const agent = {
    id: 'agent-' + id,
    name: 'reviewer-' + id,
    runtime: 'review-runtime',
    updatedAt: 1,
    bodyMd: 'Review',
    permission: { '*': 'deny' },
    outputs: ['reviewResult'],
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
  }
  const runtime = reviewRuntimeFacts(
    'opencode',
    { model, steps: null, maxSteps: null, variant: null, temperature: 0, isSandbox: false },
    { env: 'CONFIG', name: 'test' },
    { registrationId: id, configurationRevision },
  )
  return freezeReviewMethod(
    {
      id,
      name: 'Review ' + id,
      version: revision,
      definition: reviewWorkflowTemplate(agent, instructions),
    },
    new Map([[agent.id, { agent, runtime, registered: true, toolFreeReview }]]),
  )
}
export function prepared(
  taskId: string,
  sampleId: string,
  target: ReviewTarget,
  selected = method(),
): ReviewRunPlan {
  const sample: ReviewSample = {
    schemaVersion: 1,
    sampleId,
    input: 'question',
    baseline: target.baseline,
    candidate: target.candidate,
    files: [],
    environment: {
      methodDigest: selected.method.digest,
      materialsDigest: target.digest,
      memory: 'empty',
    },
  }
  return {
    taskId,
    sampleId,
    purpose: 'check-trial',
    target,
    method: selected.method,
    budget,
    packageJson: JSON.stringify({ workflow: selected.workflow, sample }),
  }
}
export function settled(plan: ReviewRunPlan, change: Partial<ReviewRunReceipt> = {}) {
  return sealReceipt({
    ...pendingReviewReceipt(plan.taskId),
    state: 'completed',
    generation: 0,
    startedAt: 1000,
    finishedAt: 2000,
    output: {
      schemaVersion: 1,
      sampleId: plan.sampleId,
      actual: '1 delivery',
      status: 'completed',
      checks: [{ id: 'delivery', passed: false, observation: 'one' }],
      findings: [{ id: 'f1', text: 'collision' }],
      artifacts: [],
    },
    inputTokens: 20,
    outputTokens: 10,
    priceRevision: 'price-1',
    modelCost: 3,
    toolCost: 0,
    models: [plan.method.agents[0]!.model],
    environmentDigest: plan.method.dimensions.environment,
    ...change,
  })
}
