// RFC-685 (RFC-294 S15 batch 6a) — the review decision's pure rules, moved verbatim from HEAD 84fe72f50's
// `infrastructure/review.ts`: the `{{__review_comments__}}` rendering, the canonical decision payload (the request hash
// and the compatibility idempotency key are taken over it), the supersede breadcrumb prefix and the review-node boolean
// config read.
import {
  cleanText,
  type NodeRunStatus,
  type ReviewComment,
  type ReviewDecisionKind,
  type WorkflowNode,
} from '@agent-workflow/shared'
import { canonicalHumanGateValueJson } from './canonicalGateRequest'

/** RFC-145: human-readable supersede breadcrumb prefix (message builder only —
 *  the machine contract is the superseded_by_review / rolled_back columns). */
export const REVIEW_SUPERSEDE_MARKER_PREFIX = 'superseded-by-review-'

const OVER_WITHOUT_RESULT: ReadonlySet<NodeRunStatus> = new Set([
  'failed',
  'canceled',
  'interrupted',
  'exhausted',
])

/**
 * Whether a run has ended and left nothing behind. When a decision runs its node again, there is nothing to take back: the
 * run stays as it is, and the rerun stands beside it, as after a retry.
 */
export function isOverWithoutResult(run: { readonly status: NodeRunStatus }): boolean {
  return OVER_WITHOUT_RESULT.has(run.status)
}

export interface RenderCommentsForPromptOptions {
  /**
   * Worktree-relative path the reviewed document was read from. When set,
   * the renderer prepends a single `**File**: \`<path>\`` line so the
   * iterate re-run prompt cites which file the agent should modify.
   * Captured at dispatch time on `doc_versions.source_file_path` for
   * markdown_file ports (and the forgiveness branch).
   */
  sourceFilePath?: string
}

/**
 * Render an array of review comments into a markdown bullet list suitable
 * for passing through `{{__review_comments__}}`. Each item carries the
 * breadcrumb path, the literal selection (with occurrence index to
 * disambiguate same-string repeats), surrounding context, and the comment.
 *
 * When `opts.sourceFilePath` is set, a single `**File**: \`<path>\`` header
 * line is emitted before the comments — without it, agents have no reliable
 * way to know which file the comments target (port content has been
 * resolved to body text by the time the iterate prompt is built).
 */
export function renderCommentsForPrompt(
  comments: readonly ReviewComment[],
  opts?: RenderCommentsForPromptOptions,
): string {
  if (comments.length === 0) return ''
  const lines: string[] = []
  const sourceFilePath = opts?.sourceFilePath?.trim()
  if (sourceFilePath !== undefined && sourceFilePath.length > 0) {
    lines.push(`**File**: \`${sourceFilePath}\``)
    lines.push('')
  }
  comments.forEach((c, idx) => {
    lines.push(`### Comment ${idx + 1}`)
    lines.push(`**Location**: ${c.anchor.sectionPath}, paragraph ${c.anchor.paragraphIdx}`)
    lines.push(
      `**Selection** (occurrence ${c.anchor.occurrenceIndex} of "${c.anchor.selectedText}"):`,
    )
    lines.push(`> …${c.anchor.contextBefore}**${c.anchor.selectedText}**${c.anchor.contextAfter}…`)
    lines.push(`**Comment**: ${c.commentText}`)
    lines.push('')
  })
  return lines.join('\n')
}

/** The decision fields the canonical payload is taken over (the request hash and the compatibility key). */
export interface ReviewDecisionPayloadInput {
  readonly decision: ReviewDecisionKind
  readonly expectedReviewIteration: number
  readonly rejectReason?: string
  readonly comments?: readonly unknown[]
  readonly selections?: readonly unknown[]
}

export function canonicalReviewDecisionPayload(args: ReviewDecisionPayloadInput) {
  return {
    kind: 'review-decision' as const,
    decision: args.decision,
    reviewIteration: args.expectedReviewIteration,
    // RFC-746 D: the one free text that the operation holds as it is (the comments below are JSON inside a text).
    rejectReason: args.rejectReason === undefined ? null : cleanText(args.rejectReason),
    commentsJson: canonicalHumanGateValueJson(args.comments ?? []),
    selectionsJson: canonicalHumanGateValueJson(args.selections ?? []),
  }
}

export function readBool(node: WorkflowNode, key: string, fallback: boolean): boolean {
  const v = (node as Record<string, unknown>)[key]
  return typeof v === 'boolean' ? v : fallback
}
