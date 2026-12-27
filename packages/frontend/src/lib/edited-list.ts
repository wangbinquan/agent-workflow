// Two dialogs edit a whole list: who may use a resource (AclPanel), who is a member of a task or of a case
// (MembersPanel). They show the list as it was read, put what the user changes on top, and saving sends all of it.
//
// So when the connection was gone and is back, an open dialog
//   - reads its list again while nothing is changed in it. Others may have changed it meanwhile, and the next save
//     would take that back;
//   - does not while something is. A new list drops the change (`liveCanManage` in the panels).
// Each panel says which of the two it is by its `refetchOnReconnect`. TanStack Query asks that when the browser is back
// online; it does not know about our own connection, so `readEditedListsAgain` asks it then.

import type { QueryClient, QueryKey } from '@tanstack/react-query'

/** Only the dialogs read these. A page that wants to know the same has its own query (`TASK_QUERY_KEYS.membersPage`). */
const EDITED_LISTS: readonly QueryKey[] = [['acl'], ['task-members'], ['employee-case-members']]

export function readEditedListsAgain(client: QueryClient): void {
  for (const queryKey of EDITED_LISTS)
    void client.refetchQueries({
      queryKey,
      type: 'active',
      predicate: (list) => list.observers.some((dialog) => dialog.shouldFetchOnReconnect()),
    })
}
