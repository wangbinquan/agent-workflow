// RFC-411 — ULID sources for the workgroup turn engine. engine/task/ imports only the module's own
// layers and shared (RFC-408 lock), so the id generators reach the engine through this application file.
import { monotonicFactory } from 'ulid'

export { ulid } from 'ulid'

/**
 * Ids of the room's rows, messages and assignments alike. Both are read back in id order, and one turn makes several of
 * them within a millisecond, where plain `ulid()` is random. Messages need more than a nice order: a member has read
 * everything up to a message id, so a later message with a smaller id would never reach that member. The engine and the
 * room's commands therefore share this one source.
 */
export const nextRoomRowId = monotonicFactory()
