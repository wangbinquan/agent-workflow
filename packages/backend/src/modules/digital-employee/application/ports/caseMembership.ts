// RFC-720 (RFC-294 S21 step 2) — the three ports the employee case membership use case (`../caseMembership.ts`) needs
// from outside this context. Digital Employee owns their shapes; the composition root binds them (this context has no
// offered edge to identity-access or collaboration, and does not name the realtime channel):
//   - the user directory: identity-access's public user lookup;
//   - the members planner: Collaboration's pure replacement rule (`planMembersReplacement`, the one rule task and case
//     membership share, RFC-330 / RFC-674);
//   - the announcements: the application's tasks-list topic, whose frame and delivery-context literals stay with the
//     binding (RFC-671: the side that computes an audience does not know the channel).
import type { AssignableTaskMemberRole, UserPublic } from '@agent-workflow/shared'

/** Accounts by id, inactive ones included (the system user and unknown ids have no row). */
export interface CaseMemberDirectory {
  lookup(userIds: ReadonlyArray<string>): Promise<ReadonlyArray<UserPublic>>
}

/** One member as the planner reads and returns it (owner is never a member row). */
export interface PlannedCaseMember {
  readonly userId: string
  readonly role: AssignableTaskMemberRole
}

/**
 * The next owner and member set of a full replacement: `members` replaces the set when given (the last entry of a user
 * wins), the previous human owner stays as a collaborator on transfer, the owner is never a member.
 */
export type CaseMembersPlanner = (input: {
  readonly prevOwner: string | null
  readonly requestedOwner: string | undefined
  readonly requestedMembers: ReadonlyArray<PlannedCaseMember> | undefined
  readonly currentMembers: ReadonlyArray<PlannedCaseMember>
}) => {
  readonly nextOwner: string | null
  readonly nextMembers: ReadonlyMap<string, AssignableTaskMemberRole>
}

/** Who must hear that a case changed: the frames are the binding's, the audiences this context's. */
export interface CaseMembershipAnnouncements {
  /** After a committed member replacement: who saw the case before or sees it after. */
  membersChanged(caseId: string, visibleUserIds: ReadonlySet<string>): void
  /** After a graph design change of the case: its members and owner. */
  caseChanged(caseId: string, visibleUserIds: ReadonlySet<string>): void
}
