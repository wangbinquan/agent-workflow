/**
 * RFC-649 — resource-catalog announces that a committed ACL write changed who may see or edit a resource. The
 * composition root binds it to the WebSocket connections' revalidation (reason `resource-acl-changed`), so this
 * module no longer imports `ws/` for it. Called after the write commits, fire-and-forget. It must not throw: it runs
 * inside the ACL write's awaited `afterCommit` (the bootstrap binding, a fire-and-forget revocation, never does).
 */
export interface ResourceAclChangeNotice {
  aclChanged(): void
}
