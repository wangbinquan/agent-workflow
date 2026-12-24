// RFC-643 — the token read rules live in @agent-workflow/shared (tokenReadRedaction.ts); this file applies them to
// task-execution's records: the task snapshot, node events and stdout.

import {
  redactWorkflowDefinitionFor,
  shouldRedactFor,
  type ReadChannelSource,
  type Task,
  type WorkflowReadLens,
} from '@agent-workflow/shared'
import { redactSensitiveString } from '@/platform/contracts/redact'

/**
 * Serialize one TASK for a specific caller (RFC-253 T28).
 *
 * Launching a task freezes the workflow definition into `workflowSnapshot` so
 * the run survives later edits — which means the script-node `env` values the
 * workflow read path masks are ALSO sitting in every task response, and they
 * outlive the workflow itself (the snapshot still answers after the source
 * workflow is edited or deleted). `GET /api/tasks/:id` is `tokenAccess:
 * 'allow'`, so before this an empty-matrix PAT could read them straight out.
 *
 * Same walker, same shape rule as the workflow projections. `workflowSnapshot`
 * is REQUIRED on T for the reason `serializeWorkflowFor` requires
 * `definition`: it makes "I forgot this outlet returns a task" a compile error
 * at the one place it can be caught.
 *
 * RFC-270: this outlet matters MORE than the workflow one, not less. The frozen
 * snapshot outlives its source workflow (it still answers after the workflow is
 * edited or deleted), so a privileged-node body that leaks here leaks for the
 * lifetime of the task row.
 */
export function serializeTaskFor<T extends Task>(task: T, lens: WorkflowReadLens): T {
  const masked = redactWorkflowDefinitionFor(task.workflowSnapshot, lens)
  return masked === task.workflowSnapshot ? task : ({ ...task, workflowSnapshot: masked } as T)
}

/**
 * Redact one persisted node-run event before it leaves through a token.
 *
 * Node events carry whatever the agent printed. The stdout ROUTE already runs
 * `redactStdout`; these rows are the same bytes reached by a different door
 * (`/node-runs/:id/events`, the `/session` reconstruction, and the WS replay),
 * and a redaction that only covers one door is a redaction the caller routes
 * around without trying.
 */
export function redactEventPayload(payload: unknown, source: ReadChannelSource): unknown {
  if (!shouldRedactFor(source)) return payload
  if (typeof payload === 'string') return redactSensitiveString(payload)
  // Structured payloads are re-serialized so the same string rules apply to
  // every leaf, rather than only to the ones this function happens to name.
  try {
    return JSON.parse(redactSensitiveString(JSON.stringify(payload))) as unknown
  } catch {
    return payload
  }
}

/**
 * Redact free-form agent output. Best-effort by nature — this is a text stream,
 * not a typed field — but it uses the same helper `resource-catalog/infrastructure/local/filePluginInstallation.ts`
 * already applies to captured stderr, so the platform is at least consistent about it.
 */
export function redactStdout(text: string): string {
  return redactSensitiveString(text)
}
