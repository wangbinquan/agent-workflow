import {
  discardConflictMergeWorkspace,
  finishConflictMerge,
  inspectConflictMerge,
  prepareConflictMerge,
  requireConflictMergeWorkspaceEffects,
} from '../application/conflictMerge'
import type { ConflictMergeWorkspaceEffects } from '../application/ports/conflictMergeWorkspaceEffects'
import type { ConflictMergeParticipant } from '../public/types'

export { createFileConflictMergeWorkspaceEffects } from '../infrastructure/local/fileConflictMergeWorkspaceEffects'

/** RFC-527: the effects are the deployment's selection (standalone: the local ones the composition hands out). RFC-729:
 * it answers the public participant development automation consumes. */
export function bindConflictMergeParticipant(input: {
  readonly effects: ConflictMergeWorkspaceEffects
}): ConflictMergeParticipant {
  const effects = input.effects
  requireConflictMergeWorkspaceEffects(effects)
  return {
    prepare: (request) => prepareConflictMerge(request, effects),
    inspect: (request) => inspectConflictMerge(request, effects),
    finish: (request) => finishConflictMerge(request, effects),
    discard: (request) => discardConflictMergeWorkspace(request, effects),
  }
}
