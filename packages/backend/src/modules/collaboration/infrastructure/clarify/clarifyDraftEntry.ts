// RFC-693 (RFC-294 S15 batch 11) — the one module the route operations adapter loads for the clarify draft save (its
// `saveDraft` defers one import, as HEAD fccd590's `import('./clarifyRounds')`; RFC-685 implementation gate N1): it binds
// the application use case to the draft store's dependency factory statically, builds the dependencies on the caller's
// handle and hands back the use case's promise in the same call (no `await` in between).
import { saveClarifyDraft } from '../../application/clarify/clarifyDraft'
import type {
  CollaborationClarifyDraftEventPublisher,
  SaveClarifyDraftInput,
  SaveClarifyDraftResult,
} from '../../application/ports/collaborationRouteOperations'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createClarifyDraftDependencies } from './draftStore'

export function saveClarifyDraftCommand(
  handle: Readonly<{ db: PersistenceDb; draftEvents: CollaborationClarifyDraftEventPublisher }>,
  request: SaveClarifyDraftInput,
): Promise<SaveClarifyDraftResult> {
  return saveClarifyDraft(createClarifyDraftDependencies(handle), request)
}
