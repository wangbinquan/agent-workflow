import { createFileReviewArtifactContent } from './local/fileReviewArtifactContent'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ContentStore } from '@/platform/content/contentStore'
import { createContentHumanGateArtifactStore } from './humanGateOperationJournal'
import type { ReviewArtifactSelection } from '../application/ports/reviewArtifactSelection'
export { createContentHumanGateArtifactStore } from './humanGateOperationJournal'

/** Local history and repair documents retain their epoch-1 file locations. */
export function createLocalReviewArtifacts(input: {
  db: PersistenceDb
  content: ContentStore
  appHome: string
}): ReviewArtifactSelection {
  return {
    store: createContentHumanGateArtifactStore(input),
    content: createFileReviewArtifactContent(input.appHome),
  }
}
