// RFC-659: bootstrap hands identity-access's account reads to collaboration (review-node reviewers), integration
// (scheduled tasks), memory (the move's actor re-read) and resource-catalog (ACL, packages, agent import, workgroups,
// MCP runtime tests); the factory stays off the public contract surface, like RFC-658's active-user read next to it.
export { createAccountDirectoryReads } from '../infrastructure/accountDirectoryReads'
