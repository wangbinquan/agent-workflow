// RFC-676 (RFC-294 S17 exit gate) — Collaboration's membership facts as bootstrap hands them to task-execution's read
// models: the same functions (`collaboration/composition.ts` re-exports them for bootstrap). Tests that build a read model
// directly take them from here, the way they take Resource Catalog's workflow name fragment from its infrastructure file.
import { hasMembership } from '@/modules/collaboration/infrastructure/taskMembershipStore'
import {
  readTaskMemberships,
  taskMembershipSubquery,
} from '@/modules/collaboration/infrastructure/taskMembershipSubquery'

export { hasMembership, readTaskMemberships, taskMembershipSubquery }

/** The process task facts' membership input, as `bootstrap/daemonHttpComposition.ts` assembles it. */
export const processTaskMembership = Object.freeze({
  memberTaskIds: taskMembershipSubquery,
  memberships: readTaskMemberships,
})
