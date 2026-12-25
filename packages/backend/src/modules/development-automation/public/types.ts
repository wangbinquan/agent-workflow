// RFC-471: `PipelineStagingFactories` is no longer offered here — its only cross-context consumers were
// the retired `services/developmentDeliveryDeps.ts` bridge and the removed pipeline-evidence participants;
// the module's own composition reads it from the port.
export type {
  EvidenceStagingFactory,
  EvidenceStagingNamespace,
  EvidenceStagingReference,
} from '../application/ports/evidenceStaging'

// The external-approval subject codec is a real cross-context contract: the
// development type package mints the opaque subject, while Integration's
// observer decodes it before calling the registered approval provider. Keep
// that seam exact instead of letting Integration import development internals.
export {
  decodeDevelopmentApprovalSubject,
  type DevelopmentApprovalSubject,
} from '../domain/approvalSubject'

/** Public business fact emitted beside the employee-private approval wake-up. */
export const DEVELOPMENT_APPROVAL_STATUS_CHANGED_EVENT_REF = {
  id: 'approval.status.changed',
  revision: 1,
} as const

// What `agent-workflow db rebuild-code-history-index` reports once it has built the index of the retired code history.
export type { CodeHistoryIndexBuildReceipt } from '../application/ports/code-history/historyQueryIndex'
