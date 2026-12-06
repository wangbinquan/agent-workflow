// RFC-658: bootstrap hands identity-access's account status read to task-execution (its launches and its recovery's
// member check); the factory stays off the public contract surface, like the owner identity queries next to it.
export { createActiveUserReads } from '../infrastructure/activeUserReads'
