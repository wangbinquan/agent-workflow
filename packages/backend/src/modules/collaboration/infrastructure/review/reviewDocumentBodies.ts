// RFC-685 (RFC-294 S15 batch 6a) — a review document's committed body: HEAD 84fe72f50's `readDocVersionBody` (moved
// verbatim from `infrastructure/review.ts`, with its default reader, which has no content store) and the body port
// (`application/ports/reviewDocumentBodies.ts`) over it with the reader its caller built. RFC-686 / RFC-687 reuse both.
import { join } from 'node:path'
import type { DocVersion } from '@agent-workflow/shared'
import { NotFoundError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { CommittedReviewArtifactReader } from '../../application/ports/committedReviewArtifactReader'
import type { ReviewDocumentBodies } from '../../application/ports/reviewDocumentBodies'
import { DatabaseCommittedReviewArtifactReader } from '../committedReviewArtifactReader'
import { createFileReviewArtifactContent } from '../local/fileReviewArtifactContent'

export async function readDocVersionBody(
  db: PersistenceDb,
  appHome: string,
  docVersion: DocVersion,
  reader?: CommittedReviewArtifactReader,
): Promise<string> {
  try {
    // RFC-359：正文读取器两引擎一份（日志校验 + final/staged 回退），不再经 SQLite 命令上下文。
    return await (
      reader ??
      new DatabaseCommittedReviewArtifactReader(db, createFileReviewArtifactContent(appHome))
    ).read(docVersion.bodyPath)
  } catch {
    const abs = join(appHome, docVersion.bodyPath)
    throw new NotFoundError('doc-version-body-missing', `doc_version body file not found: ${abs}`)
  }
}

/** The body port over `readDocVersionBody` with the reader the caller built (undefined = the default reader). */
export function createReviewDocumentBodies(
  input: Readonly<{
    db: PersistenceDb
    appHome: string
    reader?: CommittedReviewArtifactReader
  }>,
): ReviewDocumentBodies {
  return Object.freeze<ReviewDocumentBodies>({
    read: (document) => readDocVersionBody(input.db, input.appHome, document, input.reader),
  })
}
