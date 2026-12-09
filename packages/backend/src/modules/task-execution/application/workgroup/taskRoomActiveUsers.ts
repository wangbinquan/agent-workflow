// RFC-678 — the room's active-user directory over identity-access's user directory (bootstrap hands the directory in);
// moved with the room from resource-catalog's `application/workgroups/taskRoomCollaborators.ts` (RFC-504), unchanged.
import type { WorkgroupTaskRoomActiveUserDirectory } from '../ports/workgroupTaskRoom'

/** 房间只关心「这些人还在不在岗」；身份目录由 bootstrap 交进来，判据只有一份。 */
export function createWorkgroupTaskRoomActiveUsers(input: {
  readonly userDirectory: {
    lookup(userIds: readonly string[]): Promise<readonly { id: string; status: string }[]>
  }
}): WorkgroupTaskRoomActiveUserDirectory {
  const directory: WorkgroupTaskRoomActiveUserDirectory = {
    async findActiveUserIds(userIds) {
      const users = await input.userDirectory.lookup(userIds)
      return new Set(users.filter((user) => user.status === 'active').map((user) => user.id))
    },
  }
  return Object.freeze(directory)
}
