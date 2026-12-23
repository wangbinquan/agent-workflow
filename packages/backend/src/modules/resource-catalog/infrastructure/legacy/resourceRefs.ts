// The call references of a workflow definition, by name. The write participant (`workflowMutationParticipant.ts`) checks
// the ones an edit adds (D15).

import type { WorkflowDefinition } from '@agent-workflow/shared'
import { collectWorkflowCallRefs, collectWorkgroupCallRefs } from '@agent-workflow/shared'

/**
 * RFC-243 (§5.3) — workflow references of a workflow definition (call-workflow
 * nodes). Unlike agent refs these are NAME selectors (the authoritative field;
 * `workflowId` is a local cache), deduped in declaration order. A malformed
 * call node without a `workflowName` is skipped — the validator owns that
 * error, exactly like the agent extractor's name-only fail-closed stance.
 */
export function extractWorkflowWorkflowRefs(defn: WorkflowDefinition): string[] {
  return [...new Set(collectWorkflowCallRefs(defn).map((ref) => ref.workflowName))]
}

/** RFC-243 PR-4 — call-workgroup selectors (same name-domain semantics). */
export function extractWorkflowWorkgroupRefs(defn: WorkflowDefinition): string[] {
  return [...new Set(collectWorkgroupCallRefs(defn).map((ref) => ref.workgroupName))]
}
