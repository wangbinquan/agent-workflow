import type { DocVersion } from '@agent-workflow/shared'

/**
 * RFC-685 (RFC-294 S15 batch 6a): a review document's committed body (`infrastructure/review/reviewDocumentBodies.ts`,
 * HEAD 84fe72f50's `readDocVersionBody` with the reader its caller built). Any read failure is a `doc-version-body-missing`
 * not-found, built by the implementation. RFC-686 / RFC-687 reuse it.
 */
export interface ReviewDocumentBodies {
  read(document: DocVersion): Promise<string>
}
