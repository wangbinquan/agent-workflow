// RFC-650 — what the `/ws/presence` channel needs from identity-access: open a presence lease for an admitted
// authority, and read the online snapshot. Identity-access stays the owner of presence; the channel table only calls it.
import type {
  PresenceConnectionTracker,
  PresenceQuery,
} from '@/modules/identity-access/public/participants'

export interface RealtimePresence {
  readonly connections: PresenceConnectionTracker
  readonly query: PresenceQuery
}
