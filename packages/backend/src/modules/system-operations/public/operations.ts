// RFC-346 — transport-neutral descriptors for the four online administration
// operations. Local CLI plan/activate remain typed application calls and do
// not masquerade as authenticated HTTP operations.
//
// RFC-550 (RFC-294 S9): the two descriptor factories and the operation id table moved into
// `application/operationDescriptors.ts` (no other module called them). RFC-576: the two descriptor contracts followed
// them once the HTTP bindings that consumed them moved into this module's inbound layer. RFC-734: the four aliases that
// kept the ids these operations had as plain routes are gone; nothing named one (no operation id of a plain route leaves
// the process, and no tool bound them).

import type { MaintenanceDiskReport } from './types'

export interface MaintenanceDiskOperations {
  report(): Promise<MaintenanceDiskReport>
  cleanupRetiredStores(): Promise<{ readonly removedBytes: number }>
}

// RFC-477: `ResourceLimitAudit` left public — the resource-limit policy moved into task-execution, which declares its own
// audit port; bootstrap still spreads this module's `createResourceLimitAudit` into the policy's persistence.
