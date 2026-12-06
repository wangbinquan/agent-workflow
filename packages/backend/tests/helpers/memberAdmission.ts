// RFC-658: the launches' member admission ports exactly as bootstrap binds them (`bootstrap/crossContextClosure.ts`) —
// identity-access's active-user read and collaboration's member rows, taken from the two owner files themselves (both
// depend only on drizzle and the session tables, so a test that takes them pulls no composition root into its graph).
import { createTaskMembershipSeedParticipantInTx } from '@/modules/collaboration/infrastructure/taskMembershipSeedParticipant'
import { createActiveUserReads } from '@/modules/identity-access/infrastructure/activeUserReads'

export const TEST_MEMBER_ADMISSION = Object.freeze({
  activeUsers: createActiveUserReads,
  seedMembers: createTaskMembershipSeedParticipantInTx,
})
