// RFC-686 (RFC-294 S15 batch 6b) — the rerun prompt context of a review decision, moved from HEAD 302cefa's
// `infrastructure/review.ts` (`buildReviewPromptContext`, its per-decision builders and `buildSiblingOutputsBlock`).
// Read-only: its statements and task-execution calls are members of the read port (`../ports/reviewRouteOperations.ts`)
// and the upstream agent profile is the upstream agent port; it builds no error and draws no clock or id.
import {
  isMultiMarkdownUpstream,
  migrateWorkflowDefinitionToLatest,
  SIBLING_OUTPUTS_INSTRUCTION,
  WorkflowDefinitionSchema,
  type AgentOutputKind,
  type DocVersionDecision,
  type ReviewPromptContext,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { createLogger } from '@/platform/logging/logger'
import type { ReviewDocumentRow } from '../../domain/reviewDocumentRows'
import type { ReviewPromptContextDependencies } from '../ports/reviewRouteOperations'

const log = createLogger('review')

// ---------------------------------------------------------------------------
// Prompt rendering for {{__review_comments__}}.
// ---------------------------------------------------------------------------

/**
 * RFC-149: per-decision ReviewPromptContext builders — the sister table to
 * REVIEW_DECISION_POLICY (design D1: these builders eat the decided
 * doc_versions row + the reads, so they stay out of the pure-data
 * main table). `null` = the decision contributes no re-run context.
 */
type ReviewPromptCtxBuilder = (args: {
  dependencies: ReviewPromptContextDependencies
  taskId: string
  upstreamNodeId: string
  dv: ReviewDocumentRow
}) => Promise<ReviewPromptContext | undefined>

const REVIEW_PROMPT_CTX_BUILDERS: Record<DocVersionDecision, ReviewPromptCtxBuilder | null> = {
  pending: null,
  approved: null,
  superseded: null,
  rejected: async ({ dv }) => ({ rejection: dv.decisionReason ?? '' }),
  iterated: async ({ dependencies, taskId, upstreamNodeId, dv }) => {
    // RFC-079: multi-document iterate. The latest decided row is just ONE item
    // of the round; aggregate EVERY iterated item's feedback for this upstream
    // at the same reviewIteration so the re-run prompt sees all per-document
    // comments — not only the most-recently-touched item. Each item's
    // decisionReason already carries a `**File**: <path>` header (rendered with
    // its itemPath), which is the per-document distinction. Single-document rows
    // (item_index NULL) skip this and keep the legacy single-row path below.
    if (dv.itemIndex !== null) {
      const roundRows = await dependencies.reads.iteratedDocuments({
        taskId,
        upstreamNodeId,
        reviewIteration: dv.reviewIteration,
      })
      const sections = roundRows
        .map((r) => (r.decisionReason ?? '').trim())
        .filter((s) => s.length > 0)
      // sibling-outputs (RFC-014 multi-PORT) is orthogonal to multi-DOC (one
      // list port, many items) and does not apply to a multi-document round.
      return {
        comments: sections.join('\n\n'),
        iterateTargetPort: dv.sourcePortName,
      }
    }
    const ctx: ReviewPromptContext = {
      comments: dv.decisionReason ?? '',
      iterateTargetPort: dv.sourcePortName,
    }
    const siblingOutputs = await buildSiblingOutputsBlock(dependencies, {
      taskId,
      upstreamNodeId,
      targetPortName: dv.sourcePortName,
    })
    if (siblingOutputs !== undefined) ctx.siblingOutputs = siblingOutputs
    return ctx
  },
}

/** Which upstream's rerun the context is for. */
export interface ReviewPromptContextArgs {
  upstreamNodeId: string
  taskId: string
  iteration: number
}

/**
 * Build the ReviewPromptContext for the upstream re-run on reject/iterate.
 * Called by the scheduler when it re-runs the upstream node after a decision.
 *
 * RFC-014: on the iterate path, if the upstream agent declares ≥ 2 markdown
 * outputs AND has `syncOutputsOnIterate: true`, the context also carries a
 * pre-rendered `siblingOutputs` block (English consistency instruction +
 * each sibling document's current body). Reject path always leaves
 * `siblingOutputs` undefined — locked by review-prompt-injection.test.ts A6.
 */
export async function buildReviewPromptContext(
  dependencies: ReviewPromptContextDependencies,
  args: ReviewPromptContextArgs,
): Promise<ReviewPromptContext | undefined> {
  const { upstreamNodeId, taskId, iteration } = args
  // Find the most recently USER-decided doc_version where sourceNodeId =
  // upstreamNodeId. SQLite orders NULL first in DESC, so:
  //   - pending rows must be filtered explicitly (otherwise their NULL
  //     decidedAt would win in DESC)
  //   - rows produced by cascadeSiblingReviews (decidedBy=SYSTEM_DECIDER) must
  //     be filtered too — those mark "this port's pending doc was invalidated
  //     by a sibling decision", not "the user decided on this port". Without
  //     this filter, RFC-014's multi-port iterate would surface the
  //     system-decided cascade row instead of the user's iterate row.
  const dvRows = await dependencies.reads.latestUserDecision(taskId, upstreamNodeId)
  const dv = dvRows[0]
  if (dv === undefined) return undefined
  // RFC-149: per-decision ctx construction is table-driven (sister table
  // above); pending / approved / superseded rows contribute no context.
  void iteration
  const builder = REVIEW_PROMPT_CTX_BUILDERS[dv.decision as DocVersionDecision] ?? null
  if (builder === null) return undefined
  const context = await builder({ dependencies, taskId, upstreamNodeId, dv })
  if (context === undefined || dv.decision !== 'iterated') return context

  // RFC-292: the custom review-comment template belongs to the review node,
  // while the prompt is rendered for its upstream agent. Resolve it from the
  // frozen task snapshot so a mid-run workflow edit cannot change an already
  // launched task. Reject/approve/pending paths intentionally never receive it.
  const taskRow = (await dependencies.reads.taskDefinitionContexts(taskId))[0]
  if (taskRow === undefined) return context
  try {
    const parsed = WorkflowDefinitionSchema.parse(JSON.parse(taskRow.workflowSnapshot))
    const definition = migrateWorkflowDefinitionToLatest(parsed)
    const reviewNode = definition.nodes.find((node) => node.id === dv.reviewNodeId)
    if (reviewNode?.kind === 'review') {
      const template = (reviewNode as Record<string, unknown>).commentInjectTemplate
      if (typeof template === 'string' && template.trim().length > 0) {
        context.commentInjectTemplate = template
      }
    }
  } catch (error) {
    log.warn('review prompt: frozen workflow snapshot is invalid; using default comments', {
      taskId,
      reviewNodeId: dv.reviewNodeId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return context
}

// ---------------------------------------------------------------------------
// RFC-014: sibling-outputs block builder.
// ---------------------------------------------------------------------------

export interface BuildSiblingOutputsArgs {
  taskId: string
  /** Upstream agent node id (from doc_version.sourceNodeId). */
  upstreamNodeId: string
  /** Port being iterated — excluded from the sibling list. */
  targetPortName: string
}

/**
 * RFC-014 §3.2: assemble the `{{__sibling_outputs__}}` payload. Returns
 * undefined when:
 *   - the upstream agent doesn't have `syncOutputsOnIterate: true`, OR
 *   - the agent declares < 2 markdown[_file] outputs, OR
 *   - no sibling port has any doc_version body to read.
 *
 * Otherwise returns a markdown block with the stable English instruction
 * prefix + a `### {port}\n{body}` section per sibling.
 */
export async function buildSiblingOutputsBlock(
  dependencies: ReviewPromptContextDependencies,
  args: BuildSiblingOutputsArgs,
): Promise<string | undefined> {
  const { taskId, upstreamNodeId, targetPortName } = args

  const taskRow = (await dependencies.reads.taskDefinitionContexts(taskId))[0]
  if (taskRow === undefined) return undefined
  let definition: WorkflowDefinition
  try {
    definition = migrateWorkflowDefinitionToLatest(
      JSON.parse(taskRow.workflowSnapshot) as WorkflowDefinition,
    )
  } catch {
    return undefined
  }
  const upstreamNode = definition.nodes.find((n) => n.id === upstreamNodeId)
  if (upstreamNode === undefined) return undefined
  // RFC-223 (PR-3a): resolve the upstream agent by the frozen CANONICAL id first
  // (rename/ABA-safe); fall back to name only for legacy / unstamped snapshots.
  const agentName = (upstreamNode as Record<string, unknown>).agentName
  const agentId = (upstreamNode as { agentId?: unknown }).agentId
  if (typeof agentId !== 'string' || agentId.length === 0) return undefined
  const agentRow = await dependencies.upstreamAgents.outputProfile(agentId)
  if (agentRow === null) {
    log.warn('sibling-outputs: upstream agent row not found; skipping', { agentName, taskId })
    return undefined
  }

  let outputKinds: Record<string, AgentOutputKind> = {}
  try {
    const fmExtra = JSON.parse(agentRow.frontmatterExtra) as Record<string, unknown>
    const raw = fmExtra.outputKinds
    if (raw !== null && raw !== undefined && typeof raw === 'object') {
      for (const [port, kind] of Object.entries(raw as Record<string, unknown>)) {
        // RFC-081: surface every declared (string) kind; isMultiMarkdownUpstream
        // now decides which are markdown-bodied via isReviewableBodyKind, so a
        // path<md> sibling is no longer silently dropped here.
        if (typeof kind === 'string') {
          outputKinds[port] = kind
        }
      }
    }
  } catch {
    outputKinds = {}
  }

  let outputNames: string[] = []
  try {
    outputNames = JSON.parse(agentRow.outputs) as string[]
  } catch {
    return undefined
  }

  const { trigger, markdownPorts } = isMultiMarkdownUpstream({
    outputs: outputNames.map((name) => {
      const kind = outputKinds[name]
      return kind !== undefined ? { name, kind } : { name }
    }),
    syncOutputsOnIterate: agentRow.syncOutputsOnIterate,
  })
  if (!trigger) return undefined

  const siblingPortNames = markdownPorts.filter((p) => p !== targetPortName)
  if (siblingPortNames.length === 0) return undefined

  // RFC-014 §3.2 (updated): emit worktree-relative file paths only, not body
  // text — the agent already has cwd = worktree and can re-read whichever
  // sibling files it needs. Skipping the body keeps the prompt short and
  // avoids re-injecting potentially stale snapshots when the worktree was
  // touched between iterations. Inline `markdown` ports (no sourceFilePath)
  // are skipped entirely; if every sibling is inline → return undefined and
  // the prompt token resolves to empty.
  const sections: string[] = []
  for (const portName of siblingPortNames) {
    const rows = await dependencies.reads.latestPortDocument({ taskId, upstreamNodeId, portName })
    const row = rows[0]
    if (row === undefined) continue
    const path = row.sourceFilePath
    if (path === null || path === undefined || path.trim().length === 0) continue
    sections.push(`- ${portName}: ${path}`)
  }
  if (sections.length === 0) return undefined
  return `${SIBLING_OUTPUTS_INSTRUCTION}\n\n${sections.join('\n')}`
}
