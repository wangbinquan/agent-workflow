import type { UserPublic } from '@agent-workflow/shared'

/**
 * RFC-659 (RFC-294 S17 batch 6): the account reads the review-node reviewer configuration takes from identity-access
 * (bootstrap binds them to the root handle). The reviewer rows stay collaboration's own; the users are read by id
 * after them instead of through a join. RFC-674: the task membership use cases take the same two reads (the members
 * panel's accounts, the active-user check of a replacement).
 */
export interface ReviewerAccountReads {
  /** The public fields of the existing accounts among `userIds` (the system user included). */
  publicUsers(userIds: readonly string[]): Promise<readonly UserPublic[]>
  /** Ids among `userIds` whose account is active. */
  activeUserIds(userIds: readonly string[]): Promise<readonly string[]>
}
