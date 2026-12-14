import {
  ReviewObservationSchema,
  type ReviewMethod,
  type ReviewObservation,
  type ReviewRunReceipt,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { sha256Hex } from './digest'
import { canonicalJson } from './executionIntent'

export const reviewDigest = (value: unknown) => sha256Hex(canonicalJson(value))
export interface ReviewRuntimeProfile {
  model: string | null
  variant: string | null
  temperature: number | null
  steps: number | null
  maxSteps: number | null
  isSandbox: boolean
  extraArgs?: readonly string[] | null
}
export function reviewRuntimeFacts(
  protocol: string,
  params: ReviewRuntimeProfile,
  configDir: unknown,
  identity: unknown,
) {
  return {
    protocol,
    model: params.model,
    variant: params.variant,
    temperature: params.temperature,
    steps: params.steps,
    maxSteps: params.maxSteps,
    isSandbox: params.isSandbox,
    extraArgs: params.extraArgs ?? null,
    configDir,
    identity: identity ?? null,
  }
}
export type ReviewRuntimeFacts = ReturnType<typeof reviewRuntimeFacts>
export interface ReviewAgentFacts {
  id: string
  name: string
  updatedAt: number
  bodyMd: string
  runtime?: string
  outputs: string[]
  outputKinds?: Record<string, string>
  permission: Record<string, unknown>
  dependsOn: readonly unknown[]
  mcp: readonly unknown[]
  skills: readonly unknown[]
  plugins: readonly unknown[]
  branchPorts?: readonly string[]
  frontmatterExtra?: Record<string, unknown>
}
export interface ReviewWorkflow {
  id: string
  version: number
  name: string
  definition: WorkflowDefinition
}
export interface FrozenReviewMethod {
  method: ReviewMethod
  workflow: ReviewWorkflow
}
export interface ReviewAgentResolution {
  agent: ReviewAgentFacts
  runtime: ReviewRuntimeFacts
  registered: boolean
}

function methodShape(definition: WorkflowDefinition): string[] {
  const result: string[] = []
  const input = definition.inputs[0]
  const starts = definition.nodes.filter((n) => n.kind === 'input')
  const ends = definition.nodes.filter((n) => n.kind === 'output')
  // On current definitions the only binding is the edge itself.
  const ports = definition.edges.filter((e) => e.target.nodeId === ends[0]?.id)
  const bind = ports[0]?.source
  const origin = definition.nodes.find((n) => n.id === bind?.nodeId)
  if (
    definition.inputs.length !== 1 ||
    input?.key !== 'reviewSample' ||
    input.kind !== 'text' ||
    starts.length !== 1 ||
    starts[0]?.inputKey !== 'reviewSample'
  )
    result.push('review-sample-input')
  if (
    ends.length !== 1 ||
    ports.length !== 1 ||
    ports[0]?.target.portName !== 'reviewResult' ||
    origin?.kind !== 'agent-single' ||
    bind?.portName !== 'reviewResult'
  )
    result.push('review-result-output')
  // No hidden work in a branch, loop, control, delivery node, nested call or
  // unresolved reference. A catalog entry is not evidence of replayability.
  const reachable = new Set(starts.map((n) => n.id))
  const visited = new Set(ends.map((n) => n.id))
  for (let pass = 0; pass < definition.nodes.length; pass++) {
    for (const e of definition.edges) {
      if (reachable.has(e.source.nodeId)) reachable.add(e.target.nodeId)
      if (visited.has(e.target.nodeId)) visited.add(e.source.nodeId)
    }
  }
  for (const n of definition.nodes) {
    if (!['agent-single', 'input', 'output'].includes(n.kind))
      result.push('unsupported-node:' + n.kind + ':' + n.id)
    else if (!reachable.has(n.id) || !visited.has(n.id)) result.push('disconnected-node:' + n.id)
    else if (n.kind === 'agent-single' && !n.agentId) result.push('missing-agent:' + n.id)
    if (n.reviewFrozenAgent !== undefined || n.reviewRuntimeDigest !== undefined)
      result.push('reserved-field:' + n.id)
  }
  if (
    !definition.edges.some(
      (e) =>
        e.target.nodeId === ends[0]?.id &&
        e.target.portName === 'reviewResult' &&
        e.source.nodeId === bind?.nodeId &&
        e.source.portName === 'reviewResult',
    )
  )
    result.push('review-result-binding')
  return result
}

export function freezeReviewMethod(
  workflow: ReviewWorkflow,
  agents: Map<string, ReviewAgentResolution>,
  unavailable: readonly string[] = [],
): FrozenReviewMethod {
  const definition = workflow.definition
  const limitations = [...methodShape(definition), ...unavailable]
  const summaries: ReviewMethod['agents'] = []
  const steps: unknown[] = [],
    prompts: unknown[] = [],
    tools: unknown[] = [],
    models: string[] = [],
    environments: unknown[] = []
  // Positions, display names and generated ids do not turn a model-only change
  // into a change of the algorithm. Edges use ordered node indices.
  const ids = new Map(definition.nodes.map((n, i) => [n.id, i]))
  const nodes = definition.nodes.map((n) => {
    const {
      id,
      position: _position,
      agentName: _name,
      title: _title,
      agentId,
      promptTemplate,
      ports: _ports,
      ...step
    } = n
    steps.push(step)
    if (n.kind !== 'agent-single') return n
    const resolved = agents.get(agentId ?? '')
    if (!resolved) {
      limitations.push('missing-agent:' + id)
      return n
    }
    const { agent, runtime } = resolved
    if (
      !agent.runtime ||
      !resolved.registered ||
      !runtime.identity ||
      runtime.protocol !== 'opencode'
    )
      limitations.push('unsupported-runtime:' + id)
    if (!runtime.model || /(^|[/:_-])(default|latest|auto|preview)$/iu.test(runtime.model))
      limitations.push('floating-model:' + id)
    if (
      agent.permission['*'] !== 'deny' ||
      Object.values(agent.permission).some((v) => v !== 'deny') ||
      agent.skills.length ||
      agent.dependsOn.length ||
      agent.mcp.length ||
      agent.plugins.length ||
      agent.branchPorts?.length ||
      runtime.extraArgs?.length
    )
      limitations.push('unsupported-tools:' + id)
    if (
      n.id ===
        definition.edges.find(
          (edge) => edge.target.nodeId === definition.nodes.find((x) => x.kind === 'output')?.id,
        )?.source.nodeId &&
      !agent.outputs.includes('reviewResult')
    )
      limitations.push('review-result-binding')
    if (agent.outputs.some((o) => (agent.outputKinds?.[o] ?? 'string') !== 'string'))
      limitations.push('unsupported-output:' + id)
    const template = typeof promptTemplate === 'string' ? promptTemplate : ''
    const prompt = [agent.bodyMd, template]
    const { model, identity: _identity, ...env } = runtime
    const pinned = runtime.identity as {
      registrationId?: string
      configurationRevision?: number
    } | null
    // A newly registered runtime starts at configuration revision zero.
    if (
      !pinned?.registrationId ||
      !Number.isSafeInteger(pinned.configurationRevision) ||
      pinned.configurationRevision! < 0
    )
      limitations.push('unversioned-runtime:' + id)
    summaries.push({
      id: agent.id,
      name: agent.name,
      revision: agent.updatedAt,
      runtime: agent.runtime ?? '',
      model: model ?? '',
      runtimeId: pinned?.registrationId ?? '',
      runtimeRevision: pinned?.configurationRevision ?? 0,
      parameters: {
        variant: runtime.variant,
        temperature: runtime.temperature,
        steps: runtime.steps,
        maxSteps: runtime.maxSteps,
        isSandbox: runtime.isSandbox,
      },
      promptDigest: reviewDigest(prompt),
      parametersDigest: reviewDigest(env),
      skills: [],
    })
    prompts.push(prompt)
    models.push(model ?? '')
    tools.push(agent.permission)
    environments.push(env)
    steps.push([agent.outputs, agent.outputKinds ?? {}])
    return { ...n, reviewFrozenAgent: agent, reviewRuntimeDigest: reviewDigest(runtime) }
  })
  const edges = definition.edges
    .map(({ source, target }) => [
      ids.get(source.nodeId),
      source.portName,
      ids.get(target.nodeId),
      target.portName,
    ])
    .sort()
  // Removing a redundant step using the very same model keeps the model
  // dimension stable. For heterogeneous workflows the assignment matters.
  const assignment = (items: unknown[]) => {
    const keys = items.map(reviewDigest)
    return new Set(keys).size === 1 ? keys.slice(0, 1) : keys
  }
  const dimensions = {
    steps: reviewDigest([steps, edges]),
    prompt: reviewDigest(prompts),
    model: reviewDigest(assignment(models)),
    tools: reviewDigest(assignment(tools)),
    environment: reviewDigest(assignment(environments)),
    memory: reviewDigest([]),
  }
  const frozen = { ...workflow, definition: { ...definition, nodes } }
  return {
    method: {
      id: workflow.id,
      name: workflow.name,
      revision: workflow.version,
      digest: reviewDigest(frozen),
      limitations: [...new Set(limitations)],
      agents: summaries,
      dimensions,
    },
    workflow: frozen,
  }
}

export function observationFromReceipt(
  raw: string | null,
  sampleId: string,
): { output: ReviewObservation | null; error: string | null } {
  if (!raw) return { output: null, error: 'missing-review-result' }
  try {
    const parsed = ReviewObservationSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) return { output: null, error: 'invalid-review-result' }
    if (parsed.data.sampleId !== sampleId) return { output: null, error: 'sample-id-mismatch' }
    return { output: parsed.data, error: null }
  } catch {
    return { output: null, error: 'invalid-review-result' }
  }
}

export function sealReceipt(receipt: ReviewRunReceipt): ReviewRunReceipt {
  return { ...receipt, digest: reviewDigest({ ...receipt, digest: null }) }
}
