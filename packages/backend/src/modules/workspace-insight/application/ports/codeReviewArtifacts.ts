// RFC-370 §10 V16 — persisted code-review artifacts of one task: the
// structural diffs computed for its terminal generations. A terminal task is
// served from here first, so viewing its Changes tab needs neither its worktree
// nor (hosted) a wake of its volume.
// RFC-731: change narratives moved to the database; what earlier versions stored
// here is only read.
import type { ChangeNarrative, StructuralDiff, StructuralScope } from '@agent-workflow/shared'

export interface StructuralDiffArtifactKey {
  readonly taskId: string
  readonly scope: StructuralScope
  readonly nodeRunId?: string
  /**
   * The terminal generation the diff was computed in (the task's `finishedAt`).
   * `null` on a read asks for whatever the store still holds for the scope; a
   * store that keys by generation answers null for it.
   */
  readonly generation: string | null
}

export interface CodeReviewArtifactStore {
  readStructuralDiff(key: StructuralDiffArtifactKey): Promise<StructuralDiff | null>
  /** Best effort: a failed write never fails the response that computed it. */
  writeStructuralDiff(key: StructuralDiffArtifactKey, diff: StructuralDiff): Promise<void>
  /**
   * RFC-731: the narrative a version before the `change_narratives` table stored for the task, or null (none, or
   * unreadable). Read only while the task's row has no narrative; nothing writes it any more, and it leaves with the
   * task.
   *
   * Retire when: the oldest release an upgrade may start from already has that table — and only after the legacy
   * narratives never generated again have been moved into it once.
   */
  readLegacyNarrative(taskId: string): Promise<ChangeNarrative | null>
}
